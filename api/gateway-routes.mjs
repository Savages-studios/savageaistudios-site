/**
 * Actor Gateway buyer routes: the redemption entry point.
 *
 *   POST /api/gateway/draw     { actorId, drawId }  -> one actor call's
 *   GET  /api/gateway/balance                       -> current balance
 *
 * Both are authenticated with the buyer's gateway access token as a
 * bearer credential (issued in the grant email; only its SHA-256 hash
 * is ever stored). A draw is idempotent on the caller-supplied drawId,
 * so a client retrying a timed-out draw can never be charged twice
 * for one call. Responses never echo the token.
 */
import { drawCost } from './gateway-credits.mjs';

async function readJson(req, max = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('request too large'), { code: 'BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('request body is not JSON'), { code: 'BODY_NOT_JSON' });
  }
}

function respond(res, status, result) {
  const body = JSON.stringify(result);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim();
}

/** HTTP handler; caller connects it beside the webhook route. */
export function createGatewayCreditRoutes({ ledger } = {}) {
  if (!ledger || typeof ledger.draw !== 'function' || typeof ledger.accountForToken !== 'function')
    throw new Error('gateway credit ledger required');
  return async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/api/gateway/balance') {
      if (req.method !== 'GET') { respond(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return true; }
      const account = await ledger.accountForToken(bearerToken(req));
      if (!account) { respond(res, 401, { error: 'UNAUTHORIZED' }); return true; }
      respond(res, 200, {
        status: 'ok', balance: account.balance,
        deficit: account.deficit, flagged: account.flagged
      });
      return true;
    }
    if (pathname === '/api/gateway/draw') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return true; }
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        respond(res, error.code === 'BODY_TOO_LARGE' ? 413 : 400, { error: error.code ?? 'BODY_READ_FAILED' });
        return true;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)
          || typeof body.actorId !== 'string' || typeof body.drawId !== 'string') {
        respond(res, 400, { error: 'DRAW_REQUEST_INVALID' });
        return true;
      }
      let outcome;
      try {
        outcome = await ledger.draw({
          token: bearerToken(req), actorId: body.actorId, drawId: body.drawId
        });
      } catch (error) {
        if (error instanceof TypeError) {
          respond(res, 400, { error: 'DRAW_REQUEST_INVALID' });
          return true;
        }
        throw error;
      }
      if (outcome.status === 'unauthorized') {
        respond(res, 401, { error: 'UNAUTHORIZED' });
      } else if (outcome.status === 'drawn') {
        respond(res, 200, {
          status: 'drawn', duplicate: outcome.duplicate, actorId: outcome.actorId,
          creditsDrawn: outcome.credits, balance: outcome.balance
        });
      } else if (outcome.reason === 'unknown_actor') {
        respond(res, 400, {
          status: 'refused', reason: 'unknown_actor', balance: outcome.balance,
          duplicate: outcome.duplicate
        });
      } else if (outcome.reason === 'account_flagged') {
        respond(res, 403, {
          status: 'refused', reason: 'account_flagged', balance: outcome.balance,
          duplicate: outcome.duplicate
        });
      } else {
        respond(res, 402, {
          status: 'refused', reason: 'insufficient_balance', balance: outcome.balance,
          duplicate: outcome.duplicate, creditsRequired: drawCost(body.actorId)
        });
      }
      return true;
    }
    return false;
  };
}
