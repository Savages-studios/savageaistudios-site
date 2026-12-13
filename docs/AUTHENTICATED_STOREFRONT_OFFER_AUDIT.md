# Authenticated Stripe storefront offer audit (review-only)

## Commercial purpose

The command inventories the **actual checked-out HTML** and cross-checks each checkout link against authenticated **read-only** Stripe Payment Link and line-item Price objects, under one selected account and mode. The December 13 readiness review replaced the site's checkout links with availability inquiries. An empty checkout inventory fails the routing audit before any Stripe request.

Run `npm run audit:storefront` only when the correct seller account has already been independently authorized for read-only access. Supply `SAVAGE_STRIPE_ACCOUNT_ID`, `SAVAGE_STRIPE_MODE` (live/test), `SAVAGE_STRIPE_READ_KEY` (account-scoped read-only key), `SAVAGE_STRIPE_PRODUCTS_JSON` (trusted exact SKU/link/price/amount/currency/fulfillment map) and optionally `SAVAGE_STOREFRONT_ROOT` (checked-out site path). Do not commit secrets. The command makes authenticated GET requests only: `/v1/account`, paginated `/v1/payment_links`, and `/v1/payment_links/{id}/line_items` for configured links. HTTP redirects, mismatched accounts, malformed pages, pagination truncation and inconsistent offer terms fail closed. Missing links and unconfigured offers appear as unresolved rather than being assigned invented IDs.

The JSON output identifies the URL and source pages, provider SKU match, failure classification, and total authenticated mappings. `readyForOfferRouting` requires each published link to match the configured account and mode, active one-time price, quantity, currency, and SKU metadata copied into signed Checkout Sessions. Optional items, promotion codes, and automatic tax can change the expected amount, so those offers fail this fixed-price check. Exit code 2 means unresolved storefront offers, 1 means audit failure, and 0 means all link mappings checked. The report tracks payment and buyer delivery evidence independently of offer routing.

## Historical seller-account mismatch on 2026-11-03 UTC

The November 3 read used the connected account available at that time and returned zero products, prices, and payment links. The December 13 authenticated read selected the estate's canonical live account and confirmed 36 active links. The current checkout readiness and routing disposition are recorded in [Ground Truth](../GROUND_TRUTH.md#2026-12-13-follow-up--checkout-delivery-readiness).

## Acceptance and limits

The source tests inspect the real checked-out HTML inventory and exercise negative account/credential gates. They do **not** mock a successful provider payment or assert that a Stripe API verification happened. Exact-head Linux/Windows CI must pass before review. Independently run the operator command against the correct already-authorized seller account to verify real mapping, then link genuine preexisting paid Checkout evidence to Marketplace's buyer-controlled credential receipt, real invoice/quota debit, and refund/dispute revocation. The enterprise OEM license engine still requires Tights' explicit recorded architecture/ownership decision.

No merge, deployment, Stripe reconnection, new/test payment, spending, fund movement, customer contact, or Genesis modification is authorized by this PR.
