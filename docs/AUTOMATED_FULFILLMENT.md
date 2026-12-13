# Automated fulfillment — built in-repo, not deployed

## What was built

The site now contains an automated delivery engine for verified Stripe
purchases whose deliverable is a real, hash-declared file:

- `api/fulfillment-manifest.mjs` is the single declared SKU -> deliverable
  mapping. The production manifest wires the five Glitch coloring-book SKUs
  and the all-five bundle. Each entry names the private PDF file, its byte
  count, content type, and SHA-256 from
  `sa6ag9/glitch-books-private/SHA256-MANIFEST.json`.
- `api/fulfillment.mjs` implements:
  - manifest validation (unique SKUs, safe relative paths, valid hashes,
    held SKUs forbidden from the automated manifest);
  - deliverable loading from a private goods directory, with byte-count
    and SHA-256 verification before any email is produced;
  - a pluggable email sender: `CaptureEmailSender` for tests/development
    and `HttpEmailSender` for an HTTPS JSON email API configured by
    environment;
  - a hash-chained append-only delivery log (`delivery-log.jsonl`) whose
    records include the Stripe event ID, checkout session ID, SKU,
    deliverable hashes, a hash of the recipient address, and a hash of the
    recipient domain. The full buyer email is never written to the log.
  - an operator alert sink (`CaptureAlertSink` for tests/development,
    `HttpAlertSink` for an HTTPS JSON alert API configured by
    environment): every `failed` or `refused` outcome fires exactly one
    alert, and the delivery-log record for that outcome carries the
    alert's `{attempted, delivered}` result. Alert payloads use the
    log's privacy shape (no buyer email). A sink failure is recorded and
    never changes the fulfillment outcome.
- The five expansion-pack PDFs are declared in the manifest module
  (`COLORING_PACK_FILES`, plus `COLORING_PACK_BUNDLE_FILES` for the
  all-five-packs bundle) with byte counts and SHA-256 hashes copied from
  the same private manifest as the books. They are not manifest entries
  yet — see "Scope truth".
- `api/stripe-webhook.mjs` still verifies the raw Stripe signature and the
  trusted offer (account, mode, payment link, price, amount, currency,
  SKU, quantity, paid status, and buyer) through the existing verifier
  before fulfillment can run. Every attempt uses the original event ID
  from the Checkout Session's durable ledger record. A retry can resume
  the file adapter when the earlier send was explicitly rejected, even
  if Stripe delivers a different event ID for the same session.
- `server.mjs` constructs the fulfillment engine only when at least one
  configured offer declares `fulfillmentMode: "automated"` and the
  required private goods, ledger, and email environment is present.
  Live automation requires the HTTPS email sender.

## Fail-closed behavior

No delivery is produced when:

- the Stripe signature is invalid, stale, or otherwise rejected by the
  existing verifier;
- the purchased SKU is absent from the automated manifest;
- the SKU is held — FacturForge Pro
  (`COMM-20260908-MARKETPLACE-FACTURFORGE-PRO-PACK-49`) or the CEROS
  Cockpit UI Pack (`SIAV6-EA-CEROS-COCKPIT-UI-PACK-49`);
- the offer was not configured as `automated`;
- a deliverable file is missing, has the wrong byte count, or fails its
  manifest SHA-256;
- the delivery log's hash chain does not verify.

The delivery log records refusals and sender failures. An explicit
email-service rejection returns HTTP 503 to Stripe. Its `failed`
record closes the reservation and permits a retry. `delivered`
and `refused` are terminal. If the result is ambiguous, the log
records `unconfirmed` and keeps the reservation open for operator
reconciliation. A replay cannot resend that email while the original
attempt may have succeeded. The configured alert sink reports these
incidents at the time they are recorded.

## Scope truth

The production manifest wires only SKUs with a verified deliverable file:
the coloring books and their bundle. The engine is generic — another SKU
can be wired only by adding a manifest entry whose deliverable file and
SHA-256 have first been verified. Offers without such an entry remain
manual. In particular, this build does not invent packages for
FacturForge, Monetized MCP, Phase-Space Navigator, or Symplectic WASM SDK,
and it does not wire either held SKU.

The expansion packs are the one deliberate half-step: their deliverable
files are verified and declared (`COLORING_PACK_FILES`), but they have
no manifest entries, because the Stripe dashboard record carries no
distinct commerce SKU for any pack — all six pack payment links share a
single metadata tag (`glitch-expansion-packs-1.0.0`) where every book
link carries its own distinct SKU. An entry keyed by an invented SKU
could never match a verified purchase, so pack wiring waits for the
SKU-assignment step in the checklist below; until then a pack purchase
is refused by the engine as `unknown_sku` and fulfilled by the manual
fallback in the private repo's runbook.

The coloring-book pages currently offer availability inquiries and
support for existing orders. Each purchase offer stays paused until its
production delivery path is evidenced.

## Deployment truth

The public apex uses static hosting. The December 13 readback found the
site-shaped Stripe endpoint disabled and an enabled endpoint at a
separate deployment whose source and delivery configuration were
unavailable for verification. Automated delivery through this code
requires a reachable deployment of `server.mjs` or
`createStripeWebhookRoute`, its operator configuration, and a verified
Stripe registration.

## Operator go-live checklist

1. Provision a private, persistent Node 22+ host for `server.mjs` behind an HTTPS reverse proxy that forwards the unmodified raw request body and the `Stripe-Signature` header to `/api/stripe/webhook`. Do not use GitHub Pages or the static Vercel mirrors for this route.
2. Place the PDFs for every wired SKU from `sa6ag9/glitch-books-private` in a private goods directory under the exact filenames declared in `api/fulfillment-manifest.mjs` (the five book PDFs today; all ten book + pack PDFs once the pack entries land in step 4b); before starting, verify every file against that repo's `SHA256-MANIFEST.json` and run its `tools/verify_fulfillment.py` against the new site tree.
3. Create a private, process-owned, persistent purchase-ledger directory (POSIX mode `0700`) and set `SAVAGE_PURCHASE_LEDGER_DIR`; set `SAVAGE_DELIVERY_LOG_DIR` to a private persistent directory (or omit it to use the `delivery-log` subdirectory of the purchase ledger).
4. Build `SAVAGE_STRIPE_PRODUCTS_JSON` from Stripe dashboard records for the one selling account and mode: exact `accountId`, `paymentLinkId`, `priceId`, `amountTotal`, `currency`, and `sku` for every offer on the endpoint. Set the six coloring SKUs to `fulfillmentMode: "automated"`; never set either held SKU to `automated`; keep every other offer `manual` unless its own verified manifest entry exists.
4b. Expansion packs (when wiring them): assign each pack its own distinct SKU in the Stripe dashboard record first (payment-link metadata, mirroring how the book links carry theirs — today all six pack links share the single tag `glitch-expansion-packs-1.0.0`, which cannot key distinct deliverables). Then add the six manifest entries from `COLORING_PACK_FILES` / `COLORING_PACK_BUNDLE_FILES` under those exact SKUs, place the five pack PDFs per step 2, and set the pack offers to `fulfillmentMode: "automated"` in the catalog. Never key a manifest entry by a SKU that does not exist in the dashboard record.
5. Set `STRIPE_WEBHOOK_SECRET` to the secret of the Stripe endpoint created in step 9 and `STRIPE_API_READ_KEY` to a server-only restricted read key for the same account and mode.
6. Set `SAVAGE_FULFILLMENT_GOODS_DIR` to the private goods directory from step 2.
7. Configure the production email sender: `FULFILLMENT_EMAIL_SENDER=http`, `FULFILLMENT_EMAIL_API_URL` set to the provider's HTTPS JSON endpoint, `FULFILLMENT_EMAIL_API_KEY` set to its server-only credential, and `FULFILLMENT_EMAIL_FROM` set to the studio mailbox. `capture` is for tests and development only and must not be used in production. Configure the operator alert sink the same way: `FULFILLMENT_ALERT_SINK=http`, `FULFILLMENT_ALERT_API_URL` set to the alert endpoint, and `FULFILLMENT_ALERT_API_KEY` set to its server-only credential, so every `failed`/`refused` delivery pages a human instead of waiting in the log.
8. Start the service with `npm run start:webhook` under a supervisor; confirm startup completes without a configuration error and that the proxy reaches the service healthily on the configured `HOST` and `PORT`.
9. In Stripe, register the endpoint URL `https://<your-host>/api/stripe/webhook` for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and `charge.refunded`; put that endpoint's signing secret in step 5's variable and restart the service.
10. Prove test mode first with a test-mode catalog and secrets: buy one coloring book, confirm exactly one email with the hash-correct PDF arrives, replay the same event and confirm no second email, then refund and confirm the purchase claim is revoked. Inspect the purchase ledger and the hash-chained delivery log after each step.
11. Only after the test-mode proof passes, replace the catalog and secrets with the live account's records, restart, and repeat one controlled live verification before promoting the automatic-delivery copy as operationally live.
12. Monitor the delivery log for `refused` and `failed` outcomes and the purchase ledger for purchases without a matching delivery record; treat either as an operator incident, not as a completed sale. With the alert sink configured (step 7) each such outcome also fires an alert when it is recorded; an alert whose log record shows `alert.delivered: false` means the alert path itself is down and is an incident of its own.

## Offline verification

```sh
npm test
python3 /path/to/glitch-books-private/tools/verify_fulfillment.py \
  --goods /path/to/glitch-books-private \
  --storefront ./coloring-books
```

The Node tests use locally signed Stripe-shaped fixtures, a capture
sender, and an injected fetch double. They make no Stripe calls, charge
no card, and send no email.

## Read-only restore check

With writers stopped, capture a checkpoint from the known-good purchase ledger
and its corresponding delivery journal. Keep that checkpoint independently of
the restore target. Verify an isolated, quiescent restored pair against it.

```sh
umask 077
node scripts/verify-automated-delivery-restore.mjs checkpoint \
  /absolute/source/ledger /absolute/source/ledger/delivery-log > /absolute/held/checkpoint.json
node scripts/verify-automated-delivery-restore.mjs verify \
  /absolute/restored/ledger /absolute/restored/ledger/delivery-log /absolute/held/checkpoint.json
```

Use the corresponding separate journal directory if `SAVAGE_DELIVERY_LOG_DIR`
was set. The check verifies the restored bytes of committed purchase `.json`
and `.claim` records and the current `delivery-log.jsonl`, including its hash
chain. An absent journal fails, as does a valid but older journal or ledger.
The read-only CLI reports counts and fingerprints and exits nonzero on a
failed check. The supplied checkpoint determines which point in time is proven.

This check covers the two local state stores. Buyer receipt, provider state,
deployment filesystem permissions, and a restart through the actual runtime
need their own evidence. A checkpoint made from the restored copy alone cannot
establish backup completeness.
