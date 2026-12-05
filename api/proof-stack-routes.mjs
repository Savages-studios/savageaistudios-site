/**
 * HTTP routes for the Proof Stack entitlement delivery service (R-003).
 *
 * Route shape follows the estate's webhook route: an async handler that
 * returns true when it owned the request. The handler must be connected
 * to a server-side host, never to static hosting. Every response is
 * no-store; the return endpoint strips the checkout session parameter
 * with a redirect to a clean URL and keeps the lookup in an HttpOnly
 * cookie plus temporary server-side state, so the old URL-supplied order
 * reference has no authorization effect anywhere in this surface.
 */
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { verifySignedEventEnvelope } from './stripe-verifier.mjs';
import { LOOKUP_TTL_MS } from './proof-stack-delivery.mjs';

const RETURN_PATH = '/buy/proof-stack/return';
const DELIVERED_PATH = '/products/proof-stack/delivered/';
const API_PREFIX = '/api/proof-stack/';

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function readRaw(req, max = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('request too large'), { code: 'BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const raw = await readRaw(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); }
  catch { throw Object.assign(new Error('invalid JSON'), { code: 'BAD_JSON' }); }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const pos = part.indexOf('=');
    if (pos <= 0) continue;
    cookies[part.slice(0, pos).trim()] = decodeURIComponent(part.slice(pos + 1).trim());
  }
  return cookies;
}

export function createProofStackDeliveryRoutes({
  delivery, store, eventsSecret, operatorTokenHash,
  cookieSecure = true, now = () => new Date()
} = {}) {
  if (!delivery || typeof delivery.reconcileOrder !== 'function')
    throw new Error('Proof Stack delivery service required');
  if (!store || typeof store.transact !== 'function') throw new Error('entitlement store required');
  if (typeof eventsSecret !== 'string' || eventsSecret.length < 16)
    throw new Error('provider events signing secret required');
  if (typeof operatorTokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(operatorTokenHash))
    throw new Error('operator token hash required');

  const lookups = new Map(); // lookupToken -> { sessionId, expiresAt }

  function respond(res, status, body, extraHeaders = {}) {
    const isBuffer = Buffer.isBuffer(body);
    const payload = isBuffer ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': isBuffer ? 'application/zip' : 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      ...extraHeaders
    });
    res.end(payload);
  }

  function cookie(name, value, maxAgeSeconds) {
    const flags = [
      `${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly',
      'SameSite=Lax', `Max-Age=${maxAgeSeconds}`
    ];
    if (cookieSecure) flags.push('Secure');
    return flags.join('; ');
  }

  function lookupSession(req) {
    const token = parseCookies(req).ps_lookup;
    if (!token) return null;
    const entry = lookups.get(token);
    if (!entry || entry.expiresAt <= now().getTime()) {
      if (entry) lookups.delete(token);
      return null;
    }
    return entry.sessionId;
  }

  function errorStatus(error) {
    switch (error?.code) {
      case 'UNAUTHENTICATED': return 401;
      case 'CSRF_REJECTED': return 403;
      case 'CHALLENGE_INVALID':
      case 'CHALLENGE_EXPIRED':
      case 'GRANT_INVALID':
      case 'GRANT_EXPIRED':
      case 'ENTITLEMENT_NOT_ELIGIBLE': return 403;
      case 'DELIVERY_PAUSED': return 423;
      case 'ORDER_NOT_FOUND': return 404;
      case 'DELIVERY_FAILED': return 502;
      case 'BAD_JSON': return 400;
      case 'BODY_TOO_LARGE': return 413;
      default: return 503;
    }
  }

  async function handleApi(req, res, pathname) {
    const cookies = parseCookies(req);
    const sessionToken = cookies.ps_session;
    if (pathname === `${API_PREFIX}resume` && req.method === 'POST') {
      const sessionId = lookupSession(req);
      if (!sessionId) { respond(res, 200, { status: 'unknown' }); return; }
      try {
        const status = await delivery.reconcileOrder(sessionId);
        respond(res, 200, {
          status: status.decision,
          studioRef: status.studioRef ?? null
        });
      } catch { respond(res, 503, { status: 'unavailable' }); }
      return;
    }
    if (pathname === `${API_PREFIX}recover` && req.method === 'POST') {
      const body = await readJson(req);
      const browserKey = cookies.ps_browser ?? randomBytes(24).toString('base64url');
      await delivery.requestChallenge({
        studioRef: typeof body.studioRef === 'string' ? body.studioRef.trim() : '',
        browserKey
      });
      // The recovery target is remembered only as a studio reference in a
      // fresh lookup cookie; the verify step still needs the session the
      // reference joins to, resolved server-side at verify time.
      const ref = typeof body.studioRef === 'string' ? body.studioRef.trim() : '';
      const sessionId = await store.read((state) => state.byStudioRef[ref]);
      const headers = {};
      if (sessionId) {
        const token = randomBytes(24).toString('base64url');
        lookups.set(token, { sessionId, expiresAt: now().getTime() + LOOKUP_TTL_MS });
        headers['set-cookie'] = [
          cookie('ps_lookup', token, LOOKUP_TTL_MS / 1000),
          cookie('ps_browser', browserKey, 60 * 60)
        ];
      } else {
        headers['set-cookie'] = cookie('ps_browser', browserKey, 60 * 60);
      }
      respond(res, 200, { ok: true }, headers);
      return;
    }
    if (pathname === `${API_PREFIX}challenge` && req.method === 'POST') {
      const sessionId = lookupSession(req);
      const browserKey = cookies.ps_browser ?? randomBytes(24).toString('base64url');
      if (sessionId) {
        await delivery.requestChallenge({ sessionId, browserKey });
      }
      respond(res, 200, { ok: true }, {
        'set-cookie': cookie('ps_browser', browserKey, 60 * 60)
      });
      return;
    }
    if (pathname === `${API_PREFIX}challenge/verify` && req.method === 'POST') {
      const sessionId = lookupSession(req);
      if (!sessionId) { respond(res, 403, { error: 'CHALLENGE_INVALID' }); return; }
      const body = await readJson(req);
      try {
        const result = await delivery.verifyChallenge({
          sessionId, code: body.code, browserKey: cookies.ps_browser
        });
        respond(res, 200, { ok: true, studioRef: result.studioRef, csrfToken: result.csrf }, {
          'set-cookie': cookie('ps_session', result.token, 12 * 60 * 60)
        });
      } catch (error) {
        respond(res, errorStatus(error), { error: error.code ?? 'CHALLENGE_INVALID' });
      }
      return;
    }
    if (pathname === `${API_PREFIX}logout` && req.method === 'POST') {
      // Revocation is server-side: the session record dies here, so a
      // copied cookie value is worthless afterwards. The response is the
      // same whether or not a session existed.
      if (sessionToken) await delivery.revokeSession(sessionToken);
      respond(res, 200, { ok: true }, {
        'set-cookie': cookie('ps_session', '', 0)
      });
      return;
    }
    if (pathname === `${API_PREFIX}order` && req.method === 'GET') {
      try {
        const view = await delivery.receiptForSession(sessionToken);
        respond(res, 200, {
          studioRef: view.studioRef,
          entitlement: view.entitlement,
          deliveryState: view.deliveryState,
          receipt: view.receipt
        });
      } catch (error) {
        respond(res, errorStatus(error), { error: error.code ?? 'UNAUTHENTICATED' });
      }
      return;
    }
    if (pathname === `${API_PREFIX}grant` && req.method === 'POST') {
      try {
        await delivery.authenticateForCsrf(sessionToken, req.headers['x-csrf-token']);
        const issued = await delivery.issueGrant(sessionToken);
        respond(res, 200, { grant: issued.grant, expiresAt: issued.expiresAt });
      } catch (error) {
        respond(res, errorStatus(error), { error: error.code ?? 'GRANT_REJECTED' });
      }
      return;
    }
    if (pathname === `${API_PREFIX}download`) {
      if (req.method !== 'POST') {
        // GET, HEAD and Range requests provide no archive and no private
        // object metadata.
        respond(res, 405, { error: 'METHOD_NOT_ALLOWED' });
        return;
      }
      const body = await readJson(req);
      try {
        await delivery.authenticateForCsrf(sessionToken, req.headers['x-csrf-token']);
        const result = await delivery.redeemGrant({
          grantToken: body.grant, sessionToken
        });
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': result.bytes.length,
          'content-disposition': `attachment; filename="${result.filename}"`,
          'cache-control': 'private, no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-archive-sha256': result.digest
        });
        res.end(result.bytes);
      } catch (error) {
        respond(res, errorStatus(error), { error: error.code ?? 'DOWNLOAD_REJECTED' });
      }
      return;
    }
    if (pathname === `${API_PREFIX}events` && req.method === 'POST') {
      let raw;
      try { raw = await readRaw(req, 512 * 1024); }
      catch (error) { respond(res, errorStatus(error), { error: error.code ?? 'BODY_READ_FAILED' }); return; }
      let event;
      try {
        ({ event } = verifySignedEventEnvelope(
          raw, req.headers['stripe-signature'], eventsSecret,
          Math.floor(now().getTime() / 1000)));
      } catch (error) {
        respond(res, 400, { received: false, error: 'EVENT_REJECTED', reason: error.message });
        return;
      }
      try {
        const outcome = await delivery.applyProviderEvent(event);
        respond(res, 200, { received: true, duplicate: outcome.duplicate });
      } catch {
        // Not acknowledged: the provider retries and the event is
        // applied then; nothing was half-committed.
        respond(res, 503, { received: false, error: 'EVENT_NOT_APPLIED' });
      }
      return;
    }
    if (pathname === `${API_PREFIX}operator/retry` && req.method === 'POST') {
      const presented = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      const presentedHash = sha256Hex(presented);
      const match = presentedHash.length === operatorTokenHash.length
        && timingSafeEqual(Buffer.from(presentedHash), Buffer.from(operatorTokenHash));
      if (!match) { respond(res, 401, { error: 'OPERATOR_UNAUTHORIZED' }); return; }
      const body = await readJson(req);
      try {
        const result = await delivery.operatorRetry({
          studioRef: typeof body.studioRef === 'string' ? body.studioRef.trim() : '',
          operatorId: typeof body.operatorId === 'string' ? body.operatorId : 'operator'
        });
        respond(res, 200, result);
      } catch (error) {
        respond(res, errorStatus(error), { error: error.code ?? 'RETRY_FAILED' });
      }
      return;
    }
    respond(res, 404, { error: 'NOT_FOUND' });
  }

  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    if (pathname === RETURN_PATH) {
      if (req.method !== 'GET') { respond(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return true; }
      const sessionId = url.searchParams.get('session_id');
      const headers = { location: DELIVERED_PATH };
      if (sessionId && /^cs_(live|test)_[A-Za-z0-9_]+$/.test(sessionId)) {
        const token = randomBytes(24).toString('base64url');
        lookups.set(token, { sessionId, expiresAt: now().getTime() + LOOKUP_TTL_MS });
        const browserKey = randomBytes(24).toString('base64url');
        headers['set-cookie'] = [
          cookie('ps_lookup', token, LOOKUP_TTL_MS / 1000),
          cookie('ps_browser', browserKey, 60 * 60)
        ];
      }
      // The parameter never survives the redirect and never authorizes
      // anything: it only seeds the server-side lookup above.
      res.writeHead(303, {
        location: DELIVERED_PATH,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        ...(headers['set-cookie'] ? { 'set-cookie': headers['set-cookie'] } : {})
      });
      res.end();
      return true;
    }
    if (pathname.startsWith(API_PREFIX)) {
      try { await handleApi(req, res, pathname); }
      catch (error) { respond(res, errorStatus(error), { error: error.code ?? 'REQUEST_FAILED' }); }
      return true;
    }
    return false;
  };
}
