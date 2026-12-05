/**
 * Proof Stack entitlement delivery service (R-003).
 *
 * Replaces the defective static delivery boundary (a page that printed
 * "Payment confirmed" and linked a public archive) with server-side
 * entitlement: an order is believed only after this service reconciles
 * Stripe's own objects against the trusted offer record; a buyer is
 * believed only after proving control of the checkout mailbox; bytes move
 * only behind a signed, single-use, five-minute download grant that is
 * consumed atomically after a fresh provider read. Every failure mode
 * fails closed with zero paid bytes.
 *
 * Standard library only. Provider access goes through the injected
 * read client (api/stripe-api-client.mjs); mail goes through the injected
 * sender (api/fulfillment.mjs sender shape). No secret values are logged:
 * the audit trail records decision categories and internal references.
 */
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { validateProofStackOffer, VERIFIED_UNSIGNED_WORDING, sha256Hex } from './proof-stack-offer.mjs';
import { audit, enqueueFailure } from './entitlement-store.mjs';
import { recipientHash, recipientDomainHash } from './fulfillment.mjs';

export const CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const CHALLENGE_MAX_ATTEMPTS = 5;
export const CHALLENGE_MAX_SENDS_PER_HOUR = 5;
export const CHALLENGE_RESEND_MIN_MS = 30 * 1000;
export const BUYER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const BUYER_SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
export const GRANT_TTL_SECONDS = 300;
export const LOOKUP_TTL_MS = 30 * 60 * 1000;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OPEN_DISPUTE_STATUSES = new Set([
  'warning_needs_response', 'warning_under_review', 'needs_response',
  'under_review', 'charge_refunded'
]);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}
function denied(reason) { return { decision: 'denied', reason }; }

function hmacHex(key, value) {
  return createHmac('sha256', key).update(value).digest('hex');
}
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
function base64url(value) {
  return Buffer.from(value).toString('base64url');
}
function studioReference() {
  return `PS-${randomBytes(8).toString('hex').toUpperCase()}`;
}

/** Worst-of reversal evaluation from fresh provider objects. */
export function evaluateReversals({ charge, refunds, disputes, amountTotal }) {
  const reasons = [];
  let refundedSucceeded = 0;
  let refundInFlight = false;
  for (const refund of refunds ?? []) {
    if (refund.status === 'succeeded') refundedSucceeded += refund.amount ?? 0;
    else if (refund.status === 'pending' || refund.status === 'requires_action') refundInFlight = true;
  }
  for (const dispute of disputes ?? []) {
    if (dispute.status === 'lost') return { state: 'revoked', reasons: ['dispute_lost'], refundedSucceeded };
    if (OPEN_DISPUTE_STATUSES.has(dispute.status)) reasons.push('dispute_open');
  }
  if (refundedSucceeded >= amountTotal && amountTotal > 0)
    return { state: 'revoked', reasons: ['refund_full'], refundedSucceeded };
  if (refundedSucceeded > 0) reasons.push('refund_partial');
  if (refundInFlight) reasons.push('refund_pending');
  if ((charge?.amount_refunded ?? 0) > refundedSucceeded)
    reasons.push('refund_unresolved');
  const unique = [...new Set(reasons)];
  return unique.length
    ? { state: 'held', reasons: unique, refundedSucceeded }
    : { state: 'clear', reasons: [], refundedSucceeded };
}

export class ProofStackDelivery {
  constructor({
    offer, stripeClient, store, sender,
    challengeKey, grantKeys, archivePath,
    deliveryPaused = false, now = () => new Date()
  } = {}) {
    validateProofStackOffer(offer);
    if (!stripeClient || typeof stripeClient.getCheckoutSession !== 'function')
      throw new Error('Stripe read client required');
    if (!store || typeof store.transact !== 'function') throw new Error('entitlement store required');
    if (!sender || typeof sender.send !== 'function') throw new Error('email sender required');
    if (typeof challengeKey !== 'string' || challengeKey.length < 16)
      throw new Error('mailbox challenge key required');
    if (!grantKeys || typeof grantKeys.current !== 'string'
        || !grantKeys.keys || typeof grantKeys.keys[grantKeys.current] !== 'string'
        || grantKeys.keys[grantKeys.current].length < 16)
      throw new Error('download grant key ring required');
    if (Object.values(grantKeys.keys).includes(challengeKey))
      throw new Error('grant keys and mailbox challenge key must be independent');
    if (typeof archivePath !== 'string' || archivePath.length === 0)
      throw new Error('private archive path required');
    this.offer = offer;
    this.stripe = stripeClient;
    this.store = store;
    this.sender = sender;
    this.challengeKey = challengeKey;
    this.grantKeys = grantKeys;
    this.archivePath = archivePath;
    this.deliveryPaused = deliveryPaused === true;
    this.now = now;
  }

  /**
   * Reconcile one checkout session against Stripe's current objects and
   * the trusted offer record. Returns a buyer-safe status; the full order
   * stays server-side. Provider errors propagate (callers fail closed).
   */
  async reconcileOrder(sessionId) {
    const offer = this.offer;
    const session = await this.stripe.getCheckoutSession(sessionId);
    const binding = this.#checkBinding(session);
    if (binding !== true) {
      await this.store.transact((state) => {
        audit(state, this.now, 'reconcile', 'denied', { reason: binding });
      });
      return denied(binding);
    }
    const lineItems = await this.stripe.listLineItems(sessionId);
    const itemCheck = this.#checkLineItems(lineItems);
    if (itemCheck !== true) {
      await this.store.transact((state) => {
        audit(state, this.now, 'reconcile', 'denied', { reason: itemCheck });
      });
      return denied(itemCheck);
    }
    const payment = this.#checkPayment(session);
    const email = session.customer_details?.email ?? session.customer_email;
    let reversal = { state: 'clear', reasons: [], refundedSucceeded: 0 };
    let reversalFacts = { refundsCount: 0, disputesCount: 0, chargeAmountRefunded: 0 };
    let chargeId = null;
    let paymentIntentId = null;
    if (payment === true) {
      const pi = session.payment_intent;
      paymentIntentId = pi.id;
      chargeId = pi.latest_charge?.id ?? null;
      if (!chargeId) fail('PROVIDER_INCOMPLETE', 'paid session has no charge');
      const [refunds, disputes] = await Promise.all([
        this.stripe.listRefundsForCharge(chargeId),
        this.stripe.listDisputesForCharge(chargeId)
      ]);
      reversal = evaluateReversals({
        charge: pi.latest_charge, refunds, disputes, amountTotal: offer.amountTotal
      });
      reversalFacts = {
        refundsCount: refunds.length,
        disputesCount: disputes.length,
        chargeAmountRefunded: pi.latest_charge?.amount_refunded ?? 0
      };
    }
    const entitlement = payment !== true ? 'pending'
      : reversal.state === 'clear' ? 'eligible' : reversal.state;
    const outcome = await this.store.transact(async (state) => {
      let order = state.orders[sessionId];
      if (!order) {
        let ref = studioReference();
        while (state.byStudioRef[ref]) ref = studioReference();
        order = {
          sessionId,
          studioRef: ref,
          sku: offer.sku,
          amountTotal: offer.amountTotal,
          currency: offer.currency,
          archiveVersion: offer.archive.version,
          archiveDigest: offer.archive.sha256,
          buyerEmail: email,
          buyerEmailHash: recipientHash(email),
          buyerDomainHash: recipientDomainHash(email),
          paymentIntentId: null,
          chargeId: null,
          entitlement: 'pending',
          reversalReasons: [],
          revision: 0,
          createdAt: this.now().toISOString(),
          updatedAt: this.now().toISOString(),
          receiptIssuedAt: null,
          delivery: { state: 'queued', attempts: [] },
          timeline: []
        };
        state.orders[sessionId] = order;
        state.byStudioRef[ref] = sessionId;
      }
      const before = `${order.entitlement}|${order.reversalReasons.join(',')}`;
      if (paymentIntentId) order.paymentIntentId = paymentIntentId;
      if (chargeId) order.chargeId = chargeId;
      let finalEntitlement = entitlement;
      let finalReasons = reversal.reasons;
      if (chargeId) {
        // A restrictive provider-event hold can worsen, never improve,
        // the fresh-read outcome in the same pass: the provider read may
        // lag the event that recorded the hold. The hold is retired only
        // when the fresh read positively accounts for the held fact: a
        // clear evaluation, the charge's refunded total fully explained
        // by the refund objects actually read, and at least one reversal
        // object observed for this charge (an empty read cannot confirm
        // an event's fact either way). Operator holds are never touched
        // here; they are released only by an operator decision.
        const holdKeys = [`charge:${chargeId}`, `pi:${paymentIntentId}`];
        let holdState = null;
        const holdReasons = [];
        for (const key of holdKeys) {
          const hold = state.holds[key];
          if (!hold || hold.operatorHold) continue;
          if (hold.state === 'revoked') holdState = 'revoked';
          else if (holdState !== 'revoked') holdState = 'held';
          if (hold.reason && !holdReasons.includes(hold.reason)) holdReasons.push(hold.reason);
        }
        const corroborated = reversalFacts.refundsCount + reversalFacts.disputesCount > 0;
        const explained = reversal.state === 'clear'
          && reversalFacts.chargeAmountRefunded === reversal.refundedSucceeded
          && corroborated;
        if (!explained) {
          if (holdState === 'revoked' && finalEntitlement !== 'revoked') {
            finalEntitlement = 'revoked';
            finalReasons = [...new Set([...finalReasons, ...holdReasons])];
          } else if (holdState === 'held' && finalEntitlement === 'eligible') {
            finalEntitlement = 'held';
            finalReasons = [...new Set([...finalReasons, ...holdReasons])];
          }
        }
        if (explained) {
          for (const key of holdKeys) {
            const hold = state.holds[key];
            if (hold && !hold.operatorHold) delete state.holds[key];
          }
        }
      }
      order.entitlement = finalEntitlement;
      order.reversalReasons = finalReasons;
      const after = `${order.entitlement}|${order.reversalReasons.join(',')}`;
      if (before !== after) {
        order.revision += 1;
        order.timeline.push({
          at: this.now().toISOString(), kind: 'entitlement', state: finalEntitlement,
          reasons: finalReasons
        });
      }
      order.updatedAt = this.now().toISOString();
      audit(state, this.now, 'reconcile', finalEntitlement, { orderRef: order.studioRef });
      return { order };
    });
    const order = outcome.order;
    if (order.entitlement === 'eligible' && !order.receiptIssuedAt) {
      await this.#issueReceipt(order.sessionId);
    }
    return {
      decision: order.entitlement === 'eligible' ? 'eligible' : order.entitlement,
      studioRef: order.studioRef,
      reason: payment !== true ? payment : null
    };
  }

  #checkBinding(session) {
    const offer = this.offer;
    if (!session || session.object !== 'checkout.session') return 'not_a_checkout_session';
    if (session.livemode !== offer.livemode) return 'mode_mismatch';
    if (session.payment_link !== offer.paymentLinkId) return 'wrong_payment_link';
    if (session.mode !== 'payment') return 'wrong_checkout_mode';
    if (session.amount_total !== offer.amountTotal) return 'amount_mismatch';
    if (session.currency !== offer.currency) return 'currency_mismatch';
    if (session.metadata?.sku !== offer.sku) return 'sku_mismatch';
    const email = session.customer_details?.email ?? session.customer_email;
    if (typeof email !== 'string' || email.length > 254 || !EMAIL_PATTERN.test(email))
      return 'buyer_email_missing';
    return true;
  }

  #checkLineItems(lineItems) {
    const offer = this.offer;
    if (!Array.isArray(lineItems) || lineItems.length !== 1) return 'line_items_not_single';
    const item = lineItems[0];
    if (item.quantity !== 1) return 'quantity_not_one';
    const price = item.price;
    if (!price || price.id !== offer.priceId) return 'wrong_price';
    if (price.product !== offer.productId) return 'wrong_product';
    if (price.unit_amount !== offer.amountTotal || price.currency !== offer.currency)
      return 'price_terms_mismatch';
    if (price.type !== 'one_time' || price.recurring) return 'cadence_mismatch';
    return true;
  }

  #checkPayment(session) {
    const offer = this.offer;
    if (session.status !== 'complete') return 'checkout_incomplete';
    if (session.payment_status !== 'paid') return 'payment_not_paid';
    const pi = session.payment_intent;
    if (!pi || typeof pi !== 'object' || pi.object !== 'payment_intent') return 'payment_intent_missing';
    if (pi.livemode !== offer.livemode) return 'mode_mismatch';
    if (pi.status !== 'succeeded') return 'payment_intent_not_succeeded';
    if (pi.amount_received !== offer.amountTotal || pi.currency !== offer.currency)
      return 'payment_amount_mismatch';
    const charge = pi.latest_charge;
    if (!charge || typeof charge !== 'object' || charge.object !== 'charge') return 'charge_missing';
    if (charge.status !== 'succeeded' || charge.paid !== true || charge.captured !== true)
      return 'charge_not_captured';
    if (charge.amount_captured !== offer.amountTotal || charge.currency !== offer.currency)
      return 'charge_amount_mismatch';
    if (charge.payment_intent !== pi.id) return 'charge_link_mismatch';
    return true;
  }

  async #issueReceipt(sessionId) {
    const prepared = await this.store.transact((state) => {
      const order = state.orders[sessionId];
      if (!order || order.receiptIssuedAt) return null;
      order.receiptIssuedAt = this.now().toISOString();
      order.timeline.push({ at: order.receiptIssuedAt, kind: 'receipt', state: 'issued' });
      const item = {
        id: `ob_${randomBytes(8).toString('hex')}`,
        purpose: 'receipt',
        sessionId,
        orderRef: order.studioRef,
        state: 'pending',
        attempts: 0,
        createdAt: order.receiptIssuedAt
      };
      state.outbox.push(item);
      audit(state, this.now, 'receipt', 'issued', { orderRef: order.studioRef });
      return { order: { ...order }, itemId: item.id };
    });
    if (!prepared) return;
    const receipt = buildReceipt(prepared.order, this.offer);
    let sent = false;
    try {
      await this.sender.send({
        to: prepared.order.buyerEmail,
        subject: `Your Proof Stack receipt — ${prepared.order.studioRef}`,
        text: receipt.text,
        attachments: [],
        metadata: { purpose: 'receipt', orderRef: prepared.order.studioRef }
      });
      sent = true;
    } catch { sent = false; }
    await this.store.transact((state) => {
      const item = state.outbox.find((entry) => entry.id === prepared.itemId);
      if (item) {
        item.attempts += 1;
        // A thrown send is ambiguous: never auto-retry a possibly-sent
        // receipt. The durable receipt stays available on the
        // authenticated page; an operator reconciles before any resend.
        item.state = sent ? 'sent' : 'unknown';
        item.updatedAt = this.now().toISOString();
      }
    });
  }

  /** The authenticated page's receipt + status view (no email shown). */
  async receiptForSession(sessionToken) {
    const auth = await this.#authenticate(sessionToken);
    return {
      studioRef: auth.order.studioRef,
      entitlement: auth.order.entitlement,
      deliveryState: auth.order.delivery.state,
      receipt: buildReceipt(auth.order, this.offer)
    };
  }

  /**
   * Request a mailbox challenge. Always resolves to the same generic
   * outcome: nothing about the response reveals whether an order exists,
   * which address a code went to, or why no code was sent.
   */
  async requestChallenge({ sessionId, studioRef, browserKey }) {
    const targetSessionId = sessionId
      ?? await this.store.read((state) => (studioRef ? state.byStudioRef[studioRef] : undefined));
    if (!targetSessionId || typeof browserKey !== 'string' || browserKey.length < 16) {
      return { ok: true };
    }
    const prepared = await this.store.transact((state) => {
      const order = state.orders[targetSessionId];
      if (!order) return null;
      if (order.entitlement !== 'eligible') {
        audit(state, this.now, 'challenge', 'not_sent', {
          orderRef: order.studioRef, reason: `entitlement_${order.entitlement}`
        });
        return null;
      }
      const nowMs = this.now().getTime();
      const mine = Object.values(state.challenges).filter((c) => c.sessionId === targetSessionId);
      const recent = mine.filter((c) => nowMs - Date.parse(c.createdAt) < 60 * 60 * 1000);
      if (recent.length >= CHALLENGE_MAX_SENDS_PER_HOUR) {
        audit(state, this.now, 'challenge', 'rate_limited', { orderRef: order.studioRef });
        return null;
      }
      const browserHash = sha256Hex(browserKey);
      const lastForBrowser = mine
        .filter((c) => c.browserHash === browserHash)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      if (lastForBrowser && nowMs - Date.parse(lastForBrowser.createdAt) < CHALLENGE_RESEND_MIN_MS)
        return null;
      // Replacement supersedes only this browser's outstanding challenge:
      // a resend from a different browser must not invalidate the code
      // the buyer is holding (resend lockout), and each browser's guesses
      // burn only its own challenge.
      for (const challenge of mine) {
        if (!challenge.consumedAt && challenge.browserHash === browserHash)
          challenge.consumedAt = this.now().toISOString();
      }
      const code = String(randomInt(0, 1000000)).padStart(6, '0');
      const challenge = {
        id: `ch_${randomBytes(10).toString('hex')}`,
        sessionId: targetSessionId,
        codeDigest: hmacHex(this.challengeKey, `${targetSessionId}:${code}`),
        browserHash: sha256Hex(browserKey),
        createdAt: this.now().toISOString(),
        expiresAt: new Date(nowMs + CHALLENGE_TTL_MS).toISOString(),
        attempts: 0,
        consumedAt: null
      };
      state.challenges[challenge.id] = challenge;
      audit(state, this.now, 'challenge', 'sent', { orderRef: order.studioRef });
      return { email: order.buyerEmail, code, studioRef: order.studioRef };
    });
    if (prepared) {
      try {
        await this.sender.send({
          to: prepared.email,
          subject: 'Your Proof Stack delivery code',
          text: [
            `Your one-time Proof Stack delivery code is ${prepared.code}.`,
            'It expires in 10 minutes and works once, in the browser that requested it.',
            `Studio reference: ${prepared.studioRef}.`,
            'If you did not request this code, ignore this email — no access is granted without it.'
          ].join('\n\n'),
          attachments: [],
          metadata: { purpose: 'mailbox_challenge', orderRef: prepared.studioRef }
        });
      } catch {
        await this.store.transact((state) => {
          // A bounced or failed code send opens an owned failed-delivery
          // case; the buyer is never stranded without a queue entry.
          const order = state.orders[targetSessionId];
          if (order) {
            enqueueFailure(state, this.now, {
              sessionId: targetSessionId, orderRef: order.studioRef,
              stage: 'mailbox_challenge', reason: 'challenge_send_failed',
              nextAction: 'operator_review'
            });
          }
          audit(state, this.now, 'challenge', 'send_failed', { orderRef: prepared.studioRef });
        });
      }
    }
    return { ok: true };
  }

  /** Verify a mailbox code. Success mints the order-bound buyer session. */
  async verifyChallenge({ sessionId, code, browserKey }) {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code))
      fail('CHALLENGE_INVALID', 'invalid code');
    // Attempt counting and burning must persist even when verification
    // fails, so the transaction records the outcome and the error is
    // thrown only after the state is durable.
    const outcome = await this.store.transact((state) => {
      const order = state.orders[sessionId];
      if (!order) return { error: 'CHALLENGE_INVALID' };
      const candidates = Object.values(state.challenges)
        .filter((c) => c.sessionId === sessionId && !c.consumedAt
          && c.browserHash === sha256Hex(browserKey ?? ''))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const challenge = candidates[0];
      if (!challenge) return { error: 'CHALLENGE_INVALID' };
      if (Date.parse(challenge.expiresAt) <= this.now().getTime()) {
        challenge.consumedAt = this.now().toISOString();
        return { error: 'CHALLENGE_EXPIRED' };
      }
      if (challenge.browserHash !== sha256Hex(browserKey ?? ''))
        return { error: 'CHALLENGE_INVALID' };
      challenge.attempts += 1;
      const matches = safeEqualHex(
        challenge.codeDigest, hmacHex(this.challengeKey, `${sessionId}:${code}`));
      if (!matches) {
        if (challenge.attempts >= CHALLENGE_MAX_ATTEMPTS) challenge.consumedAt = this.now().toISOString();
        audit(state, this.now, 'challenge', 'rejected', { orderRef: order.studioRef });
        return { error: 'CHALLENGE_INVALID' };
      }
      // Atomic consume under the store turn: a simultaneous second
      // submission observes consumedAt and fails.
      challenge.consumedAt = this.now().toISOString();
      const token = randomBytes(32).toString('base64url');
      const csrf = randomBytes(24).toString('base64url');
      const tokenHash = sha256Hex(token);
      state.sessions[tokenHash] = {
        sessionId,
        orderRef: order.studioRef,
        csrfDigest: sha256Hex(csrf),
        createdAt: this.now().toISOString(),
        lastSeenAt: this.now().toISOString(),
        expiresAt: new Date(this.now().getTime() + BUYER_SESSION_TTL_MS).toISOString()
      };
      audit(state, this.now, 'challenge', 'verified', { orderRef: order.studioRef });
      return { token, csrf, studioRef: order.studioRef };
    });
    if (outcome.error === 'CHALLENGE_EXPIRED') fail('CHALLENGE_EXPIRED', 'code expired');
    if (outcome.error) fail('CHALLENGE_INVALID', 'invalid code');
    return outcome;
  }

  async #authenticate(sessionToken) {
    if (typeof sessionToken !== 'string' || sessionToken.length < 16)
      fail('UNAUTHENTICATED', 'buyer session required');
    const tokenHash = sha256Hex(sessionToken);
    return this.store.read((state) => {
      const session = state.sessions[tokenHash];
      if (!session || Date.parse(session.expiresAt) <= this.now().getTime())
        fail('UNAUTHENTICATED', 'buyer session required');
      // Idle expiry sits alongside the absolute expiry: a session that
      // has not acted within the idle window is treated as abandoned and
      // the buyer proves the mailbox again.
      const lastSeen = Date.parse(session.lastSeenAt ?? session.createdAt);
      if (this.now().getTime() - lastSeen > BUYER_SESSION_IDLE_MS)
        fail('UNAUTHENTICATED', 'buyer session required');
      const order = state.orders[session.sessionId];
      if (!order) fail('UNAUTHENTICATED', 'buyer session required');
      return { session, order, tokenHash };
    });
  }

  assertCsrf(session, csrfToken) {
    if (typeof csrfToken !== 'string'
        || !safeEqualHex(session.csrfDigest, sha256Hex(csrfToken)))
      fail('CSRF_REJECTED', 'CSRF check failed');
  }

  /** Authenticate a buyer session and its CSRF token in one step. */
  async authenticateForCsrf(sessionToken, csrfToken) {
    const auth = await this.#authenticate(sessionToken);
    this.assertCsrf(auth.session, csrfToken);
    return auth;
  }

  /** Revoke a buyer session (buyer logout or incident response). */
  async revokeSession(sessionToken) {
    if (typeof sessionToken !== 'string' || sessionToken.length < 16) return;
    const tokenHash = sha256Hex(sessionToken);
    await this.store.transact((state) => {
      const session = state.sessions[tokenHash];
      if (session) {
        delete state.sessions[tokenHash];
        audit(state, this.now, 'session', 'revoked', { orderRef: session.orderRef });
      }
    });
  }

  /** Issue a signed, single-use download grant after a fresh provider read. */
  async issueGrant(sessionToken) {
    const auth = await this.#authenticate(sessionToken);
    const status = await this.reconcileOrder(auth.order.sessionId);
    if (status.decision !== 'eligible')
      fail('ENTITLEMENT_NOT_ELIGIBLE', `entitlement is ${status.decision}`);
    if (this.deliveryPaused) fail('DELIVERY_PAUSED', 'delivery is paused');
    const issued = await this.store.transact((state) => {
      const order = state.orders[auth.order.sessionId];
      if (!order || order.entitlement !== 'eligible')
        fail('ENTITLEMENT_NOT_ELIGIBLE', 'entitlement changed');
      const nonce = randomBytes(18).toString('base64url');
      const iat = Math.floor(this.now().getTime() / 1000);
      const payload = {
        iss: 'savage-ai-studios/proof-stack-delivery',
        aud: 'proof-stack-download',
        env: this.offer.livemode ? 'live' : 'test',
        order: order.studioRef,
        session: auth.tokenHash,
        sku: this.offer.sku,
        version: this.offer.archive.version,
        digest: this.offer.archive.sha256,
        revision: order.revision,
        iat,
        exp: iat + GRANT_TTL_SECONDS,
        nonce
      };
      const token = this.#signGrant(payload);
      // The issuance record binds the exact token (key generation and
      // fingerprint) so redemption can match the authenticated grant to
      // what this service actually issued, not merely to a valid MAC.
      const record = {
        nonce,
        sessionId: order.sessionId,
        sessionHash: auth.tokenHash,
        kid: this.grantKeys.current,
        fingerprint: sha256Hex(token),
        revision: order.revision,
        issuedAt: new Date(iat * 1000).toISOString(),
        expiresAt: new Date((iat + GRANT_TTL_SECONDS) * 1000).toISOString(),
        consumedAt: null
      };
      state.grants[nonce] = record;
      const session = state.sessions[auth.tokenHash];
      if (session) session.lastSeenAt = this.now().toISOString();
      audit(state, this.now, 'grant', 'issued', {
        orderRef: order.studioRef, archiveDigest: this.offer.archive.sha256
      });
      return { token, expiresAt: payload.exp * 1000 };
    });
    return { grant: issued.token, expiresAt: issued.expiresAt };
  }

  #signGrant(payload) {
    const kid = this.grantKeys.current;
    const header = { alg: 'HS256', typ: 'PSGRANT', kid };
    const head = base64url(JSON.stringify(header));
    const body = base64url(JSON.stringify(payload));
    const signature = createHmac('sha256', this.grantKeys.keys[kid])
      .update(`${head}.${body}`).digest('base64url');
    return `${head}.${body}.${signature}`;
  }

  #verifyGrant(token) {
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 3) fail('GRANT_INVALID', 'malformed grant');
    let header;
    let payload;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch { fail('GRANT_INVALID', 'malformed grant'); }
    if (header.alg !== 'HS256' || header.typ !== 'PSGRANT')
      fail('GRANT_INVALID', 'unexpected grant algorithm');
    const key = this.grantKeys.keys[header.kid];
    if (typeof key !== 'string') fail('GRANT_INVALID', 'unknown grant key');
    const expected = createHmac('sha256', key).update(`${parts[0]}.${parts[1]}`).digest();
    const presented = Buffer.from(parts[2], 'base64url');
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected))
      fail('GRANT_INVALID', 'bad grant signature');
    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    // Download-only verification profile: every required claim must be
    // present and correctly typed before any claim is trusted. A token
    // from a different purpose, environment or release never reaches
    // admission, however good its signature is.
    if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)
        || !Number.isSafeInteger(payload.revision)
        || typeof payload.nonce !== 'string' || payload.nonce.length === 0
        || typeof payload.order !== 'string' || payload.order.length === 0
        || typeof payload.session !== 'string' || payload.session.length === 0)
      fail('GRANT_INVALID', 'grant claims are missing or mistyped');
    if (payload.iat > nowSeconds) fail('GRANT_INVALID', 'grant issued in the future');
    if (payload.exp - payload.iat <= 0 || payload.exp - payload.iat > GRANT_TTL_SECONDS)
      fail('GRANT_INVALID', 'grant lifetime exceeds the issued maximum');
    if (nowSeconds >= payload.exp) fail('GRANT_EXPIRED', 'grant expired');
    if (payload.iss !== 'savage-ai-studios/proof-stack-delivery'
        || payload.aud !== 'proof-stack-download'
        || payload.env !== (this.offer.livemode ? 'live' : 'test')
        || payload.sku !== this.offer.sku
        || payload.version !== this.offer.archive.version
        || payload.digest !== this.offer.archive.sha256)
      fail('GRANT_INVALID', 'grant claims mismatch');
    return { payload, kid: header.kid };
  }

  /**
   * Redeem a grant for archive bytes. The nonce is consumed atomically
   * under the store turn after a fresh provider read and a revision
   * recheck; the archive is staged and hashed before any byte is
   * released, so a missing or mismatched object yields zero bytes.
   */
  async redeemGrant({ grantToken, sessionToken }) {
    const { payload, kid } = this.#verifyGrant(grantToken);
    const auth = await this.#authenticate(sessionToken);
    if (payload.session !== auth.tokenHash || payload.order !== auth.order.studioRef)
      fail('GRANT_INVALID', 'grant is bound to a different buyer session');
    const status = await this.reconcileOrder(auth.order.sessionId);
    if (status.decision !== 'eligible')
      fail('ENTITLEMENT_NOT_ELIGIBLE', `entitlement is ${status.decision}`);
    if (this.deliveryPaused) fail('DELIVERY_PAUSED', 'delivery is paused');
    await this.store.transact((state) => {
      const order = state.orders[auth.order.sessionId];
      const grant = state.grants[payload.nonce];
      if (!order || !grant || grant.consumedAt) fail('GRANT_INVALID', 'grant already used');
      // Decision time is here — after the fresh provider read, under the
      // store turn. A grant that expired while the read was in flight
      // does not admit, and the presented token must be the exact token
      // the issuance record holds (key generation and fingerprint), not
      // merely a well-signed relative of it.
      if (Date.parse(grant.expiresAt) <= this.now().getTime())
        fail('GRANT_EXPIRED', 'grant expired before admission');
      if (grant.kid !== kid || grant.fingerprint !== sha256Hex(grantToken))
        fail('GRANT_INVALID', 'grant does not match its issuance record');
      if (grant.sessionId !== order.sessionId || grant.sessionHash !== auth.tokenHash)
        fail('GRANT_INVALID', 'grant binding mismatch');
      if (grant.revision !== order.revision || payload.revision !== order.revision)
        fail('GRANT_INVALID', 'entitlement changed since grant issuance');
      if (order.entitlement !== 'eligible')
        fail('ENTITLEMENT_NOT_ELIGIBLE', 'entitlement changed');
      grant.consumedAt = this.now().toISOString();
      const session = state.sessions[auth.tokenHash];
      if (session) session.lastSeenAt = this.now().toISOString();
      order.delivery.state = 'streaming';
      order.delivery.attempts.push({ at: grant.consumedAt, kind: 'admitted', nonce: payload.nonce });
      audit(state, this.now, 'download', 'admitted', {
        orderRef: order.studioRef, archiveDigest: this.offer.archive.sha256
      });
    });
    let bytes;
    try {
      bytes = await readFile(this.archivePath);
    } catch {
      await this.#deliveryFailed(auth.order.sessionId, 'archive_missing');
      fail('DELIVERY_FAILED', 'archive unavailable');
    }
    if (bytes.length !== this.offer.archive.bytes || sha256Hex(bytes) !== this.offer.archive.sha256) {
      await this.#deliveryFailed(auth.order.sessionId, 'archive_digest_mismatch');
      fail('DELIVERY_FAILED', 'archive failed its integrity check');
    }
    await this.store.transact((state) => {
      const order = state.orders[auth.order.sessionId];
      if (order) {
        order.delivery.state = 'completed';
        order.delivery.attempts.push({
          at: this.now().toISOString(), kind: 'served', bytes: bytes.length
        });
        audit(state, this.now, 'download', 'served', {
          orderRef: order.studioRef, archiveDigest: this.offer.archive.sha256
        });
      }
    });
    return {
      bytes,
      filename: this.offer.archive.filename,
      digest: this.offer.archive.sha256
    };
  }

  async #deliveryFailed(sessionId, reason) {
    await this.store.transact((state) => {
      const order = state.orders[sessionId];
      if (order) {
        order.delivery.state = 'failed';
        order.delivery.attempts.push({ at: this.now().toISOString(), kind: 'failed', reason });
        enqueueFailure(state, this.now, {
          sessionId, orderRef: order.studioRef, stage: 'download', reason,
          nextAction: 'operator_review'
        });
      }
      audit(state, this.now, 'download', 'failed', {
        orderRef: order?.studioRef ?? null, reason
      });
    });
  }

  /**
   * Apply a signature-verified provider event to entitlement state.
   * Events are deduplicated by ID and persisted by the caller's
   * transaction before any acknowledgment. Refund and dispute events set
   * restrictive holds keyed to charge and payment intent even when the
   * checkout order has not arrived yet.
   */
  async applyProviderEvent(event) {
    if (!event || typeof event.id !== 'string' || typeof event.type !== 'string')
      fail('EVENT_INVALID', 'malformed provider event');
    // A signature-verified event from the wrong mode or a foreign
    // account must never move entitlement state. Direct-account events
    // may legitimately omit the account field; when either field is
    // present it must match the trusted offer record exactly.
    if (event.livemode !== undefined && event.livemode !== this.offer.livemode)
      fail('EVENT_INVALID', 'provider event mode mismatch');
    if (event.account !== undefined && event.account !== null
        && event.account !== this.offer.accountId)
      fail('EVENT_INVALID', 'provider event account mismatch');
    const outcome = await this.store.transact((state) => {
      if (state.events[event.id]) return { duplicate: true };
      state.events[event.id] = { type: event.type, at: this.now().toISOString() };
      const object = event.data?.object ?? {};
      const result = { duplicate: false, applied: false };
      if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created'
          || event.type === 'charge.dispute.updated' || event.type === 'charge.dispute.closed') {
        result.applied = this.#applyReversalEvent(state, event, object);
      } else if (event.type === 'checkout.session.completed'
          || event.type === 'checkout.session.async_payment_succeeded') {
        if (typeof object.id === 'string') result.reconcileSessionId = object.id;
        result.applied = true;
      } else if (event.type === 'charge.refund.updated' || event.type === 'refund.updated') {
        const sessionId = this.#findOrderSession(state, object);
        if (sessionId) result.reconcileSessionId = sessionId;
        result.applied = true;
      }
      audit(state, this.now, 'provider_event', result.applied ? 'applied' : 'recorded', {
        reason: event.type
      });
      return result;
    });
    if (outcome.reconcileSessionId) {
      try { await this.reconcileOrder(outcome.reconcileSessionId); }
      catch { /* the next buyer action reconciles again; holds stand */ }
    }
    return outcome;
  }

  #findOrderSession(state, object) {
    const paymentIntentId = object.payment_intent ?? object.id;
    for (const order of Object.values(state.orders)) {
      if (order.chargeId && object.id === order.chargeId) return order.sessionId;
      if (order.paymentIntentId && paymentIntentId === order.paymentIntentId) return order.sessionId;
    }
    return null;
  }

  #applyReversalEvent(state, event, object) {
    const chargeId = object.object === 'charge' ? object.id
      : typeof object.charge === 'string' ? object.charge : null;
    const paymentIntentId = object.payment_intent ?? null;
    const sessionId = this.#findOrderSession(state, object);
    const order = sessionId ? state.orders[sessionId] : null;
    let stateWanted = 'held';
    let reason = event.type;
    if (event.type === 'charge.refunded') {
      const refunded = object.amount_refunded ?? null;
      if (order && refunded !== null && refunded >= order.amountTotal) {
        stateWanted = 'revoked'; reason = 'refund_full';
      } else if (refunded !== null && refunded > 0) {
        reason = 'refund_partial';
      } else {
        reason = 'refund_pending';
      }
    }
    if (event.type === 'charge.dispute.closed') {
      if (object.status === 'lost') { stateWanted = 'revoked'; reason = 'dispute_lost'; }
      else if (object.status === 'won' || object.status === 'warning_closed') {
        stateWanted = 'clear'; reason = 'dispute_closed_favorable';
      }
    }
    if (event.type.startsWith('charge.dispute.') && event.type !== 'charge.dispute.closed')
      reason = 'dispute_open';
    for (const key of [`charge:${chargeId}`, `pi:${paymentIntentId}`]) {
      if (key.endsWith(':null')) continue;
      if (stateWanted === 'clear') delete state.holds[key];
      else state.holds[key] = {
        kind: event.type.startsWith('charge.dispute') ? 'dispute' : 'refund',
        state: stateWanted, reason, eventId: event.id,
        recordedAt: this.now().toISOString(), operatorHold: false
      };
    }
    if (order) {
      const before = order.entitlement;
      if (stateWanted === 'revoked') order.entitlement = 'revoked';
      else if (stateWanted === 'held' && order.entitlement === 'eligible') order.entitlement = 'held';
      else if (stateWanted === 'clear' && order.entitlement !== 'revoked') {
        // A favorable close clears this hold; full re-evaluation happens
        // on the next fresh provider read.
        order.entitlement = 'held';
      }
      if (!order.reversalReasons.includes(reason)) order.reversalReasons.push(reason);
      if (order.entitlement !== before) {
        order.revision += 1;
        order.timeline.push({
          at: this.now().toISOString(), kind: 'reversal_event',
          state: order.entitlement, reasons: [reason]
        });
      } else {
        // Even without a state flip, a new reversal fact invalidates
        // outstanding grants: they were issued against older facts.
        order.revision += 1;
      }
      order.updatedAt = this.now().toISOString();
    }
    return true;
  }

  /**
   * A different authorized operator reconstructs a stuck order, retries
   * the original logical job and appends a recovery entry — without ever
   * minting an entitlement by hand. Payment and artifact state are
   * re-verified from the provider and the pinned digest.
   */
  async operatorRetry({ studioRef, operatorId }) {
    const sessionId = await this.store.read((state) => state.byStudioRef[studioRef]);
    if (!sessionId) fail('ORDER_NOT_FOUND', 'unknown studio reference');
    const status = await this.reconcileOrder(sessionId);
    return this.store.transact((state) => {
      const order = state.orders[sessionId];
      for (const item of state.queue) {
        if (item.sessionId === sessionId && item.state === 'open') {
          item.state = 'requeued';
          item.owner = operatorId;
          item.lastAt = this.now().toISOString();
        }
      }
      order.delivery.state = order.entitlement === 'eligible' ? 'ready' : order.delivery.state;
      order.timeline.push({
        at: this.now().toISOString(), kind: 'operator_retry',
        state: status.decision, operator: operatorId
      });
      audit(state, this.now, 'operator', 'retry', { orderRef: studioRef, reason: operatorId });
      return {
        studioRef, entitlement: status.decision,
        deliveryState: order.delivery.state
      };
    });
  }
}

export function buildReceipt(order, offer) {
  const amount = `$${(order.amountTotal / 100).toFixed(2)} ${order.currency.toUpperCase()}`;
  const lines = [
    `Studio receipt — ${offer.merchant}`,
    `Studio reference: ${order.studioRef}`,
    `Item: ${offer.productName} (${offer.sku})`,
    `Amount paid: ${amount}`,
    'Delivery method: verified download from the Savage AI Studios delivery service,',
    'available through the delivery page after you prove control of the checkout mailbox.',
    `Archive: ${offer.archive.filename} — version ${offer.archive.version}, ${offer.archive.fileCount} files.`,
    `SHA-256: ${offer.archive.sha256}`,
    VERIFIED_UNSIGNED_WORDING,
    'Support and refunds: quote your studio reference and use the support route',
    'published on this site (see the Contact page). Keep this receipt: it is the',
    'reference that joins your payment, delivery and any refund.'
  ];
  return Object.freeze({
    studioRef: order.studioRef,
    merchant: offer.merchant,
    sku: offer.sku,
    productName: offer.productName,
    amountTotal: order.amountTotal,
    currency: order.currency,
    archiveVersion: offer.archive.version,
    archiveDigest: offer.archive.sha256,
    deliveryMethod: 'verified_download',
    issuedAt: order.receiptIssuedAt,
    text: lines.join('\n')
  });
}
