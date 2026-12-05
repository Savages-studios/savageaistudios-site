import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStripeWebhookRoute } from '../api/stripe-webhook.mjs';
import { validateOfferCatalog } from '../api/stripe-verifier.mjs';
import { CaptureEmailSender } from '../api/fulfillment.mjs';
import {
  GATEWAY_CREDIT_TIERS,
  GATEWAY_DRAW_TABLE,
  GatewayCreditFulfillment,
  GatewayCreditLedger,
  createFulfillmentDispatcher,
  drawCost,
  gatewayOffers,
  gatewayTierForSku
} from '../api/gateway-credits.mjs';
import { createGatewayCreditRoutes } from '../api/gateway-routes.mjs';

/**
 * The full Actor Gateway chain in TEST mode. The offers under test are
 * the canonical account's real test-mode bindings (gatewayOffers(false)
 * — the test payment links, prices and products read from Stripe on
 * 2026-12-05, each test link carrying its tier's `sku` metadata). The
 * events are signed fixtures in the repo's established offline style:
 * no live Stripe call is needed to prove the mechanism, and no live
 * money moves.
 */
const SECRET = 'whsec_offline_gateway_fixture';
const NOW = 1780000000;
const TEST_OFFERS = gatewayOffers(false);

const signed = (value) => {
  const raw = Buffer.from(JSON.stringify(value));
  const hash = createHmac('sha256', SECRET).update(`${NOW}.`).update(raw).digest('hex');
  return { raw, header: `t=${NOW},v1=${hash}` };
};

const checkoutEvent = (offer, { eventId, sessionId, paymentIntentId, email }) => ({
  id: eventId, type: 'checkout.session.completed', account: offer.accountId, livemode: false,
  data: { object: {
    object: 'checkout.session', id: sessionId, status: 'complete', livemode: false,
    payment_link: offer.paymentLinkId, payment_status: 'paid', payment_intent: paymentIntentId,
    customer: 'cus_test_gateway', customer_details: { email },
    metadata: { sku: offer.sku }, amount_total: offer.amountTotal, currency: 'usd',
    line_items: { has_more: false, data: [{ quantity: 1, price: { id: offer.priceId } }] }
  } }
});

const refundEvent = ({ eventId, chargeId, paymentIntentId, amountRefunded }) => ({
  id: eventId, type: 'charge.refunded', account: 'acct_1UDhFvCA21F1OObS', livemode: false,
  data: { object: {
    object: 'charge', id: chargeId, payment_intent: paymentIntentId,
    amount_refunded: amountRefunded, livemode: false
  } }
});

const disputeEvent = ({ eventId, type, chargeId, paymentIntentId, status }) => ({
  id: eventId, type, account: 'acct_1UDhFvCA21F1OObS', livemode: false,
  data: { object: {
    object: 'charge.dispute', charge: chargeId, payment_intent: paymentIntentId,
    status, livemode: false
  } }
});

async function startGateway(t) {
  const directory = await mkdtemp(join(tmpdir(), 'savage-gateway-'));
  const purchaseDirectory = join(directory, 'purchases');
  const creditDirectory = join(directory, 'credits');
  const sender = new CaptureEmailSender();
  const ledger = new GatewayCreditLedger(creditDirectory);
  const gateway = new GatewayCreditFulfillment({ ledger, sender });
  const route = createStripeWebhookRoute({
    signingSecret: SECRET,
    offers: TEST_OFFERS,
    ledgerDirectory: purchaseDirectory,
    nowSeconds: () => NOW,
    fulfillment: createFulfillmentDispatcher({ gatewayFulfillment: gateway }),
    reversalHook: (reversal) => gateway.applyReversal(reversal)
  });
  const gatewayRoute = createGatewayCreditRoutes({ ledger });
  const server = createServer(async (req, res) => {
    try {
      if (await route(req, res)) return;
      if (await gatewayRoute(req, res)) return;
      res.writeHead(404).end();
    } catch { res.writeHead(500).end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    sender, ledger, creditDirectory, base,
    postEvent: (value) => fetch(`${base}/api/stripe/webhook`, {
      method: 'POST',
      headers: { 'stripe-signature': signed(value).header, 'content-type': 'application/json' },
      body: signed(value).raw
    }),
    balance: (token) => fetch(`${base}/api/gateway/balance`, {
      headers: { authorization: `Bearer ${token}` }
    }),
    draw: (token, actorId, drawId) => fetch(`${base}/api/gateway/draw`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ actorId, drawId })
    })
  };
}

function tokenFromEmail(sender, email) {
  const message = sender.messages.find((m) => m.to === email);
  assert.ok(message, `grant email sent to ${email}`);
  const match = message.text.match(/gateway access token is: ([a-f0-9]{64})/);
  assert.ok(match, 'grant email carries the access token');
  return match[1];
}

test('denomination and draw table: 1 credit = 1 standard actor call, sold at 10 per dollar', () => {
  assert.deepEqual(GATEWAY_CREDIT_TIERS.map((t) => [t.sku, t.credits, t.amountTotal]), [
    ['GATEWAY-CREDITS-10', 100, 1000],
    ['GATEWAY-CREDITS-25', 250, 2500],
    ['GATEWAY-CREDITS-100', 1000, 10000]
  ]);
  const actors = Object.entries(GATEWAY_DRAW_TABLE);
  assert.equal(actors.length, 69, 'the draw table names every actor in the gateway catalog');
  assert.ok(actors.every(([, cost]) => cost === 1), 'every catalog actor is a standard call');
  assert.equal(drawCost('email-validator'), 1);
  assert.equal(drawCost('google-maps-scraper'), 1);
  assert.equal(drawCost('not-a-real-actor'), null);
  assert.equal(gatewayTierForSku('GATEWAY-CREDITS-25').credits, 250);
  assert.equal(gatewayTierForSku('COLORING-BOOKS-BUNDLE-29'), null);
  assert.equal(validateOfferCatalog(gatewayOffers(false)).length, 3);
  assert.equal(validateOfferCatalog(gatewayOffers(true)).length, 3);
});

for (const offer of TEST_OFFERS) {
  test(`test-mode chain for ${offer.sku}: purchase -> grant -> balance -> draw -> refusal`, async (t) => {
    const gw = await startGateway(t);
    const tier = gatewayTierForSku(offer.sku);
    const email = `buyer-${offer.sku.toLowerCase()}@example.invalid`;
    const tag = offer.sku.replace(/[^A-Za-z0-9]/g, '');
    const purchase = await gw.postEvent(checkoutEvent(offer, {
      eventId: `evt_test_gw_${tag}`,
      sessionId: `cs_test_gw_${tag}`,
      paymentIntentId: `pi_test_gw_${tag}`,
      email
    }));
    assert.equal(purchase.status, 200);
    assert.equal((await purchase.json()).fulfillmentStatus, 'delivered');

    const token = tokenFromEmail(gw.sender, email);
    const grantMail = gw.sender.messages.find((m) => m.to === email);
    assert.match(grantMail.text, new RegExp(`${tier.credits} Actor Gateway credits`));

    const balanceResponse = await gw.balance(token);
    assert.equal(balanceResponse.status, 200);
    assert.deepEqual(await balanceResponse.json(),
      { status: 'ok', balance: tier.credits, deficit: 0, flagged: false });

    const drawn = await gw.draw(token, 'email-validator', 'draw-first');
    assert.equal(drawn.status, 200);
    assert.deepEqual(await drawn.json(), {
      status: 'drawn', duplicate: false, actorId: 'email-validator',
      creditsDrawn: 1, balance: tier.credits - 1
    });

    const replay = await gw.draw(token, 'email-validator', 'draw-first');
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.duplicate, true);
    assert.equal(replayBody.balance, tier.credits - 1, 'a replayed draw never decrements twice');

    const unknown = await gw.draw(token, 'not-a-real-actor', 'draw-unknown');
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).reason, 'unknown_actor');

    const badToken = await gw.balance('f'.repeat(64));
    assert.equal(badToken.status, 401);
    const noToken = await gw.draw(null, 'email-validator', 'draw-anon');
    assert.equal(noToken.status, 401);

    const after = await gw.balance(token);
    assert.equal((await after.json()).balance, tier.credits - 1,
      'refused and anonymous draws never move the balance');
  });
}

test('insufficient balance: the $10 pack draws exactly 100 calls, the 101st is refused', async (t) => {
  const gw = await startGateway(t);
  const offer = TEST_OFFERS[0];
  const email = 'heavy-user@example.invalid';
  await gw.postEvent(checkoutEvent(offer, {
    eventId: 'evt_test_gw_drain', sessionId: 'cs_test_gw_drain',
    paymentIntentId: 'pi_test_gw_drain', email
  }));
  const token = tokenFromEmail(gw.sender, email);
  for (let i = 1; i <= 100; i += 1) {
    const response = await gw.draw(token, 'whois-lookup', `drain-${i}`);
    assert.equal(response.status, 200, `draw ${i}`);
    assert.equal((await response.json()).balance, 100 - i);
  }
  const refused = await gw.draw(token, 'whois-lookup', 'drain-101');
  assert.equal(refused.status, 402);
  const refusedBody = await refused.json();
  assert.equal(refusedBody.reason, 'insufficient_balance');
  assert.equal(refusedBody.balance, 0);
  assert.equal(refusedBody.creditsRequired, 1);
  const replayRefusal = await gw.draw(token, 'whois-lookup', 'drain-101');
  assert.equal(replayRefusal.status, 402);
  assert.equal((await replayRefusal.json()).duplicate, true);
});

test('duplicate purchase events grant exactly once, however Stripe redelivers', async (t) => {
  const gw = await startGateway(t);
  const offer = TEST_OFFERS[1];
  const email = 'duplicate-buyer@example.invalid';
  const event = checkoutEvent(offer, {
    eventId: 'evt_test_gw_dup', sessionId: 'cs_test_gw_dup',
    paymentIntentId: 'pi_test_gw_dup', email
  });
  const first = await gw.postEvent(event);
  assert.equal((await first.json()).fulfillmentStatus, 'delivered');
  const sameEvent = await gw.postEvent(event);
  assert.equal((await sameEvent.json()).duplicate, true);
  const newEventSameSession = await gw.postEvent(checkoutEvent(offer, {
    eventId: 'evt_test_gw_dup_2', sessionId: 'cs_test_gw_dup',
    paymentIntentId: 'pi_test_gw_dup', email
  }));
  assert.equal((await newEventSameSession.json()).duplicate, true);
  const token = tokenFromEmail(gw.sender, email);
  const balance = await gw.balance(token);
  assert.equal((await balance.json()).balance, 250, 'one paid session grants exactly one pack');
});

test('a gateway event that fails verifier binding grants nothing', async (t) => {
  const gw = await startGateway(t);
  const offer = TEST_OFFERS[0];
  const event = checkoutEvent(offer, {
    eventId: 'evt_test_gw_forged', sessionId: 'cs_test_gw_forged',
    paymentIntentId: 'pi_test_gw_forged', email: 'forged@example.invalid'
  });
  event.data.object.metadata = { build: 'phase2-consolidation-2026-11-24' };
  const response = await gw.postEvent(event);
  assert.equal(response.status, 400, 'a session without the tier sku metadata is rejected');
  assert.equal(gw.sender.messages.length, 0, 'no grant email was sent');
});

test('refund of an unspent pack claws the whole grant back', async (t) => {
  const gw = await startGateway(t);
  const offer = TEST_OFFERS[1];
  const email = 'refundee@example.invalid';
  await gw.postEvent(checkoutEvent(offer, {
    eventId: 'evt_test_gw_refund', sessionId: 'cs_test_gw_refund',
    paymentIntentId: 'pi_test_gw_refund', email
  }));
  const token = tokenFromEmail(gw.sender, email);
  const refund = await gw.postEvent(refundEvent({
    eventId: 'evt_test_gw_refund_evt', chargeId: 'ch_test_gw_refund',
    paymentIntentId: 'pi_test_gw_refund', amountRefunded: 2500
  }));
  assert.equal(refund.status, 200);
  assert.equal((await refund.json()).revoked, true);
  const balance = await gw.balance(token);
  assert.deepEqual(await balance.json(), { status: 'ok', balance: 0, deficit: 0, flagged: false });
  const draw = await gw.draw(token, 'email-validator', 'after-refund');
  assert.equal(draw.status, 402);
  const duplicateRefund = await gw.postEvent(refundEvent({
    eventId: 'evt_test_gw_refund_evt_2', chargeId: 'ch_test_gw_refund',
    paymentIntentId: 'pi_test_gw_refund', amountRefunded: 2500
  }));
  assert.equal(duplicateRefund.status, 200, 'a duplicate refund is acknowledged, not an error');
  const after = await gw.balance(token);
  assert.equal((await after.json()).balance, 0, 'a duplicate refund never claws back twice');
});

test('refund after spending flags the shortfall; the next grant offsets it first', async (t) => {
  const gw = await startGateway(t);
  const ten = TEST_OFFERS[0];
  const twentyFive = TEST_OFFERS[1];
  const email = 'spender@example.invalid';
  await gw.postEvent(checkoutEvent(ten, {
    eventId: 'evt_test_gw_spend', sessionId: 'cs_test_gw_spend',
    paymentIntentId: 'pi_test_gw_spend', email
  }));
  const token = tokenFromEmail(gw.sender, email);
  for (let i = 1; i <= 30; i += 1) {
    assert.equal((await gw.draw(token, 'dns-records-api', `spend-${i}`)).status, 200);
  }
  assert.equal((await (await gw.balance(token)).json()).balance, 70);
  await gw.postEvent(refundEvent({
    eventId: 'evt_test_gw_spend_refund', chargeId: 'ch_test_gw_spend',
    paymentIntentId: 'pi_test_gw_spend', amountRefunded: 1000
  }));
  const flagged = await (await gw.balance(token)).json();
  assert.deepEqual(flagged, { status: 'ok', balance: 0, deficit: 30, flagged: true },
    'the 70 unspent credits are clawed back; the 30 spent become a flagged deficit');
  const blocked = await gw.draw(token, 'dns-records-api', 'while-flagged');
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).reason, 'account_flagged');

  await gw.postEvent(checkoutEvent(twentyFive, {
    eventId: 'evt_test_gw_topup', sessionId: 'cs_test_gw_topup',
    paymentIntentId: 'pi_test_gw_topup', email
  }));
  const topped = await (await gw.balance(token)).json();
  assert.deepEqual(topped, { status: 'ok', balance: 220, deficit: 0, flagged: false },
    'the new 250-credit grant offsets the 30 deficit before reaching the balance');
  assert.equal((await gw.draw(token, 'dns-records-api', 'after-topup')).status, 200);
});

test('disputes flag on open, clear on won, and claw back on lost', async (t) => {
  const gw = await startGateway(t);
  const offer = TEST_OFFERS[0];
  const email = 'disputed@example.invalid';
  await gw.postEvent(checkoutEvent(offer, {
    eventId: 'evt_test_gw_dispute', sessionId: 'cs_test_gw_dispute',
    paymentIntentId: 'pi_test_gw_dispute', email
  }));
  const token = tokenFromEmail(gw.sender, email);
  const opened = await gw.postEvent(disputeEvent({
    eventId: 'evt_test_gw_dispute_open', type: 'charge.dispute.created',
    chargeId: 'ch_test_gw_dispute', paymentIntentId: 'pi_test_gw_dispute',
    status: 'warning_needs_response'
  }));
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).matched, true);
  const flagged = await (await gw.balance(token)).json();
  assert.deepEqual(flagged, { status: 'ok', balance: 100, deficit: 0, flagged: true },
    'an open dispute flags the account without touching the balance');
  assert.equal((await gw.draw(token, 'email-validator', 'during-dispute')).status, 403);

  const won = await gw.postEvent(disputeEvent({
    eventId: 'evt_test_gw_dispute_won', type: 'charge.dispute.closed',
    chargeId: 'ch_test_gw_dispute', paymentIntentId: 'pi_test_gw_dispute', status: 'won'
  }));
  assert.equal(won.status, 200);
  const cleared = await (await gw.balance(token)).json();
  assert.equal(cleared.flagged, false);
  assert.equal((await gw.draw(token, 'email-validator', 'after-won')).status, 200);

  const email2 = 'dispute-loser@example.invalid';
  await gw.postEvent(checkoutEvent(offer, {
    eventId: 'evt_test_gw_dispute2', sessionId: 'cs_test_gw_dispute2',
    paymentIntentId: 'pi_test_gw_dispute2', email: email2
  }));
  const token2 = tokenFromEmail(gw.sender, email2);
  await gw.postEvent(disputeEvent({
    eventId: 'evt_test_gw_dispute2_open', type: 'charge.dispute.created',
    chargeId: 'ch_test_gw_dispute2', paymentIntentId: 'pi_test_gw_dispute2',
    status: 'needs_response'
  }));
  const lost = await gw.postEvent(disputeEvent({
    eventId: 'evt_test_gw_dispute2_lost', type: 'charge.dispute.closed',
    chargeId: 'ch_test_gw_dispute2', paymentIntentId: 'pi_test_gw_dispute2', status: 'lost'
  }));
  assert.equal(lost.status, 200);
  const clawed = await (await gw.balance(token2)).json();
  assert.equal(clawed.balance, 0, 'a lost dispute claws the grant back like a refund');
});

test('the credit log is hash-chained: tampering refuses every further operation', async (t) => {
  const gw = await startGateway(t);
  const offer = TEST_OFFERS[0];
  const email = 'tamper@example.invalid';
  await gw.postEvent(checkoutEvent(offer, {
    eventId: 'evt_test_gw_tamper', sessionId: 'cs_test_gw_tamper',
    paymentIntentId: 'pi_test_gw_tamper', email
  }));
  const token = tokenFromEmail(gw.sender, email);
  const logPath = join(gw.creditDirectory, 'gateway-credit-log.jsonl');
  const original = await readFile(logPath, 'utf8');
  await appendFile(logPath, original.split('\n')[0].replace('100', '99999') + '\n');
  await assert.rejects(
    () => gw.ledger.draw({ token, actorId: 'email-validator', drawId: 'post-tamper' }),
    /hash chain is broken/
  );
});

test('operator token reissue retires the old token immediately', async (t) => {
  const gw = await startGateway(t);
  const offer = TEST_OFFERS[0];
  const email = 'lost-token@example.invalid';
  await gw.postEvent(checkoutEvent(offer, {
    eventId: 'evt_test_gw_reissue', sessionId: 'cs_test_gw_reissue',
    paymentIntentId: 'pi_test_gw_reissue', email
  }));
  const oldToken = tokenFromEmail(gw.sender, email);
  const reissued = await gw.ledger.reissueToken(email);
  assert.ok(reissued?.token);
  assert.notEqual(reissued.token, oldToken);
  assert.equal((await gw.balance(oldToken)).status, 401);
  const view = await (await gw.balance(reissued.token)).json();
  assert.equal(view.balance, 100);
  assert.equal(await gw.ledger.reissueToken('nobody@example.invalid'), null);
});
