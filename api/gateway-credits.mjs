/**
 * Actor Gateway credit mechanism (built 2026-12-05).
 *
 * Until this module existed, the three Actor Gateway credit tiers were
 * payment links with no mechanism behind them: no SKU metadata on the
 * links, no grant, no balance, no draw. The redemption test of record
 * (Lane B F-1) proved the chain broke at the first step after payment.
 * This module is the missing mechanism, built on the estate's proven
 * fulfillment patterns: the grant keys off the verified payment exactly
 * the way the six file-delivery SKUs do (trusted offer record + payment
 * link `sku` metadata + price identity, all checked by
 * api/stripe-verifier.mjs before any purchase reaches this code), and
 * the ledger is the same hash-chained append-only log discipline as
 * api/fulfillment.mjs's DeliveryLog, which it reuses directly.
 *
 * DENOMINATION — founder decision recorded by Knights, 2026-12-05:
 *   1 credit = 1 standard actor call.
 *   Credits are sold at 10 per US dollar at every tier, with no bonus
 *   tiers: the $10 pack grants 100 credits, the $25 pack 250, the $100
 *   pack 1,000. A standard actor call therefore costs the buyer $0.10
 *   at every tier, and the arithmetic on the sales page can be checked
 *   by the buyer in one line.
 *
 * THE GATEWAY CREDIT-DRAW TABLE (below) names every actor in the
 * gateway catalog — the 50 tier-1 and 19 tier-2 actors registered in
 * savage-marketplace — at 1 credit per call, because a call to any of
 * them is a standard actor call under the denomination rule. The table
 * is explicit per actor on purpose: a future per-actor weight is a
 * one-line change to a named row, reviewed as a pricing change, never
 * a silent code default. A draw naming an actor that is not in the
 * table is refused (unknown_actor); there is no default rate.
 *
 * The actors' own Apify pay-per-event charging is the platform-side
 * cost of running them; gateway credits are the buyer-side unit this
 * ledger accounts for. Buying a pack credits this ledger; drawing
 * spends from it. Nothing here talks to Apify.
 */
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { DeliveryLog, recipientHash } from './fulfillment.mjs';

const ACCOUNT_ID = 'acct_1UDhFvCA21F1OObS';
const SESSION_PATTERN = /^cs_(live|test)_[A-Za-z0-9_]+$/;
const PAYMENT_INTENT_PATTERN = /^pi_[A-Za-z0-9_]+$/;
const EVENT_ID_PATTERN = /^evt_[A-Za-z0-9_]+$/;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const DRAW_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;
const ACTOR_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/;

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

const tier = (sku, productName, credits, amountTotal, live, test) => Object.freeze({
  sku, productName, credits, amountTotal, currency: 'usd',
  live: Object.freeze(live), test: Object.freeze(test)
});

/**
 * The three credit tiers, bound to their Stripe objects on the
 * canonical account. Live bindings were read from Stripe on
 * 2026-12-05; test bindings are the account's test-mode mirrors. Both
 * modes' payment links carry `metadata.sku` naming the tier (registered
 * 2026-12-05), which is what lets the shared verifier bind a paid
 * checkout session to the tier by price/product identity — the same
 * registration the six file-delivery SKUs already had.
 */
export const GATEWAY_CREDIT_TIERS = Object.freeze([
  tier('GATEWAY-CREDITS-10', 'Actor Gateway Credits - $10 Pack', 100, 1000,
    { paymentLinkId: 'plink_1UfHp6CA21F1OObSBbksf0vD',
      priceId: 'price_1UfHp4CA21F1OObS6rpMZjlD', productId: 'prod_Vgf9GNChYcFMZr' },
    { paymentLinkId: 'plink_1UfHC6CA21F1OObSvTb8xg15',
      priceId: 'price_1UfHC5CA21F1OObSDs8Buph6', productId: 'prod_VgeVOSXYsjEdQz' }),
  tier('GATEWAY-CREDITS-25', 'Actor Gateway Credits - $25 Pack', 250, 2500,
    { paymentLinkId: 'plink_1UfHpCCA21F1OObSBobfHluL',
      priceId: 'price_1UfHpACA21F1OObSlggjwsSA', productId: 'prod_Vgf9etlGy9brBQ' },
    { paymentLinkId: 'plink_1UfHCECA21F1OObSGyajrukj',
      priceId: 'price_1UfHCCCA21F1OObSdIFNWKqs', productId: 'prod_VgeVxFxUJKJspv' }),
  tier('GATEWAY-CREDITS-100', 'Actor Gateway Credits - $100 Pack', 1000, 10000,
    { paymentLinkId: 'plink_1UfHpICA21F1OObS32KHJycJ',
      priceId: 'price_1UfHpGCA21F1OObSFHft4aHq', productId: 'prod_Vgf9YOyzAfZwlV' },
    { paymentLinkId: 'plink_1UfHCLCA21F1OObSH63Y14yS',
      priceId: 'price_1UfHCJCA21F1OObSqH47Ej1p', productId: 'prod_VgeVm71h4ObwcJ' })
]);

export const GATEWAY_SKUS = Object.freeze(new Set(GATEWAY_CREDIT_TIERS.map((t) => t.sku)));

export function gatewayTierForSku(sku) {
  return GATEWAY_CREDIT_TIERS.find((t) => t.sku === sku) ?? null;
}

/**
 * Trusted offer records for the shared Stripe verifier, one mode at a
 * time (the webhook route requires one account and one mode per
 * signing secret). Add these to the deployment's offer catalog
 * (SAVAGE_STRIPE_PRODUCTS_JSON) for the mode being served.
 */
export function gatewayOffers(livemode) {
  return GATEWAY_CREDIT_TIERS.map((t) => Object.freeze({
    accountId: ACCOUNT_ID,
    livemode,
    paymentLinkId: livemode ? t.live.paymentLinkId : t.test.paymentLinkId,
    priceId: livemode ? t.live.priceId : t.test.priceId,
    sku: t.sku,
    amountTotal: t.amountTotal,
    currency: t.currency,
    fulfillmentMode: 'automated'
  }));
}

/** The gateway credit-draw table: credits charged per call, per actor. */
export const GATEWAY_DRAW_TABLE = Object.freeze(Object.fromEntries([
  // tier-1 actors (savage-marketplace/tier1)
  'amazon-product-scraper', 'amazon-review-scraper', 'bbb-business-scraper',
  'broken-link-checker', 'company-domain-enricher', 'craigslist-scraper',
  'disposable-email-detector', 'dns-records-api', 'ebay-listing-scraper',
  'email-validator', 'etsy-product-scraper', 'github-trending-scraper',
  'glassdoor-scraper', 'google-maps-scraper', 'google-news-scraper',
  'google-suggest-scraper', 'hacker-news-scraper', 'html-to-markdown',
  'http-header-analyzer', 'indeed-job-scraper', 'ip-geolocation',
  'meta-tag-extractor', 'og-scraper', 'page-speed-analyzer', 'pdf-generator',
  'phone-validator', 'pinterest-pin-scraper', 'price-comparison-aggregator',
  'product-hunt-scraper', 'qr-code-generator', 'reddit-comment-scraper',
  'reddit-post-scraper', 'robots-txt-analyzer', 'rss-to-json', 'screenshot-api',
  'shopify-store-scraper', 'shopify-theme-detector', 'sitemap-extractor',
  'ssl-certificate-checker', 'text-sentiment-analyzer',
  'trustpilot-review-scraper', 'url-unshortener', 'user-agent-parser',
  'walmart-product-scraper', 'website-tech-detector', 'whois-lookup',
  'yellow-pages-extractor', 'yelp-lead-scraper', 'youtube-channel-scraper',
  'youtube-comment-scraper',
  // tier-2 actors (savage-marketplace/tier2)
  'app-store-review-scraper', 'app-store-scraper', 'crypto-price-tracker',
  'domain-availability-checker', 'domain-expiry-monitor', 'fda-recall-lookup',
  'instagram-profile-scraper', 'job-board-aggregator',
  'linkedin-company-scraper', 'mortgage-calculator', 'multi-site-uptime-monitor',
  'multi-source-weather-api', 'news-aggregator-scraper', 'recipe-scraper',
  'startup-funding-tracker', 'stock-data-scraper', 'tiktok-profile-scraper',
  'twitter-profile-scraper', 'zillow-listing-scraper'
].map((actorId) => [actorId, 1])));

export function drawCost(actorId) {
  if (typeof actorId !== 'string' || !ACTOR_PATTERN.test(actorId)) return null;
  return Object.hasOwn(GATEWAY_DRAW_TABLE, actorId) ? GATEWAY_DRAW_TABLE[actorId] : null;
}

function emptyAccount(buyerKey) {
  return {
    buyerKey, balance: 0, deficit: 0, disputeFlag: false, tokenHash: null,
    grants: new Map(), draws: new Map()
  };
}

/**
 * Durable credit ledger. The system of record is the hash-chained
 * append-only log (DeliveryLog, file gateway-credit-log.jsonl in a
 * private directory); balances are a fold over it, recomputed under a
 * serialized turn for every mutation, so a crash can lose nothing that
 * was acknowledged and a tampered log refuses to fold at all. Records
 * store the buyer only as the fulfillment engine's recipient hash, and
 * access tokens only as SHA-256 hashes — the plaintext token exists
 * solely in the grant email to the buyer.
 *
 * Record kinds: grant, draw, draw_refused, revoke, flag, unflag,
 * token_issue. Every balance movement is one of these records; there
 * is no other way for a balance to change.
 */
export class GatewayCreditLedger {
  constructor(directory, { now = () => new Date() } = {}) {
    if (!isAbsolute(directory)) throw new Error('absolute gateway credit ledger directory required');
    this.directory = directory;
    this.log = new DeliveryLog(directory, { fileName: 'gateway-credit-log.jsonl', now });
    this.queue = Promise.resolve();
  }

  #turn(work) {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
  }

  async #state() {
    const records = await this.log.records();
    const accounts = new Map();
    const accountFor = (buyerKey) => {
      if (!accounts.has(buyerKey)) accounts.set(buyerKey, emptyAccount(buyerKey));
      return accounts.get(buyerKey);
    };
    for (const record of records) {
      const account = accountFor(record.buyerKey);
      switch (record.kind) {
        case 'token_issue':
          account.tokenHash = record.tokenHash;
          break;
        case 'grant': {
          account.grants.set(record.sessionId, {
            credits: record.credits, paymentIntentId: record.paymentIntentId,
            reversed: false
          });
          const offset = Math.min(account.deficit, record.credits);
          account.deficit -= offset;
          account.balance += record.credits - offset;
          break;
        }
        case 'draw':
          account.balance -= record.credits;
          account.draws.set(record.drawId, record);
          break;
        case 'draw_refused':
          if (!account.draws.has(record.drawId)) account.draws.set(record.drawId, record);
          break;
        case 'revoke': {
          const grant = account.grants.get(record.sessionId);
          if (grant) grant.reversed = true;
          account.balance -= record.clawedCredits;
          account.deficit += record.deficitCredits;
          break;
        }
        case 'flag':
          account.disputeFlag = true;
          break;
        case 'unflag':
          account.disputeFlag = false;
          break;
        default:
          throw new Error(`unknown gateway credit record kind: ${record.kind}`);
      }
    }
    return accounts;
  }

  #view(account) {
    return {
      balance: account.balance,
      deficit: account.deficit,
      flagged: account.deficit > 0 || account.disputeFlag,
      disputeFlag: account.disputeFlag
    };
  }

  /**
   * Credit a verified purchase. Idempotent on the checkout session —
   * the estate's fulfillment key: one paid session grants exactly
   * once, however many events Stripe delivers for it. Returns whether
   * this call created the buyer's account (and therefore a token).
   */
  async grant({ eventId, sessionId, paymentIntentId, buyerEmail, sku, credits }) {
    if (!EVENT_ID_PATTERN.test(eventId ?? '')) throw new TypeError('verified event ID required');
    if (!SESSION_PATTERN.test(sessionId ?? '')) throw new TypeError('verified checkout session ID required');
    if (paymentIntentId != null && !PAYMENT_INTENT_PATTERN.test(paymentIntentId))
      throw new TypeError('invalid payment intent ID');
    if (!GATEWAY_SKUS.has(sku)) throw new TypeError('gateway SKU required');
    if (!Number.isSafeInteger(credits) || credits <= 0) throw new TypeError('positive credit grant required');
    const buyerKey = recipientHash(buyerEmail);
    return this.#turn(async () => {
      const accounts = await this.#state();
      const existing = accounts.get(buyerKey);
      if (existing?.grants.has(sessionId)) {
        return { duplicate: true, accountCreated: false, token: null, ...this.#view(existing) };
      }
      const accountCreated = !existing;
      let token = null;
      if (accountCreated) {
        token = randomBytes(32).toString('hex');
        await this.log.append({
          kind: 'token_issue', buyerKey, tokenHash: sha256Hex(token), reason: 'account_created'
        });
      }
      const record = await this.log.append({
        kind: 'grant', buyerKey, eventId, sessionId,
        paymentIntentId: paymentIntentId ?? null, sku, credits
      });
      const after = (await this.#state()).get(buyerKey);
      return { duplicate: false, accountCreated, token, record, ...this.#view(after) };
    });
  }

  /** Resolve a bearer token to its account view, or null. */
  async accountForToken(token) {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
    const tokenHash = sha256Hex(token);
    const accounts = await this.#state();
    for (const account of accounts.values()) {
      if (account.tokenHash === tokenHash) return { buyerKey: account.buyerKey, ...this.#view(account) };
    }
    return null;
  }

  /**
   * Draw credits for one actor call. Authenticated by the buyer's
   * gateway token. Idempotent on the caller-supplied drawId: a replay
   * returns the original outcome and never decrements twice. Every
   * attempt — drawn or refused — leaves an auditable record.
   */
  async draw({ token, actorId, drawId }) {
    if (typeof drawId !== 'string' || !DRAW_ID_PATTERN.test(drawId))
      throw new TypeError('draw idempotency key required');
    return this.#turn(async () => {
      const accounts = await this.#state();
      let account = null;
      if (typeof token === 'string' && TOKEN_PATTERN.test(token)) {
        const tokenHash = sha256Hex(token);
        for (const candidate of accounts.values()) {
          if (candidate.tokenHash === tokenHash) { account = candidate; break; }
        }
      }
      if (!account) return { status: 'unauthorized' };
      const prior = account.draws.get(drawId);
      if (prior) {
        return prior.kind === 'draw'
          ? { status: 'drawn', duplicate: true, actorId: prior.actorId,
              credits: prior.credits, balance: prior.balanceAfter }
          : { status: 'refused', duplicate: true, reason: prior.reason, balance: prior.balanceAfter };
      }
      const refuse = async (reason) => {
        const record = await this.log.append({
          kind: 'draw_refused', buyerKey: account.buyerKey, actorId: actorId ?? null,
          drawId, reason, balanceAfter: account.balance
        });
        return { status: 'refused', duplicate: false, reason, balance: account.balance, record };
      };
      const cost = drawCost(actorId);
      if (cost === null) return refuse('unknown_actor');
      if (account.deficit > 0 || account.disputeFlag) return refuse('account_flagged');
      if (account.balance < cost) return refuse('insufficient_balance');
      const record = await this.log.append({
        kind: 'draw', buyerKey: account.buyerKey, actorId, drawId,
        credits: cost, balanceAfter: account.balance - cost
      });
      return { status: 'drawn', duplicate: false, actorId, credits: cost,
               balance: account.balance - cost, record };
    });
  }

  /**
   * Reverse or flag a grant after a verified provider reversal event.
   * kind 'refund' or 'dispute_lost': claw the grant back — the
   * remaining balance is taken first; any already-spent remainder
   * becomes a deficit that flags the account and is offset by future
   * grants before they reach the balance. kind 'dispute_open': flag
   * only, balance untouched. kind 'dispute_won': clear the flag.
   * Idempotent per grant: a grant reverses exactly once.
   */
  async applyReversal({ kind, eventId, paymentIntentId, chargeId = null }) {
    if (!EVENT_ID_PATTERN.test(eventId ?? '')) throw new TypeError('verified event ID required');
    if (!PAYMENT_INTENT_PATTERN.test(paymentIntentId ?? '')) throw new TypeError('payment intent ID required');
    if (!['refund', 'dispute_open', 'dispute_lost', 'dispute_won'].includes(kind))
      throw new TypeError('unknown reversal kind');
    return this.#turn(async () => {
      const accounts = await this.#state();
      let owner = null;
      let grantSessionId = null;
      for (const account of accounts.values()) {
        for (const [sessionId, grant] of account.grants) {
          if (grant.paymentIntentId === paymentIntentId) {
            owner = account; grantSessionId = sessionId;
            break;
          }
        }
        if (owner) break;
      }
      if (!owner) return { matched: false, recorded: false };
      const grant = owner.grants.get(grantSessionId);
      if (kind === 'dispute_open') {
        if (owner.disputeFlag) return { matched: true, duplicate: true, ...this.#view(owner) };
        await this.log.append({
          kind: 'flag', buyerKey: owner.buyerKey, eventId, sessionId: grantSessionId,
          paymentIntentId, chargeId, reason: 'dispute_open'
        });
        return { matched: true, duplicate: false, ...this.#view((await this.#state()).get(owner.buyerKey)) };
      }
      if (kind === 'dispute_won') {
        if (!owner.disputeFlag) return { matched: true, duplicate: true, ...this.#view(owner) };
        await this.log.append({
          kind: 'unflag', buyerKey: owner.buyerKey, eventId, sessionId: grantSessionId,
          paymentIntentId, chargeId, reason: 'dispute_won'
        });
        return { matched: true, duplicate: false, ...this.#view((await this.#state()).get(owner.buyerKey)) };
      }
      // refund / dispute_lost: terminal clawback of the grant.
      if (grant.reversed) return { matched: true, duplicate: true, ...this.#view(owner) };
      const clawedCredits = Math.min(owner.balance, grant.credits);
      const deficitCredits = grant.credits - clawedCredits;
      const record = await this.log.append({
        kind: 'revoke', buyerKey: owner.buyerKey, eventId, sessionId: grantSessionId,
        paymentIntentId, chargeId, reason: kind === 'refund' ? 'charge.refunded' : 'dispute_lost',
        credits: grant.credits, clawedCredits, deficitCredits
      });
      return { matched: true, duplicate: false, record,
               ...this.#view((await this.#state()).get(owner.buyerKey)) };
    });
  }

  /**
   * Rotate a buyer's gateway token (operator recovery for a lost
   * token). The old token stops working the moment the new token_issue
   * record lands; the new token is returned once, for delivery to the
   * buyer through the email sender.
   */
  async reissueToken(buyerEmail) {
    const buyerKey = recipientHash(buyerEmail);
    return this.#turn(async () => {
      const accounts = await this.#state();
      const account = accounts.get(buyerKey);
      if (!account) return null;
      const token = randomBytes(32).toString('hex');
      await this.log.append({
        kind: 'token_issue', buyerKey, tokenHash: sha256Hex(token), reason: 'operator_reissue'
      });
      return { token, ...this.#view(account) };
    });
  }
}

/**
 * The fulfillment engine for gateway SKUs, shaped exactly like
 * AutomatedFulfillment: the webhook route calls fulfill(purchase) for
 * a verified, durably recorded purchase, and maps the result onto its
 * response. The grant is durable before the email is attempted; a
 * sender failure reports 'failed' (the route answers 503) with the
 * grant intact, and the buyer's token is recoverable by operator
 * reissue — the same posture the file engine takes toward a failed
 * delivery.
 */
export class GatewayCreditFulfillment {
  constructor({ ledger, sender } = {}) {
    if (!ledger || typeof ledger.grant !== 'function') throw new Error('gateway credit ledger required');
    if (!sender || typeof sender.send !== 'function') throw new Error('email sender required');
    this.ledger = ledger;
    this.sender = sender;
  }

  async fulfill(purchase) {
    const tier = gatewayTierForSku(purchase?.sku);
    if (!tier) return { status: 'refused', reason: 'unknown_sku', duplicate: false };
    if (purchase.fulfillmentMode !== 'automated')
      return { status: 'refused', reason: 'offer_not_configured_for_automated_fulfillment', duplicate: false };
    const granted = await this.ledger.grant({
      eventId: purchase.eventId,
      sessionId: purchase.sessionId,
      paymentIntentId: purchase.paymentIntentId ?? null,
      buyerEmail: purchase.customerEmail,
      sku: tier.sku,
      credits: tier.credits
    });
    const lines = [
      `Thanks for your order — payment confirmed.`,
      `${tier.credits} Actor Gateway credits were added to your gateway balance.`,
      `Your gateway balance is now ${granted.balance} credits. ` +
        `One credit pays for one standard actor call at the gateway credit-draw table.`
    ];
    if (granted.accountCreated && granted.token) {
      lines.push(
        `Your gateway access token is: ${granted.token}`,
        `Use it as a bearer token to draw credits and check your balance. ` +
          `Keep it private — anyone holding it can spend your credits. ` +
          `If you lose it, reply to this email and we will issue a new one.`
      );
    } else {
      lines.push(`Your existing gateway access token still works for this balance.`);
    }
    if (granted.deficit > 0) {
      lines.push(`Note: ${granted.deficit} credits of this grant first offset a balance ` +
        `owed from an earlier reversed purchase, which is why the balance above ` +
        `rose by less than the full grant.`);
    }
    try {
      const sent = await this.sender.send({
        to: purchase.customerEmail,
        subject: `Your ${tier.productName} — ${tier.credits} credits`,
        text: lines.join('\n\n'),
        attachments: [],
        metadata: { eventId: purchase.eventId, sku: tier.sku }
      });
      return { status: 'delivered', duplicate: granted.duplicate, deliveryId: sent?.id ?? null,
               balance: granted.balance };
    } catch {
      return { status: 'failed', reason: 'sender_failed', duplicate: granted.duplicate,
               balance: granted.balance };
    }
  }

  /** Webhook reversal hook: see createStripeWebhookRoute's reversalHook. */
  async applyReversal(reversal) {
    return this.ledger.applyReversal(reversal);
  }
}

/**
 * Route purchases between the file-delivery engine and the gateway
 * credit engine by SKU, behind the single fulfill() shape the webhook
 * route already speaks. Gateway SKUs never reach the file engine (it
 * would refuse them as unknown), and file SKUs never reach the ledger.
 */
export function createFulfillmentDispatcher({ fileFulfillment, gatewayFulfillment } = {}) {
  if (!gatewayFulfillment || typeof gatewayFulfillment.fulfill !== 'function')
    throw new Error('gateway fulfillment engine required');
  return Object.freeze({
    async fulfill(purchase) {
      if (gatewayTierForSku(purchase?.sku)) return gatewayFulfillment.fulfill(purchase);
      if (fileFulfillment) return fileFulfillment.fulfill(purchase);
      return { status: 'refused', reason: 'unknown_sku', duplicate: false };
    },
    async resume(purchase) {
      // Gateway's first access token is recoverable only by operator reissue.
      if (gatewayTierForSku(purchase.sku) || typeof fileFulfillment?.resume !== 'function') return null;
      return fileFulfillment.resume(purchase);
    },
    async applyReversal(reversal) {
      return gatewayFulfillment.applyReversal(reversal);
    }
  });
}
