import { resolve } from 'node:path';
import { verifyPaidCheckout, verifySignedChargeDispute, verifySignedChargeRefund, verifySignedCheckoutEnvelope, verifySignedEventEnvelope, validateOfferCatalog, FULFILLMENT_EVENT_TYPES } from './stripe-verifier.mjs';
import { PurchaseLedger } from './purchase-ledger.mjs';

// One server process owns a ledger. Serialize refunds with checkout work,
// including automated dispatch, so a refund cannot overtake the send gate.
const ledgerTurns = new Map();
async function withLedgerTurn(key, work) {
  const run = (ledgerTurns.get(key) ?? Promise.resolve()).then(work);
  const tail = run.catch(() => {});
  ledgerTurns.set(key, tail);
  try { return await run; }
  finally { if (ledgerTurns.get(key) === tail) ledgerTurns.delete(key); }
}

function purchaseForDelivery(purchase, row) {
  const { sale, fulfillment } = row;
  if (sale.checkoutSessionId !== purchase.sessionId || sale.buyerEmail !== purchase.customerEmail
      || sale.sku !== purchase.sku || sale.amountTotal !== purchase.amountTotal
      || sale.currency !== purchase.currency || sale.accountId !== purchase.accountId
      || sale.livemode !== purchase.livemode || fulfillment.sourceEventId !== row.eventId
      || (sale.paymentIntentId && purchase.paymentIntentId && sale.paymentIntentId !== purchase.paymentIntentId))
    throw new Error('delivery retry conflicts with the original purchase');
  return {
    ...purchase,
    eventId: row.eventId,
    observedAt: sale.purchasedAt,
    paymentIntentId: sale.paymentIntentId ?? purchase.paymentIntentId
  };
}

async function readRaw(req, max = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('request too large'), { code: 'BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function respond(res, status, result) {
  const body = JSON.stringify(result);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body), 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  res.end(body);
}

/**
 * Retrieve line items from an authenticated Stripe API session lookup.
 * Stripe webhook events are minimal and do not auto-expand line_items.
 * No client-supplied URL or account ID is used.
 */
export async function retrieveStripeLineItems(sessionId, apiKey, fetchImpl = fetch) {
  if (typeof sessionId !== 'string' || !/^cs_(live|test)_[A-Za-z0-9_]+$/.test(sessionId))
    throw new Error('invalid checkout session ID');
  if (typeof apiKey !== 'string' || !/^(sk|rk)_(live|test)_[A-Za-z0-9_]+$/.test(apiKey))
    throw new Error('Stripe API key is not configured');
  const url = `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}/line_items?limit=2`;
  const response = await fetchImpl(url, { method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000) });
  if (!response?.ok) throw new Error('Stripe line-item lookup failed');
  const data = await response.json();
  if (!data || data.object !== 'list' || !Array.isArray(data.data)
      || data.data.length !== 1 || data.has_more !== false)
    throw new Error('Stripe line-item lookup returned ambiguous or incomplete items');
  return { data: data.data, has_more: false };
}

/** HTTP handler; caller must connect it to a server-side host, NOT static hosting. */
export function createStripeWebhookRoute({ signingSecret, stripeApiKey, offers, ledgerDirectory,
                                           nowSeconds, stripeFetch, fulfillment, reversalHook } = {}) {
  if (reversalHook !== undefined && typeof reversalHook !== 'function')
    throw new Error('Invalid reversal hook');
  if (typeof signingSecret !== 'string' || signingSecret.length < 16) throw new Error('Stripe webhook signing secret required');
  const catalog = validateOfferCatalog(offers);
  if (new Set(catalog.map((offer) => `${offer.accountId}/${offer.livemode}`)).size !== 1)
    throw new Error('All offers for one signing secret must bind one Stripe account and mode');
  if (catalog.some((offer) => offer.fulfillmentMode === 'automated')
      && (!fulfillment || typeof fulfillment.fulfill !== 'function'))
    throw new Error('Automatic fulfillment requires a configured fulfillment engine');
  if (fulfillment !== undefined && (!fulfillment || typeof fulfillment.fulfill !== 'function'))
    throw new Error('Invalid fulfillment engine');
  const ledger = new PurchaseLedger(ledgerDirectory, { accountId: catalog[0].accountId });
  const ledgerKey = resolve(ledgerDirectory);
  return async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname !== '/api/stripe/webhook') return false;
    if (req.method !== 'POST') { respond(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return true; }
    let raw;
    try { raw = await readRaw(req); }
    catch (error) { respond(res, error.code === 'BODY_TOO_LARGE' ? 413 : 500, { error: error.code ?? 'BODY_READ_FAILED' }); return true; }
    let signedEvent;
    try {
      signedEvent = verifySignedEventEnvelope(raw, req.headers['stripe-signature'],
                                              signingSecret, nowSeconds?.());
    } catch (error) {
      respond(res, 400, { received: false, error: 'CHECKOUT_REJECTED', reason: error.message });
      return true;
    }
    if (signedEvent.event.type === 'charge.refunded') {
      // Remember a verified refund even when its Checkout Session has not
      // arrived. A later matching checkout may never become actionable.
      let refund;
      try {
        refund = verifySignedChargeRefund(raw, req.headers['stripe-signature'],
                                          signingSecret, catalog, nowSeconds?.());
      } catch (error) {
        respond(res, 400, { received: false, error: 'CHECKOUT_REJECTED', reason: error.message });
        return true;
      }
      return withLedgerTurn(ledgerKey, async () => {
        try {
          const outcome = await ledger.revokeForRefund(refund);
          if (!outcome.matched) {
            respond(res, 200, { received: true, recorded: outcome.recorded, duplicate: outcome.duplicate,
                                revoked: false, unmatched: true });
          } else {
            // The purchase claim is revoked; downstream entitlements keyed
            // to the same payment (gateway credits) reverse through the
            // hook, inside the same ledger turn so a refund cannot be
            // acknowledged while its credit clawback is still unwritten.
            if (reversalHook) {
              await reversalHook({
                kind: 'refund', eventId: refund.eventId,
                paymentIntentId: refund.paymentIntentId, chargeId: refund.chargeId,
                amountRefunded: refund.amountRefunded
              });
            }
            respond(res, 200, { received: true, recorded: !outcome.duplicate, duplicate: outcome.duplicate,
                                revoked: true, claimState: 'revoked', fulfillmentStatus: 'revoked' });
          }
        } catch {
          // A failed durable write must be retried before acknowledgment.
          respond(res, 503, { received: false, error: 'PURCHASE_LEDGER_UNAVAILABLE' });
        }
        return true;
      });
    }
    if (reversalHook && (signedEvent.event.type === 'charge.dispute.created'
        || signedEvent.event.type === 'charge.dispute.closed')) {
      // Disputes reach the same hook: an opened dispute flags the
      // entitlement, a lost dispute claws it back, a won dispute clears
      // the flag. Without a configured hook, dispute events fall through
      // to the plain acknowledgment below, exactly as before.
      let dispute;
      try {
        dispute = verifySignedChargeDispute(raw, req.headers['stripe-signature'],
                                            signingSecret, catalog, nowSeconds?.());
      } catch (error) {
        respond(res, 400, { received: false, error: 'CHECKOUT_REJECTED', reason: error.message });
        return true;
      }
      try {
        const outcome = await reversalHook({
          kind: dispute.kind, eventId: dispute.eventId,
          paymentIntentId: dispute.paymentIntentId, chargeId: dispute.chargeId
        });
        respond(res, 200, { received: true, recorded: true,
                            matched: outcome?.matched ?? false,
                            duplicate: outcome?.duplicate ?? false });
      } catch {
        respond(res, 503, { received: false, error: 'REVERSAL_HOOK_UNAVAILABLE' });
      }
      return true;
    }
    if (!FULFILLMENT_EVENT_TYPES.has(signedEvent.event.type)) {
      // Authentic Stripe event that can neither claim nor revoke a
      // fulfillment (expiry and payment-intent notices): acknowledge it
      // so Stripe stops retrying, and record nothing. Only the two
      // fulfillment event types proceed to checkout verification below.
      respond(res, 200, { received: true, recorded: false, duplicate: false, ignored: true });
      return true;
    }
    let envelope;
    try {
      envelope = verifySignedCheckoutEnvelope(raw, req.headers['stripe-signature'],
                                             signingSecret, nowSeconds?.());
    } catch (error) {
      respond(res, 400, { received: false, error: 'CHECKOUT_REJECTED', reason: error.message });
      return true;
    }
    let enrichedLineItems;
    if (!envelope.session.line_items) {
      // Normal Stripe webhook: authenticate to Stripe to get the missing rows.
      // Refuse the event if enrichment fails; HTTP 503 allows retry without
      // ever recording an unverified order.
      try {
        enrichedLineItems = await retrieveStripeLineItems(envelope.session.id,
                                                          stripeApiKey, stripeFetch);
      } catch {
        respond(res, 503, { received: false, error: 'STRIPE_LINE_ITEMS_UNAVAILABLE' });
        return true;
      }
    }
    let purchase;
    try {
      purchase = verifyPaidCheckout(raw, req.headers['stripe-signature'], signingSecret, catalog,
                                    nowSeconds?.(), enrichedLineItems);
    } catch (error) {
      respond(res, 400, { received: false, error: 'CHECKOUT_REJECTED', reason: error.message });
      return true;
    }
    return withLedgerTurn(ledgerKey, async () => {
      let outcome;
      try {
        outcome = await ledger.record(purchase);
      } catch {
        // Do not acknowledge an order that could not be durably committed.
        respond(res, 503, { received: false, error: 'PURCHASE_LEDGER_UNAVAILABLE' });
        return true;
      }
      if (outcome.inProgress) {
        respond(res, 503, { received: false, error: 'PURCHASE_IN_PROGRESS' });
        return true;
      }
      // Resume only through an adapter that can reconcile its own previous
      // attempts. Use the original sale event even if Stripe sent a new event
      // ID for this Checkout Session.
      const recordedStatus = outcome.revoked ? 'revoked' : outcome.row?.fulfillment?.status ?? 'pending';
      if (purchase.fulfillmentMode !== 'automated' || outcome.row?.fulfillment?.method !== 'automated'
          || outcome.revoked) {
        respond(res, 200, { received: true, recorded: outcome.recorded, duplicate: outcome.duplicate,
                            fulfillmentStatus: recordedStatus });
        return true;
      }
      let delivery;
      try {
        if (typeof fulfillment?.fulfill !== 'function') throw new Error('fulfillment adapter unavailable');
        const deliver = outcome.duplicate ? fulfillment.resume : fulfillment.fulfill;
        delivery = outcome.duplicate && typeof deliver !== 'function'
          ? null
          : await deliver.call(fulfillment, purchaseForDelivery(purchase, outcome.row));
      } catch {
        respond(res, 503, { received: false, error: 'FULFILLMENT_UNAVAILABLE' });
        return true;
      }
      if (delivery === null && outcome.duplicate) {
        respond(res, 200, { received: true, recorded: outcome.recorded, duplicate: outcome.duplicate,
                            fulfillmentStatus: recordedStatus });
      } else if (typeof delivery?.status !== 'string') {
        respond(res, 503, { received: false, error: 'FULFILLMENT_UNAVAILABLE' });
      } else if (delivery.status === 'delivered') {
        respond(res, 200, { received: true, recorded: outcome.recorded,
                            duplicate: outcome.duplicate || delivery.duplicate === true,
                            fulfillmentStatus: 'delivered' });
      } else if (delivery.status === 'in_progress') {
        respond(res, 200, { received: true, recorded: outcome.recorded, duplicate: true,
                            fulfillmentStatus: 'delivery_in_progress' });
      } else if (delivery.status === 'failed') {
        // A transient sender failure is not acknowledged as complete;
        // Stripe can retry the event and the delivery log permits a retry
        // after its explicit failed record.
        respond(res, 503, { received: false, error: 'FULFILLMENT_DELIVERY_FAILED' });
      } else {
        respond(res, 200, { received: true, recorded: outcome.recorded, duplicate: outcome.duplicate,
                            fulfillmentStatus: 'fulfillment_refused', fulfillmentReason: delivery.reason });
      }
      return true;
    });
  };
}
