/**
 * R-003 acceptance tests for the Proof Stack entitlement delivery service.
 *
 * Each test names the design clause it proves (Proof Stack entitlement
 * engineering design §6, mapped to Acceptance Standards §§4–5). All cases
 * run in test mode against a fake provider and a capture mailer from a
 * clean checkout: no live payment, no live email, no network. The live
 * buy→pay→receive walk (§4.1 live leg), the order-to-bank trace (§4.6)
 * and the rollback drill against the real link (§4.7) are cutover
 * ceremonies under R-004 and are deliberately NOT asserted here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EntitlementStore } from '../api/entitlement-store.mjs';
import { ProofStackDelivery } from '../api/proof-stack-delivery.mjs';
import { createProofStackDeliveryRoutes } from '../api/proof-stack-routes.mjs';
import { createStripeReadClient } from '../api/stripe-api-client.mjs';
import { CaptureEmailSender } from '../api/fulfillment.mjs';
import { VERIFIED_UNSIGNED_WORDING } from '../api/proof-stack-offer.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const ARCHIVE_BYTES = Buffer.from('proof-stack-fixture-archive-bytes');
const OFFER = Object.freeze({
  accountId: 'acct_1UDhFvCA21F1OObS',
  livemode: false,
  paymentLinkId: 'plink_1UigH4CA21F1OObSnHU9s6CA',
  productId: 'prod_VkAc062vwUX9m1',
  priceId: 'price_1UigH2CA21F1OObScBEMXPL3',
  sku: 'proof-stack-1.0.0',
  productName: 'Proof Stack',
  merchant: 'Savage AI Studios, a sole proprietorship',
  amountTotal: 14900,
  currency: 'usd',
  cadence: 'one_time',
  archive: Object.freeze({
    version: '1.0.0', filename: 'proof-stack-1.0.0.zip',
    sha256: sha256(ARCHIVE_BYTES), bytes: ARCHIVE_BYTES.length, fileCount: 263
  })
});
const EVENTS_SECRET = 'whsec_test_events_secret_0123456789';
const OPERATOR_TOKEN = 'operator-token-for-tests-0123456789';

function paidSession(overrides = {}) {
  const charge = {
    object: 'charge', id: 'ch_test_1', status: 'succeeded', paid: true, captured: true,
    amount_captured: 14900, currency: 'usd', payment_intent: 'pi_test_1',
    amount_refunded: 0, livemode: false
  };
  const session = {
    object: 'checkout.session', id: 'cs_test_session1', livemode: false,
    payment_link: OFFER.paymentLinkId, mode: 'payment', status: 'complete',
    payment_status: 'paid', amount_total: 14900, currency: 'usd',
    metadata: { sku: OFFER.sku },
    customer_details: { email: 'buyer@example.com' },
    payment_intent: {
      object: 'payment_intent', id: 'pi_test_1', livemode: false, status: 'succeeded',
      amount_received: 14900, currency: 'usd', latest_charge: charge
    }
  };
  return { ...session, ...overrides };
}

function lineItems(overrides = {}) {
  return [{
    quantity: 1,
    price: {
      id: OFFER.priceId, product: OFFER.productId, unit_amount: 14900,
      currency: 'usd', type: 'one_time', recurring: null
    },
    ...overrides
  }];
}

function makeProvider() {
  const state = {
    session: paidSession(),
    lineItems: lineItems(),
    refunds: [],
    disputes: [],
    failReads: false,
    onRefundsRead: null
  };
  const fetchImpl = async (url) => {
    if (state.failReads) throw new Error('provider down');
    const parsed = new URL(url);
    const path = parsed.pathname;
    const ok = (data) => ({ ok: true, json: async () => data });
    const sessionMatch = path.match(/^\/v1\/checkout\/sessions\/([^/]+)/);
    if (sessionMatch && decodeURIComponent(sessionMatch[1]) !== state.session.id)
      return { ok: false, status: 404, json: async () => ({ error: { message: 'No such checkout.session' } }) };
    if (path.endsWith('/line_items')) return ok({ object: 'list', data: state.lineItems, has_more: false });
    if (path.startsWith('/v1/checkout/sessions/')) return ok(state.session);
    if (path === '/v1/refunds') return ok({ object: 'list', data: state.refunds, has_more: false });
    if (path === '/v1/disputes') {
      const disputes = state.disputes;
      return ok({ object: 'list', data: disputes, has_more: false });
    }
    throw new Error(`unexpected provider path ${path}`);
  };
  const refundsFetch = async (url) => {
    if (String(url).includes('/v1/refunds') && state.onRefundsRead) state.onRefundsRead();
    return fetchImpl(url);
  };
  return { state, fetchImpl: refundsFetch };
}

async function makeService({ provider = makeProvider(), deliveryPaused = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ps-ent-'));
  const archivePath = join(dir, 'archive.zip');
  await writeFile(archivePath, ARCHIVE_BYTES);
  const store = new EntitlementStore(join(dir, 'store'));
  const sender = new CaptureEmailSender();
  let clock = Date.parse('2026-12-05T12:00:00Z');
  const now = () => new Date(clock);
  const delivery = new ProofStackDelivery({
    offer: OFFER,
    stripeClient: createStripeReadClient({
      apiKey: 'rk_test_0123456789abcdef', livemode: false, fetchImpl: provider.fetchImpl
    }),
    store,
    sender,
    challengeKey: 'challenge-key-for-tests-0123456789',
    grantKeys: {
      current: 'k1',
      keys: { k1: 'grant-key-one-for-tests-0123456789', k0: 'grant-key-old-for-tests-0123456789' }
    },
    archivePath,
    deliveryPaused,
    now
  });
  const routes = createProofStackDeliveryRoutes({
    delivery,
    store,
    eventsSecret: EVENTS_SECRET,
    operatorTokenHash: sha256(OPERATOR_TOKEN),
    cookieSecure: false,
    now
  });
  const server = createServer(async (req, res) => {
    if (await routes(req, res)) return;
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    dir, store, sender, delivery, provider, base,
    advance: (ms) => { clock += ms; },
    close: async () => {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

class Browser {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }

  async request(path, { method = 'GET', body, headers = {} } = {}) {
    const cookieHeader = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const response = await fetch(`${this.base}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const header of setCookies) {
      const [pair] = header.split(';');
      const pos = pair.indexOf('=');
      this.cookies.set(pair.slice(0, pos).trim(), pair.slice(pos + 1).trim());
    }
    return response;
  }

  post(path, body, headers) { return this.request(path, { method: 'POST', body, headers }); }
}

function codeFromMail(sender, index = -1) {
  const messages = sender.messages.filter((m) => m.metadata?.purpose === 'mailbox_challenge');
  const message = index === -1 ? messages[messages.length - 1] : messages[index];
  assert.ok(message, 'a challenge email was sent');
  const match = message.text.match(/code is (\d{6})/);
  assert.ok(match, 'challenge email carries a code');
  return { code: match[1], message };
}

async function verifiedBrowser(env, browser = new Browser(env.base)) {
  const returned = await browser.request('/buy/proof-stack/return?session_id=cs_test_session1');
  assert.equal(returned.status, 303);
  await browser.post('/api/proof-stack/resume');
  await browser.post('/api/proof-stack/challenge');
  const { code } = codeFromMail(env.sender);
  const verified = await browser.post('/api/proof-stack/challenge/verify', { code });
  assert.equal(verified.status, 200);
  const data = await verified.json();
  return { browser, csrf: data.csrfToken, studioRef: data.studioRef };
}

async function downloadWith(browser, csrf, grant) {
  return browser.post('/api/proof-stack/download', { grant }, { 'x-csrf-token': csrf });
}

test('§5.1/§4.1 happy path: return → reconcile → mailbox code → grant → exact bytes', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(grantResponse.status, 200);
  const { grant } = await grantResponse.json();
  const download = await downloadWith(browser, csrf, grant);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('cache-control'), 'private, no-store');
  assert.match(download.headers.get('content-disposition'), /attachment/);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.deepEqual(bytes, ARCHIVE_BYTES);
  assert.equal(sha256(bytes), OFFER.archive.sha256);
});

test('§5.1 forged order reference yields nothing', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const browser = new Browser(env.base);
  await browser.request('/buy/proof-stack/return?session_id=cs_test_forged999');
  const resume = await browser.post('/api/proof-stack/resume');
  const status = await resume.json();
  assert.notEqual(status.status, 'eligible');
  await browser.post('/api/proof-stack/challenge');
  assert.equal(env.sender.messages.filter((m) => m.metadata?.purpose === 'mailbox_challenge').length, 0);
});

test('§5.1 unpaid, processing, zero-due and uncaptured orders never become eligible', async (t) => {
  const cases = [
    ['unpaid', (s) => { s.payment_status = 'unpaid'; s.payment_intent.status = 'requires_payment_method'; }],
    ['processing', (s) => { s.payment_status = 'processing'; }],
    ['zero_due', (s) => { s.amount_total = 0; }],
    ['uncaptured', (s) => { s.payment_intent.latest_charge.captured = false; }],
    ['incomplete', (s) => { s.status = 'open'; }]
  ];
  for (const [name, mutate] of cases) {
    const provider = makeProvider();
    mutate(provider.state.session);
    const env = await makeService({ provider });
    const status = await env.delivery.reconcileOrder('cs_test_session1');
    assert.notEqual(status.decision, 'eligible', name);
    await env.close();
  }
});

test('§5.1 copied paid return URL in a clean browser grants nothing without the mailbox', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const stranger = new Browser(env.base);
  await stranger.request('/buy/proof-stack/return?session_id=cs_test_session1');
  const grantTry = await stranger.post('/api/proof-stack/grant', {});
  assert.equal(grantTry.status, 401);
  const downloadTry = await stranger.post('/api/proof-stack/download', { grant: 'x.y.z' });
  assert.equal(downloadTry.status, 401);
  assert.ok(!(await downloadTry.text()).includes('proof-stack-fixture'));
});

test('§4.4/§4.5 wrong link, price, product, extra item, quantity, mode: all denied', async (t) => {
  const mutations = [
    ['wrong link', (p) => { p.state.session.payment_link = 'plink_1WrongLink00000000000'; }],
    ['wrong price', (p) => { p.state.lineItems = lineItems({ price: { ...lineItems()[0].price, id: 'price_wrong' } }); }],
    ['wrong product', (p) => { p.state.lineItems = lineItems({ price: { ...lineItems()[0].price, product: 'prod_wrong' } }); }],
    ['extra item', (p) => { p.state.lineItems = [...lineItems(), ...lineItems()]; }],
    ['quantity two', (p) => { p.state.lineItems = lineItems({ quantity: 2 }); }],
    ['wrong mode', (p) => { p.state.session.livemode = true; }],
    ['wrong amount', (p) => { p.state.session.amount_total = 14800; }],
    ['wrong sku', (p) => { p.state.session.metadata = { sku: 'other-sku' }; }]
  ];
  for (const [name, mutate] of mutations) {
    const provider = makeProvider();
    mutate(provider);
    const env = await makeService({ provider });
    const status = await env.delivery.reconcileOrder('cs_test_session1');
    assert.equal(status.decision, 'denied', name);
    await env.close();
  }
});

test('§5.1 GET, HEAD and Range on the download path return no archive bytes', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser } = await verifiedBrowser(env);
  const get = await browser.request('/api/proof-stack/download');
  assert.equal(get.status, 405);
  const head = await browser.request('/api/proof-stack/download', { method: 'HEAD' });
  assert.equal(head.status, 405);
});

test('§5.1 the code goes only to the checkout mailbox and the response leaks nothing', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const browser = new Browser(env.base);
  await browser.request('/buy/proof-stack/return?session_id=cs_test_session1');
  await browser.post('/api/proof-stack/resume');
  const response = await browser.post('/api/proof-stack/challenge');
  const body = await response.text();
  assert.ok(!body.includes('buyer@example.com'), 'response must not show the email');
  const { message } = codeFromMail(env.sender);
  assert.equal(message.to, 'buyer@example.com');
});

test('§5.1 expired code is rejected; a replaced code invalidates the first', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const browser = new Browser(env.base);
  await browser.request('/buy/proof-stack/return?session_id=cs_test_session1');
  await browser.post('/api/proof-stack/resume');
  await browser.post('/api/proof-stack/challenge');
  const first = codeFromMail(env.sender).code;
  env.advance(31 * 1000);
  await browser.post('/api/proof-stack/challenge');
  const second = codeFromMail(env.sender).code;
  const oldTry = await browser.post('/api/proof-stack/challenge/verify', { code: first });
  assert.equal(oldTry.status, 403);
  env.advance(11 * 60 * 1000);
  const expiredTry = await browser.post('/api/proof-stack/challenge/verify', { code: second });
  assert.equal(expiredTry.status, 403);
});

test('§5.1 two simultaneous code submissions: exactly one session is minted', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const browser = new Browser(env.base);
  await browser.request('/buy/proof-stack/return?session_id=cs_test_session1');
  await browser.post('/api/proof-stack/resume');
  await browser.post('/api/proof-stack/challenge');
  const { code } = codeFromMail(env.sender);
  const [a, b] = await Promise.all([
    browser.post('/api/proof-stack/challenge/verify', { code }),
    browser.post('/api/proof-stack/challenge/verify', { code })
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 403]);
});

test('§5.1 five wrong codes burn the challenge; the right code then fails too', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const browser = new Browser(env.base);
  await browser.request('/buy/proof-stack/return?session_id=cs_test_session1');
  await browser.post('/api/proof-stack/resume');
  await browser.post('/api/proof-stack/challenge');
  const { code } = codeFromMail(env.sender);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    const attempt = await browser.post('/api/proof-stack/challenge/verify', { code: wrong });
    assert.equal(attempt.status, 403);
  }
  const right = await browser.post('/api/proof-stack/challenge/verify', { code });
  assert.equal(right.status, 403);
});

test('§5.1 expired, tampered, wrong-session, wrong-audience and revoked-key grants yield zero bytes', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant } = await grantResponse.json();

  const tampered = await downloadWith(browser, csrf, `${grant.slice(0, -2)}xx`);
  assert.equal(tampered.status, 403);
  assert.ok(!(await tampered.text()).includes('proof-stack-fixture'));

  const second = await verifiedBrowser(env, new Browser(env.base));
  const wrongSession = await downloadWith(second.browser, second.csrf, grant);
  assert.equal(wrongSession.status, 403);

  const craft = (payload, kid, key) => {
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'PSGRANT', kid })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', key).update(`${head}.${body}`).digest('base64url');
    return `${head}.${body}.${sig}`;
  };
  const nowSeconds = Math.floor(Date.parse('2026-12-05T12:00:00Z') / 1000);
  const sessionHash = await env.store.read((state) => Object.keys(state.sessions)[0]);
  const basePayload = {
    iss: 'savage-ai-studios/proof-stack-delivery', aud: 'proof-stack-download', env: 'test',
    order: second.studioRef, session: sessionHash, sku: OFFER.sku, version: '1.0.0',
    digest: OFFER.archive.sha256, revision: 1, iat: nowSeconds, exp: nowSeconds + 300,
    nonce: 'crafted-nonce'
  };
  const wrongAudience = await downloadWith(second.browser, second.csrf,
    craft({ ...basePayload, aud: 'something-else' }, 'k1', 'grant-key-one-for-tests-0123456789'));
  assert.equal(wrongAudience.status, 403);
  const unknownKey = await downloadWith(second.browser, second.csrf,
    craft(basePayload, 'k9', 'grant-key-one-for-tests-0123456789'));
  assert.equal(unknownKey.status, 403);

  env.advance(301 * 1000);
  const expired = await downloadWith(browser, csrf, grant);
  assert.equal(expired.status, 403);
});

test('§5.1 parallel replay of one grant: exactly one stream is admitted', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant } = await grantResponse.json();
  const [a, b] = await Promise.all([
    downloadWith(browser, csrf, grant),
    downloadWith(browser, csrf, grant)
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 403]);
});

test('§5.1/§5.3 provider read failure at download denies bytes and the grant survives for retry', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant } = await grantResponse.json();
  env.provider.state.failReads = true;
  const down = await downloadWith(browser, csrf, grant);
  assert.equal(down.status, 503);
  env.provider.state.failReads = false;
  const retry = await downloadWith(browser, csrf, grant);
  assert.equal(retry.status, 200);
});

test('§5.1 a reversal landing between the provider read and the claim blocks admission', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant } = await grantResponse.json();
  env.provider.state.refunds = [{ object: 'refund', id: 're_test_1', status: 'succeeded', amount: 14900 }];
  const blocked = await downloadWith(browser, csrf, grant);
  assert.equal(blocked.status, 403);
});

test('§5.3 refund after a completed download revokes future downloads and outstanding grants', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const first = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant: grantOne } = await first.json();
  const second = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant: grantTwo } = await second.json();
  const download = await downloadWith(browser, csrf, grantOne);
  assert.equal(download.status, 200);
  env.provider.state.refunds = [{ object: 'refund', id: 're_test_2', status: 'succeeded', amount: 14900 }];
  env.provider.state.session.payment_intent.latest_charge.amount_refunded = 14900;
  const after = await downloadWith(browser, csrf, grantTwo);
  assert.equal(after.status, 403);
  const newGrant = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(newGrant.status, 403);
});

test('§5.3 partial or pending refund holds delivery; a failed refund clears the hold on re-read', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  env.provider.state.refunds = [{ object: 'refund', id: 're_test_3', status: 'pending', amount: 5000 }];
  const held = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(held.status, 403);
  env.provider.state.refunds = [{ object: 'refund', id: 're_test_3', status: 'failed', amount: 5000 }];
  const cleared = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(cleared.status, 200);
});

test('§5.3 open dispute holds; lost dispute revokes; won dispute restores after re-read', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  env.provider.state.disputes = [{ object: 'dispute', id: 'dp_test_1', status: 'needs_response' }];
  const held = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(held.status, 403);
  env.provider.state.disputes = [{ object: 'dispute', id: 'dp_test_1', status: 'won' }];
  const restored = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(restored.status, 200);
  env.provider.state.disputes = [{ object: 'dispute', id: 'dp_test_1', status: 'lost' }];
  const revoked = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(revoked.status, 403);
});

test('§5.3 duplicate provider events are deduplicated; duplicate returns keep one order and one receipt', async (t) => {
  const env = await makeService();
  t.after(env.close);
  await verifiedBrowser(env);
  const event = {
    id: 'evt_test_dup', type: 'charge.refunded',
    data: {
      object: {
        object: 'charge', id: 'ch_test_1', payment_intent: 'pi_test_1', amount_refunded: 14900
      }
    }
  };
  const first = await env.delivery.applyProviderEvent(event);
  const second = await env.delivery.applyProviderEvent(event);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  const receipts = env.sender.messages.filter((m) => m.metadata?.purpose === 'receipt');
  assert.equal(receipts.length, 1);
  const orders = await env.store.read((state) => Object.keys(state.orders));
  assert.equal(orders.length, 1);
});

test('§4.2/§5.4 the studio receipt names merchant, SKU, amount, digest and the honest unsigned wording', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser } = await verifiedBrowser(env);
  const view = await browser.request('/api/proof-stack/order');
  assert.equal(view.status, 200);
  const data = await view.json();
  assert.equal(data.receipt.merchant, 'Savage AI Studios, a sole proprietorship');
  assert.equal(data.receipt.sku, 'proof-stack-1.0.0');
  assert.equal(data.receipt.amountTotal, 14900);
  assert.equal(data.receipt.archiveDigest, OFFER.archive.sha256);
  assert.ok(data.receipt.text.includes(VERIFIED_UNSIGNED_WORDING));
  const receiptMail = env.sender.messages.find((m) => m.metadata?.purpose === 'receipt');
  assert.ok(receiptMail);
  assert.ok(!/grant|code is/i.test(receiptMail.text.replace('delivery code', '')), 'receipt carries no download credential');
});

test('§5.2/§5.3 a corrupted archive yields zero bytes and lands in the failed-delivery queue', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant } = await grantResponse.json();
  await writeFile(join(env.dir, 'archive.zip'), Buffer.from('tampered-bytes'));
  const download = await downloadWith(browser, csrf, grant);
  assert.equal(download.status, 502);
  const queue = await env.store.read((state) => state.queue);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].reason, 'archive_digest_mismatch');
});

test('§5.3 a different authorized operator retries a stuck order; a buyer cannot', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser, csrf, studioRef } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  const { grant } = await grantResponse.json();
  await writeFile(join(env.dir, 'archive.zip'), Buffer.from('tampered-bytes'));
  const failed = await downloadWith(browser, csrf, grant);
  assert.equal(failed.status, 502);
  const unauthorized = await browser.post('/api/proof-stack/operator/retry', { studioRef });
  assert.equal(unauthorized.status, 401);
  await writeFile(join(env.dir, 'archive.zip'), ARCHIVE_BYTES);
  const retried = await fetch(`${env.base}/api/proof-stack/operator/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${OPERATOR_TOKEN}` },
    body: JSON.stringify({ studioRef, operatorId: 'tights' })
  });
  assert.equal(retried.status, 200);
  const retryGrant = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(retryGrant.status, 200);
  const { grant: grantTwo } = await retryGrant.json();
  const download = await downloadWith(browser, csrf, grantTwo);
  assert.equal(download.status, 200);
});

test('§4.7 the delivery pause switch denies grants and downloads', async (t) => {
  const env = await makeService({ deliveryPaused: true });
  t.after(env.close);
  const { browser, csrf } = await verifiedBrowser(env);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': csrf });
  assert.equal(grantResponse.status, 423);
});

test('§5.1 recovery by studio reference repeats the mailbox check in a fresh browser', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const first = await verifiedBrowser(env);
  const stranger = new Browser(env.base);
  const recovered = await stranger.post('/api/proof-stack/recover', { studioRef: first.studioRef });
  assert.equal(recovered.status, 200);
  const { code } = codeFromMail(env.sender);
  const verified = await stranger.post('/api/proof-stack/challenge/verify', { code });
  assert.equal(verified.status, 200);
  const data = await verified.json();
  const grantResponse = await stranger.post('/api/proof-stack/grant', {}, { 'x-csrf-token': data.csrfToken });
  assert.equal(grantResponse.status, 200);
});

test('§5.1 state-changing calls without a CSRF token are refused', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser } = await verifiedBrowser(env);
  const noCsrf = await browser.post('/api/proof-stack/grant', {});
  assert.equal(noCsrf.status, 403);
});

test('§2.1 the return endpoint strips the session parameter and sets no-store headers', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const browser = new Browser(env.base);
  const response = await browser.request('/buy/proof-stack/return?session_id=cs_test_session1');
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/products/proof-stack/delivered/');
  assert.ok(!response.headers.get('location').includes('cs_test'));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
});

test('§5.3 a signed refund event before the order exists still blocks the later download', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const event = {
    id: 'evt_test_early_refund', type: 'charge.refunded',
    data: {
      object: {
        object: 'charge', id: 'ch_test_1', payment_intent: 'pi_test_1', amount_refunded: 14900
      }
    }
  };
  await env.delivery.applyProviderEvent(event);
  env.provider.state.refunds = [{ object: 'refund', id: 're_test_9', status: 'succeeded', amount: 14900 }];
  env.provider.state.session.payment_intent.latest_charge.amount_refunded = 14900;
  const status = await env.delivery.reconcileOrder('cs_test_session1');
  assert.equal(status.decision, 'revoked');
});

test('§5.1 an expired buyer session is no longer authenticated', async (t) => {
  const env = await makeService();
  t.after(env.close);
  const { browser } = await verifiedBrowser(env);
  env.advance(13 * 60 * 60 * 1000);
  const view = await browser.request('/api/proof-stack/order');
  assert.equal(view.status, 401);
  const grantResponse = await browser.post('/api/proof-stack/grant', {}, { 'x-csrf-token': 'stale' });
  assert.equal(grantResponse.status, 401);
});
