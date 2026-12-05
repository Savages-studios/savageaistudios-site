import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createStripeWebhookRoute } from './api/stripe-webhook.mjs';
import {
  AutomatedFulfillment,
  DeliveryLog,
  createEmailSenderFromEnv
} from './api/fulfillment.mjs';
import {
  AUTOMATED_FULFILLMENT_MANIFEST,
  HELD_FULFILLMENT_SKUS
} from './api/fulfillment-manifest.mjs';
import { EntitlementStore } from './api/entitlement-store.mjs';
import { ProofStackDelivery } from './api/proof-stack-delivery.mjs';
import { createProofStackDeliveryRoutes } from './api/proof-stack-routes.mjs';
import { createStripeReadClient } from './api/stripe-api-client.mjs';
import { PROOF_STACK_OFFER } from './api/proof-stack-offer.mjs';

const offers = JSON.parse(process.env.SAVAGE_STRIPE_PRODUCTS_JSON ?? 'null');
let fulfillment;
if (Array.isArray(offers) && offers.some((offer) => offer?.fulfillmentMode === 'automated')) {
  const goodsDirectory = process.env.SAVAGE_FULFILLMENT_GOODS_DIR;
  const ledgerDirectory = process.env.SAVAGE_PURCHASE_LEDGER_DIR;
  if (!goodsDirectory) throw new Error('SAVAGE_FULFILLMENT_GOODS_DIR required for automated fulfillment');
  if (!ledgerDirectory) throw new Error('SAVAGE_PURCHASE_LEDGER_DIR required for automated fulfillment');
  const deliveryLogDirectory = process.env.SAVAGE_DELIVERY_LOG_DIR
    ?? join(ledgerDirectory, 'delivery-log');
  fulfillment = new AutomatedFulfillment({
    manifest: AUTOMATED_FULFILLMENT_MANIFEST,
    goodsDirectory,
    deliveryLog: new DeliveryLog(deliveryLogDirectory),
    sender: createEmailSenderFromEnv(process.env),
    heldSkus: HELD_FULFILLMENT_SKUS
  });
}
const route = createStripeWebhookRoute({
  signingSecret: process.env.STRIPE_WEBHOOK_SECRET,
  stripeApiKey: process.env.STRIPE_API_READ_KEY,
  offers,
  ledgerDirectory: process.env.SAVAGE_PURCHASE_LEDGER_DIR,
  fulfillment
});

// Proof Stack entitlement delivery (R-003). Enabled only when its private
// store directory is configured; the archive path must live OUTSIDE the
// web root — the bytes are served solely by the delivery service after
// server-side entitlement verification, never as a static file.
let deliveryRoute;
if (process.env.PROOF_STACK_DELIVERY_DIR) {
  const archivePath = process.env.PROOF_STACK_ARCHIVE_PATH;
  if (!archivePath) throw new Error('PROOF_STACK_ARCHIVE_PATH required for Proof Stack delivery');
  const grantKeys = JSON.parse(process.env.PROOF_STACK_GRANT_KEYS_JSON ?? 'null');
  const operatorToken = process.env.PROOF_STACK_OPERATOR_TOKEN;
  if (typeof operatorToken !== 'string' || operatorToken.length < 16)
    throw new Error('PROOF_STACK_OPERATOR_TOKEN required for Proof Stack delivery');
  const store = new EntitlementStore(process.env.PROOF_STACK_DELIVERY_DIR);
  const delivery = new ProofStackDelivery({
    offer: PROOF_STACK_OFFER,
    stripeClient: createStripeReadClient({
      apiKey: process.env.STRIPE_API_READ_KEY,
      livemode: PROOF_STACK_OFFER.livemode
    }),
    store,
    sender: createEmailSenderFromEnv(process.env),
    challengeKey: process.env.PROOF_STACK_CHALLENGE_KEY,
    grantKeys,
    archivePath,
    deliveryPaused: process.env.PROOF_STACK_DELIVERY_PAUSED === '1'
  });
  deliveryRoute = createProofStackDeliveryRoutes({
    delivery,
    store,
    eventsSecret: process.env.PROOF_STACK_EVENTS_SECRET ?? process.env.STRIPE_WEBHOOK_SECRET,
    operatorTokenHash: createHash('sha256').update(operatorToken).digest('hex'),
    cookieSecure: process.env.PROOF_STACK_COOKIE_SECURE !== '0'
  });
}
const port = Number(process.env.PORT ?? '8080');
const host = process.env.HOST ?? '127.0.0.1';
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const server = createServer(async (request, response) => {
  try {
    if (await route(request, response)) return;
    if (deliveryRoute && await deliveryRoute(request, response)) return;
    response.writeHead(404).end();
  } catch { response.writeHead(500).end(); }
});
server.listen(port, host, () => console.log(`Stripe webhook listening on ${host}:${port}`));
