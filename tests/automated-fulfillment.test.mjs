import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AutomatedFulfillment,
  CaptureAlertSink,
  CaptureEmailSender,
  DeliveryLog,
  HttpAlertSink,
  HttpEmailSender,
  createAlertSinkFromEnv,
  recipientDomainHash,
  validateFulfillmentManifest
} from '../api/fulfillment.mjs';
import {
  AUTOMATED_FULFILLMENT_MANIFEST,
  COLORING_BOOK_FILES,
  COLORING_PACK_BUNDLE_FILES,
  COLORING_PACK_FILES,
  HELD_FULFILLMENT_SKUS
} from '../api/fulfillment-manifest.mjs';
import { createStripeWebhookRoute } from '../api/stripe-webhook.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const HONEY_SKU = 'COMM-20260908-MARKETPLACE-BASSO-AND-THE-HONEY-BEES-COLORING-BOOK-9';
const PACK_SKU = 'FIXTURE-DIGITAL-PACK';
const HELD_SKU = 'COMM-20260908-MARKETPLACE-FACTURFORGE-PRO-PACK-49';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'savage-automated-fulfillment-'));
  const goods = join(root, 'goods');
  const logDirectory = join(root, 'delivery-log');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(goods, { recursive: true }));
  t.after(() => rm(root, { recursive: true, force: true }));

  const honey = Buffer.from('%PDF-fixture-honey-book');
  const pack = Buffer.from('fixture digital pack archive bytes');
  const license = Buffer.from('fixture license and setup notes');
  await writeFile(join(goods, 'glitch-honey-book.pdf'), honey);
  await writeFile(join(goods, 'fixture-pack.zip'), pack);
  await writeFile(join(goods, 'fixture-license.txt'), license);

  const manifest = [
    {
      sku: HONEY_SKU,
      productName: 'Basso and the Honey Bees — Coloring Book',
      deliverables: [{
        path: 'glitch-honey-book.pdf', sha256: sha256(honey), bytes: honey.length,
        contentType: 'application/pdf', filename: 'glitch-honey-book.pdf'
      }]
    },
    {
      sku: PACK_SKU,
      productName: 'Fixture Digital Pack',
      deliverables: [
        {
          path: 'fixture-pack.zip', sha256: sha256(pack), bytes: pack.length,
          contentType: 'application/zip', filename: 'fixture-pack.zip'
        },
        {
          path: 'fixture-license.txt', sha256: sha256(license), bytes: license.length,
          contentType: 'text/plain', filename: 'fixture-license.txt'
        }
      ]
    }
  ];
  const sender = options.sender ?? new CaptureEmailSender();
  const alertSink = options.alertSink ?? null;
  const deliveryLog = new DeliveryLog(logDirectory);
  const fulfillment = new AutomatedFulfillment({
    manifest, goodsDirectory: goods, deliveryLog, sender, alertSink,
    heldSkus: HELD_FULFILLMENT_SKUS
  });
  return { root, goods, logDirectory, honey, pack, license, sender, alertSink, deliveryLog, fulfillment };
}

const purchase = (overrides = {}) => ({
  eventId: 'evt_fixture_delivery',
  sessionId: 'cs_test_fixture_delivery',
  customerEmail: 'buyer@example.invalid',
  sku: HONEY_SKU,
  amountTotal: 900,
  currency: 'usd',
  accountId: 'acct_fixture',
  livemode: false,
  observedAt: '2026-11-09T00:00:00.000Z',
  fulfillmentMode: 'automated',
  paymentIntentId: 'pi_fixture_delivery',
  ...overrides
});

test('production manifest is hash-declared, bundle-complete and excludes held SKUs', () => {
  const bySku = new Map(AUTOMATED_FULFILLMENT_MANIFEST.map((entry) => [entry.sku, entry]));
  assert.equal(bySku.get(HONEY_SKU).deliverables[0].sha256, COLORING_BOOK_FILES.honey.sha256);
  assert.equal(bySku.get('COLORING-BOOKS-BUNDLE-29').deliverables.length, 5);
  for (const held of HELD_FULFILLMENT_SKUS) assert.equal(bySku.has(held), false);
  for (const entry of AUTOMATED_FULFILLMENT_MANIFEST) {
    for (const file of entry.deliverables) assert.match(file.sha256, /^[a-f0-9]{64}$/);
  }
});

test('PDF good happy path sends one captured email and writes a private hash-chained log', async (t) => {
  const f = await fixture(t);
  const result = await f.fulfillment.fulfill(purchase());
  assert.equal(result.status, 'delivered');
  assert.equal(result.duplicate, false);
  assert.equal(f.sender.messages.length, 1);
  assert.equal(f.sender.messages[0].to, 'buyer@example.invalid');
  assert.equal(f.sender.messages[0].attachments.length, 1);
  assert.deepEqual(f.sender.messages[0].attachments[0].content, f.honey);
  assert.equal(f.sender.messages[0].attachments[0].sha256, sha256(f.honey));

  const records = await f.deliveryLog.records();
  assert.deepEqual(records.map((record) => record.outcome), ['reserved', 'delivered']);
  assert.equal(records[1].prevHash, records[0].recordHash);
  assert.equal(records[1].sku, HONEY_SKU);
  assert.equal(records[1].deliverables[0].sha256, sha256(f.honey));
  assert.equal(records[1].recipientDomainHash, recipientDomainHash('buyer@example.invalid'));
  const logText = await readFile(join(f.logDirectory, 'delivery-log.jsonl'), 'utf8');
  assert.equal(logText.includes('buyer@example.invalid'), false, 'full buyer email must never be logged');
});

test('digital pack happy path attaches every declared deliverable', async (t) => {
  const f = await fixture(t);
  const result = await f.fulfillment.fulfill(purchase({
    eventId: 'evt_fixture_pack', sessionId: 'cs_test_fixture_pack', sku: PACK_SKU,
    amountTotal: 4900
  }));
  assert.equal(result.status, 'delivered');
  assert.equal(f.sender.messages.length, 1);
  assert.deepEqual(
    f.sender.messages[0].attachments.map((attachment) => attachment.filename),
    ['fixture-pack.zip', 'fixture-license.txt']
  );
  const delivered = (await f.deliveryLog.records())
    .find((record) => record.outcome === 'delivered');
  assert.equal(delivered.deliverables.length, 2);
});

test('duplicate Stripe event produces exactly one delivery', async (t) => {
  const f = await fixture(t);
  const first = await f.fulfillment.fulfill(purchase());
  const second = await f.fulfillment.fulfill(purchase());
  assert.equal(first.status, 'delivered');
  assert.equal(second.status, 'delivered');
  assert.equal(second.duplicate, true);
  assert.equal(f.sender.messages.length, 1);
  const delivered = (await f.deliveryLog.records())
    .filter((record) => record.outcome === 'delivered');
  assert.equal(delivered.length, 1);
});

test('unknown and held SKUs refuse without sending and both refusals are logged', async (t) => {
  const f = await fixture(t);
  const unknown = await f.fulfillment.fulfill(purchase({
    eventId: 'evt_unknown_sku', sessionId: 'cs_test_unknown_sku', sku: 'UNKNOWN-SKU-404'
  }));
  const held = await f.fulfillment.fulfill(purchase({
    eventId: 'evt_held_sku', sessionId: 'cs_test_held_sku', sku: HELD_SKU
  }));
  assert.equal(unknown.status, 'refused');
  assert.equal(unknown.reason, 'unknown_sku');
  assert.equal(held.status, 'refused');
  assert.equal(held.reason, 'held_sku');
  assert.equal(f.sender.messages.length, 0);
  const refusals = (await f.deliveryLog.records())
    .filter((record) => record.outcome === 'refused')
    .map((record) => record.reason);
  assert.deepEqual(refusals, ['unknown_sku', 'held_sku']);
});

test('tampered deliverable refuses on hash mismatch before any email is produced', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.goods, 'glitch-honey-book.pdf'), Buffer.from('%PDF-tampered'));
  const result = await f.fulfillment.fulfill(purchase({
    eventId: 'evt_tampered_good', sessionId: 'cs_test_tampered_good'
  }));
  assert.equal(result.status, 'refused');
  assert.equal(result.reason, 'deliverable_hash_mismatch');
  assert.equal(f.sender.messages.length, 0);
  const [record] = await f.deliveryLog.records();
  assert.equal(record.outcome, 'refused');
  assert.equal(record.reason, 'deliverable_hash_mismatch');
});

test('HTTP email sender posts attachments as base64 through an injected fetch only', async () => {
  let request;
  const sender = new HttpEmailSender({
    endpoint: 'https://mail.example.invalid/send',
    apiKey: 'fixture-api-key',
    from: 'studio@example.invalid',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ id: 'msg_fixture' }) };
    }
  });
  const content = Buffer.from('fixture attachment');
  const result = await sender.send({
    to: 'buyer@example.invalid', subject: 'Your fixture', text: 'Attached.',
    attachments: [{
      filename: 'fixture.txt', contentType: 'text/plain', sha256: sha256(content), content
    }],
    metadata: { eventId: 'evt_fixture', sku: PACK_SKU }
  });
  assert.equal(result.id, 'msg_fixture');
  assert.equal(request.url, 'https://mail.example.invalid/send');
  assert.equal(request.options.redirect, 'error');
  const body = JSON.parse(request.options.body);
  assert.equal(body.attachments[0].contentBase64, content.toString('base64'));
  assert.equal(body.attachments[0].sha256, sha256(content));
});

// --- Route-level recorded Stripe-shaped fixtures (offline, signed locally). ---

const SECRET = 'whsec_offline_fulfillment_fixture';
const NOW = 1780000000;
const OFFERS = [
  {
    accountId: 'acct_offline_fulfillment', livemode: false,
    paymentLinkId: 'plink_offline_honey', priceId: 'price_offline_honey',
    sku: HONEY_SKU, amountTotal: 900, currency: 'usd', fulfillmentMode: 'automated'
  },
  {
    accountId: 'acct_offline_fulfillment', livemode: false,
    paymentLinkId: 'plink_offline_unknown', priceId: 'price_offline_unknown',
    sku: 'UNKNOWN-SKU-404', amountTotal: 100, currency: 'usd', fulfillmentMode: 'automated'
  },
  {
    accountId: 'acct_offline_fulfillment', livemode: false,
    paymentLinkId: 'plink_offline_held', priceId: 'price_offline_held',
    sku: HELD_SKU, amountTotal: 4900, currency: 'usd', fulfillmentMode: 'automated'
  }
];

test('live automation cannot start with a capture-only email sender', () => {
  const result = spawnSync(process.execPath, ['server.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      SAVAGE_STRIPE_PRODUCTS_JSON: JSON.stringify([{ ...OFFERS[0], livemode: true }]),
      FULFILLMENT_EMAIL_SENDER: 'capture'
    },
    encoding: 'utf8',
    timeout: 5000
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Live automated fulfillment requires the HTTPS email sender/);
});

function stripeEvent(offer, eventId, sessionId) {
  return {
    id: eventId, type: 'checkout.session.completed',
    account: offer.accountId, livemode: false,
    data: { object: {
      object: 'checkout.session', id: sessionId, status: 'complete', livemode: false,
      payment_link: offer.paymentLinkId, payment_status: 'paid',
      customer: 'cus_offline_fixture', customer_details: { email: 'buyer@example.invalid' },
      metadata: { sku: offer.sku }, amount_total: offer.amountTotal, currency: 'usd',
      line_items: { has_more: false, data: [{ quantity: 1, price: { id: offer.priceId } }] }
    } }
  };
}

function sign(value, secret = SECRET) {
  const raw = Buffer.from(JSON.stringify(value));
  const signature = createHmac('sha256', secret).update(`${NOW}.`).update(raw).digest('hex');
  return { raw, header: `t=${NOW},v1=${signature}` };
}

test('webhook route delivers once, rejects bad signatures, and logs unknown/held refusals', async (t) => {
  const f = await fixture(t);
  const purchaseDirectory = join(f.root, 'purchase-ledger');
  const route = createStripeWebhookRoute({
    signingSecret: SECRET, offers: OFFERS, ledgerDirectory: purchaseDirectory,
    nowSeconds: () => NOW, fulfillment: f.fulfillment
  });
  const server = createServer(async (req, res) => {
    if (await route(req, res)) return;
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/stripe/webhook`;
  const post = (packet) => fetch(url, {
    method: 'POST', headers: { 'stripe-signature': packet.header }, body: packet.raw
  });

  const honeyPacket = sign(stripeEvent(OFFERS[0], 'evt_route_honey', 'cs_test_route_honey'));
  const first = await post(honeyPacket);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).fulfillmentStatus, 'delivered');
  assert.equal(f.sender.messages.length, 1);

  const duplicate = await post(honeyPacket);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).duplicate, true);
  assert.equal(f.sender.messages.length, 1, 'purchase-ledger duplicate must not send again');

  const badSignature = await post(sign(
    stripeEvent(OFFERS[0], 'evt_route_bad_sig', 'cs_test_route_bad_sig'),
    'wrong_signing_secret_long'
  ));
  assert.equal(badSignature.status, 400);
  assert.equal(f.sender.messages.length, 1);

  const unknown = await post(sign(stripeEvent(OFFERS[1], 'evt_route_unknown', 'cs_test_route_unknown')));
  assert.equal(unknown.status, 200);
  assert.equal((await unknown.json()).fulfillmentReason, 'unknown_sku');

  const held = await post(sign(stripeEvent(OFFERS[2], 'evt_route_held', 'cs_test_route_held')));
  assert.equal(held.status, 200);
  assert.equal((await held.json()).fulfillmentReason, 'held_sku');
  assert.equal(f.sender.messages.length, 1);

  const reasons = (await f.deliveryLog.records())
    .filter((record) => record.outcome === 'refused').map((record) => record.reason);
  assert.deepEqual(reasons, ['unknown_sku', 'held_sku']);

  const fulfill = f.fulfillment.fulfill;
  f.fulfillment.fulfill = undefined;
  const newOrder = sign(stripeEvent(OFFERS[0], 'evt_adapter_outage', 'cs_test_adapter_outage'));
  for (const packet of [newOrder, newOrder]) {
    const unavailable = await post(packet);
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error, 'FULFILLMENT_UNAVAILABLE');
  }
  assert.equal(f.sender.messages.length, 1);
  f.fulfillment.fulfill = fulfill;
  const recovered = await post(newOrder);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).fulfillmentStatus, 'delivered');
  assert.equal(f.sender.messages.length, 2);
});

test('Stripe retries an explicitly rejected email using the original sale event', async (t) => {
  const sends = [];
  const sender = new HttpEmailSender({
    endpoint: 'https://mail.example.invalid/send',
    apiKey: 'fixture-api-key',
    from: 'studio@example.invalid',
    fetchImpl: async (_url, request) => {
      sends.push(JSON.parse(request.body).metadata.eventId);
      if (sends.length === 1) return new Response(null, { status: 429 });
      return Response.json({ id: 'msg_retried' });
    }
  });
  const f = await fixture(t, { sender });
  const openRoute = () => createStripeWebhookRoute({
    signingSecret: SECRET, offers: OFFERS, ledgerDirectory: join(f.root, 'purchase-ledger'),
    nowSeconds: () => NOW, fulfillment: f.fulfillment
  });
  let route = openRoute();
  const server = createServer((req, res) => route(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (eventId) => {
    const packet = sign(stripeEvent(OFFERS[0], eventId, 'cs_test_route_retry'));
    return fetch(base + '/api/stripe/webhook', {
      method: 'POST', headers: { 'stripe-signature': packet.header }, body: packet.raw
    });
  };

  const failed = await post('evt_original_sale');
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error, 'FULFILLMENT_DELIVERY_FAILED');

  route = openRoute();
  const resumed = await post('evt_second_notification');
  assert.equal(resumed.status, 200);
  assert.deepEqual(await resumed.json(), {
    received: true, recorded: false, duplicate: true, fulfillmentStatus: 'delivered'
  });
  const replay = await post('evt_original_sale');
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).fulfillmentStatus, 'delivered');
  assert.deepEqual(sends, ['evt_original_sale', 'evt_original_sale']);
  assert.deepEqual((await f.deliveryLog.records()).map(row => [row.eventId, row.outcome]), [
    ['evt_original_sale', 'reserved'], ['evt_original_sale', 'failed'],
    ['evt_original_sale', 'reserved'], ['evt_original_sale', 'delivered']
  ]);
});

test('an unconfirmed email result stays reserved and cannot send again on replay', async (t) => {
  let sends = 0;
  const sender = new HttpEmailSender({
    endpoint: 'https://mail.example.invalid/send',
    apiKey: 'fixture-api-key',
    from: 'studio@example.invalid',
    fetchImpl: async () => {
      sends += 1;
      throw new Error('connection lost after sending request');
    }
  });
  const alertSink = new CaptureAlertSink();
  const f = await fixture(t, { sender, alertSink });
  const paid = purchase();

  const unknown = await f.fulfillment.fulfill(paid);
  assert.equal(unknown.status, 'in_progress');
  assert.equal(unknown.reason, 'sender_acceptance_unconfirmed');
  assert.equal((await f.fulfillment.resume(paid)).status, 'in_progress');
  assert.equal(sends, 1);
  assert.deepEqual((await f.deliveryLog.records()).map(row => row.outcome), ['reserved', 'unconfirmed']);
  assert.equal(alertSink.alerts.length, 1);
  assert.equal(alertSink.alerts[0].reason, 'sender_acceptance_unconfirmed');
});

test('expansion-pack declarations match the private repo manifest values', () => {
  // Values recorded in sa6ag9/glitch-books-private/SHA256-MANIFEST.json;
  // that repo's verifier proves the PDFs themselves against them.
  const expected = {
    rain: ['glitch-rain-expansion-pack.pdf',
      '3e1f4ba88762d1e1337296b7f696c50abb56f5bfa1b9370b331b8f4a370e41f8', 1599216],
    honey: ['glitch-honey-expansion-pack.pdf',
      'c9b02b2a09811822ce71d26c101b16d46789a55a923fc4a28512bda5d7594a84', 1861323],
    moon: ['glitch-moon-expansion-pack.pdf',
      '3a782b4dfcd41264bebf15b25554a823081d0f02d103004ff038d3cd65835f14', 1537169],
    bridge: ['glitch-bridge-expansion-pack.pdf',
      'ad15da2edde5aaf89735d57edfe7c3480651487b9ebe4bbaba48b4e80df5bde9', 2179186],
    bird: ['glitch-bird-expansion-pack.pdf',
      '73e42bccba9e465fdb159cc6a3981c0d33edbbc24131dc270a63c52d72307a74', 1690766]
  };
  for (const [key, [path, sha, bytes]] of Object.entries(expected)) {
    assert.equal(COLORING_PACK_FILES[key].path, path);
    assert.equal(COLORING_PACK_FILES[key].sha256, sha);
    assert.equal(COLORING_PACK_FILES[key].bytes, bytes);
  }
  assert.deepEqual(COLORING_PACK_BUNDLE_FILES.map((file) => file.path),
    Object.values(expected).map(([path]) => path));
  // The declarations are not wired entries yet (no distinct pack SKUs
  // exist in the Stripe record), and they compose into a valid manifest
  // shape for the day the SKUs are assigned.
  const wiredSkus = new Set(AUTOMATED_FULFILLMENT_MANIFEST.map((entry) => entry.sku));
  for (const file of COLORING_PACK_BUNDLE_FILES)
    assert.equal([...wiredSkus].some((sku) => sku.includes(file.path)), false);
  assert.doesNotThrow(() => validateFulfillmentManifest([{
    sku: 'FIXTURE-PACK-ENTRY', productName: 'Fixture Pack',
    deliverables: [COLORING_PACK_FILES.rain]
  }]));
});

test('sender failure fires the alert sink and the failed record carries the alert outcome', async (t) => {
  const alertSink = new CaptureAlertSink();
  const f = await fixture(t, {
    alertSink,
    sender: { async send() { throw new Error('provider down'); } }
  });
  const result = await f.fulfillment.fulfill(purchase({
    eventId: 'evt_alert_failure', sessionId: 'cs_test_alert_failure'
  }));
  assert.equal(result.status, 'failed');
  assert.equal(alertSink.alerts.length, 1);
  assert.equal(alertSink.alerts[0].kind, 'fulfillment_failed');
  assert.equal(alertSink.alerts[0].sku, HONEY_SKU);
  assert.equal(JSON.stringify(alertSink.alerts[0]).includes('buyer@example.invalid'), false,
    'alert payload must never carry the buyer email');
  const failed = (await f.deliveryLog.records())
    .find((record) => record.outcome === 'failed');
  assert.deepEqual(failed.alert, { attempted: true, delivered: true });
});

test('refusals fire the alert sink; without a sink the record shows no attempt', async (t) => {
  const alertSink = new CaptureAlertSink();
  const f = await fixture(t, { alertSink });
  const refused = await f.fulfillment.fulfill(purchase({
    eventId: 'evt_alert_refusal', sessionId: 'cs_test_alert_refusal', sku: 'UNKNOWN-SKU-404'
  }));
  assert.equal(refused.status, 'refused');
  assert.equal(alertSink.alerts.length, 1);
  assert.equal(alertSink.alerts[0].kind, 'fulfillment_refused');
  assert.equal(alertSink.alerts[0].reason, 'unknown_sku');
  assert.deepEqual(refused.record.alert, { attempted: true, delivered: true });

  const g = await fixture(t);
  const quiet = await g.fulfillment.fulfill(purchase({
    eventId: 'evt_quiet_refusal', sessionId: 'cs_test_quiet_refusal', sku: 'UNKNOWN-SKU-404'
  }));
  assert.equal(quiet.status, 'refused');
  assert.deepEqual(quiet.record.alert, { attempted: false, delivered: false });
});

test('a throwing alert sink never changes the fulfillment outcome', async (t) => {
  const f = await fixture(t, {
    alertSink: { async alert() { throw new Error('alert provider down'); } },
    sender: { async send() { throw new Error('provider down'); } }
  });
  const result = await f.fulfillment.fulfill(purchase({
    eventId: 'evt_alert_sink_down', sessionId: 'cs_test_alert_sink_down'
  }));
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'sender_failed');
  assert.deepEqual(result.record.alert, { attempted: true, delivered: false });
});

test('HTTP alert sink posts the alert as JSON through an injected fetch only', async () => {
  let request;
  const sink = new HttpAlertSink({
    endpoint: 'https://alerts.example.invalid/hook',
    apiKey: 'fixture-alert-key',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ id: 'alert_fixture' }) };
    }
  });
  const result = await sink.alert({
    kind: 'fulfillment_failed', eventId: 'evt_fixture', sku: HONEY_SKU,
    outcome: 'failed', reason: 'sender_failed', recipientDomainHash: 'a'.repeat(64)
  });
  assert.equal(result.id, 'alert_fixture');
  assert.equal(request.url, 'https://alerts.example.invalid/hook');
  const body = JSON.parse(request.options.body);
  assert.equal(body.event, 'fulfillment_alert');
  assert.equal(body.kind, 'fulfillment_failed');
  assert.equal(request.options.headers.authorization, 'Bearer fixture-alert-key');
});

test('alert sink env factory: unset is null, capture captures, unknown throws', () => {
  assert.equal(createAlertSinkFromEnv({}), null);
  assert.equal(createAlertSinkFromEnv({ FULFILLMENT_ALERT_SINK: 'none' }), null);
  assert.ok(createAlertSinkFromEnv({ FULFILLMENT_ALERT_SINK: 'capture' }) instanceof CaptureAlertSink);
  assert.throws(() => createAlertSinkFromEnv({ FULFILLMENT_ALERT_SINK: 'smoke-signals' }),
    /FULFILLMENT_ALERT_SINK/);
});
