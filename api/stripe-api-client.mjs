/**
 * Read-only Stripe API client for entitlement reconciliation (R-003).
 *
 * Standard library only. Every call is a GET against api.stripe.com with a
 * read-scoped credential pinned by deployment configuration. Any transport
 * error, non-OK status, malformed body or mode mismatch throws: callers
 * fail closed and no entitlement decision is ever made from a partial read.
 */
const API_BASE = 'https://api.stripe.com/v1';

function assertKey(apiKey, livemode) {
  const pattern = new RegExp(`^(sk|rk)_${livemode ? 'live' : 'test'}_[A-Za-z0-9_]+$`);
  if (typeof apiKey !== 'string' || !pattern.test(apiKey))
    throw new Error('Stripe read credential missing or mode mismatch');
}

async function getJson(fetchImpl, apiKey, path) {
  let response;
  try {
    response = await fetchImpl(`${API_BASE}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    throw new Error(`Stripe read failed: ${path.split('?')[0]}`);
  }
  if (!response?.ok) throw new Error(`Stripe read rejected: ${path.split('?')[0]}`);
  let data;
  try { data = await response.json(); }
  catch { throw new Error('Stripe read returned malformed JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('Stripe read returned a malformed object');
  return data;
}

async function listAll(fetchImpl, apiKey, path, livemode) {
  const items = [];
  let startingAfter;
  for (let page = 0; page < 50; page += 1) {
    const joiner = path.includes('?') ? '&' : '?';
    const suffix = startingAfter ? `&starting_after=${encodeURIComponent(startingAfter)}` : '';
    const data = await getJson(fetchImpl, apiKey, `${path}${joiner}limit=100${suffix}`);
    if (data.object !== 'list' || !Array.isArray(data.data))
      throw new Error('Stripe list read returned a malformed page');
    for (const item of data.data) {
      if (!item || typeof item !== 'object' || (item.livemode !== undefined && item.livemode !== livemode))
        throw new Error('Stripe list read returned a wrong-mode object');
      items.push(item);
    }
    if (data.has_more !== true) return items;
    const last = items[items.length - 1];
    if (!last?.id) throw new Error('Stripe list read cannot paginate');
    startingAfter = last.id;
  }
  throw new Error('Stripe list read exceeded the page bound');
}

export function createStripeReadClient({ apiKey, livemode, fetchImpl = fetch } = {}) {
  assertKey(apiKey, livemode);
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation required');
  const get = (path) => getJson(fetchImpl, apiKey, path);
  const list = (path) => listAll(fetchImpl, apiKey, path, livemode);
  return Object.freeze({
    async getCheckoutSession(sessionId) {
      if (!/^cs_(live|test)_[A-Za-z0-9_]+$/.test(sessionId ?? ''))
        throw new Error('invalid checkout session ID');
      const query = 'expand[]=payment_intent.latest_charge&expand[]=payment_intent&expand[]=customer';
      return get(`/checkout/sessions/${encodeURIComponent(sessionId)}?${query}`);
    },
    async listLineItems(sessionId) {
      return list(`/checkout/sessions/${encodeURIComponent(sessionId)}/line_items`);
    },
    async getPaymentIntent(paymentIntentId) {
      if (!/^pi_[A-Za-z0-9_]+$/.test(paymentIntentId ?? '')) throw new Error('invalid payment intent ID');
      return get(`/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge`);
    },
    async getCharge(chargeId) {
      if (!/^ch_[A-Za-z0-9_]+$/.test(chargeId ?? '')) throw new Error('invalid charge ID');
      return get(`/charges/${encodeURIComponent(chargeId)}`);
    },
    async listRefundsForCharge(chargeId) {
      if (!/^ch_[A-Za-z0-9_]+$/.test(chargeId ?? '')) throw new Error('invalid charge ID');
      return list(`/refunds?charge=${encodeURIComponent(chargeId)}`);
    },
    async listDisputesForCharge(chargeId) {
      if (!/^ch_[A-Za-z0-9_]+$/.test(chargeId ?? '')) throw new Error('invalid charge ID');
      return list(`/disputes?charge=${encodeURIComponent(chargeId)}`);
    }
  });
}
