import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditStorefrontOffers, collectStorefrontCheckoutLinks, validateStorefrontAuditConfig } from '../scripts/audit-stripe-storefront.mjs';

test('customer-facing storefront remains inquiry-only while delivery is unverified', async () => {
  const rows = await collectStorefrontCheckoutLinks(process.cwd());
  assert.deepEqual(rows, []);
});

test('paused credit and coloring-book offers lead to inquiries', async () => {
  const siteFile = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
  const catalog = await siteFile('catalog/index.html');
  for (const amount of [10, 25, 100]) {
    const offer = 'Actor Gateway Credits — $' + amount + ' Pack';
    assert.ok(catalog.includes('href="../contact.html" aria-label="Ask about availability — ' + offer + '"'), offer);
    const page = await siteFile('products/gateway-credits-' + amount + '/index.html');
    assert.match(page, /checkout paused<\/span> <a class="buy-btn" href="\.\.\/\.\.\/contact\.html">Ask about availability<\/a>/);
    assert.doesNotMatch(page, /https:\/\/buy\.stripe\.com\//);
  }

  const completeSetInquiry = 'href="../contact.html" aria-label="Ask about availability — Glitch Coloring Books — Complete Set"';
  const bundleInquiry = 'href="../contact.html" aria-label="Ask about availability — Glitch Coloring Books — All Five Bundle"';
  const books = await siteFile('coloring-books/index.html');
  const bundle = await siteFile('products/coloring-books-bundle-29/index.html');
  assert.ok(catalog.includes(completeSetInquiry));
  assert.ok(books.includes(completeSetInquiry));
  assert.ok(catalog.includes(bundleInquiry));
  assert.ok(books.includes(bundleInquiry));
  assert.ok(bundle.includes('href="../../coloring-books/index.html#complete-set"'));
  assert.match(bundle, /checkout paused<\/span> <a class="buy-btn" href="\.\.\/\.\.\/contact\.html">Ask about availability<\/a>/);
  assert.doesNotMatch(bundle, /https:\/\/buy\.stripe\.com\//);
});

test('offer audit requires the SKU that Stripe copies into a signed checkout', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'savage-storefront-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkoutUrl = 'https://buy.stripe.com/checkoutFixture';
  const offer = {
    accountId: 'acct_offline_storefront', livemode: true, paymentLinkId: 'plink_offline_storefront',
    priceId: 'price_offline_storefront', sku: 'OFFLINE-STOREFRONT', amountTotal: 1900,
    currency: 'usd', fulfillmentMode: 'manual'
  };
  const env = {
    SAVAGE_STOREFRONT_ROOT: directory, SAVAGE_STRIPE_PRODUCTS_JSON: JSON.stringify([offer]),
    SAVAGE_STRIPE_ACCOUNT_ID: offer.accountId, SAVAGE_STRIPE_MODE: 'live',
    SAVAGE_STRIPE_READ_KEY: 'rk_live_offline_example'
  };
  await assert.rejects(() => auditStorefrontOffers(env, () => assert.fail('unexpected Stripe call')),
    /no_checkout_links_found/);

  await writeFile(join(directory, 'index.html'), '<a href="' + checkoutUrl + '">Fixture</a>');
  const reportFor = (metadata, allowPromotionCodes = false) => auditStorefrontOffers(env, async (url) => {
    switch (new URL(url).pathname) {
      case '/v1/account':
        return Response.json({ object: 'account', id: offer.accountId });
      case '/v1/payment_links':
        return Response.json({
          object: 'list', has_more: false,
          data: [{ id: offer.paymentLinkId, url: checkoutUrl, active: true, livemode: true, metadata,
            allow_promotion_codes: allowPromotionCodes }]
        });
      case '/v1/payment_links/plink_offline_storefront/line_items':
        return Response.json({
          object: 'list', has_more: false,
          data: [{ quantity: 1, price: { id: offer.priceId, unit_amount: 1900, currency: 'usd',
            active: true, livemode: true, type: 'one_time' } }]
        });
      default:
        assert.fail('unexpected Stripe read: ' + url);
    }
  });
  const missingSku = await reportFor({ build: 'fixture' });
  assert.equal(missingSku.results[0].status, 'provider_checkout_sku_mismatch');
  assert.equal(missingSku.readyForOfferRouting, false);
  const discountable = await reportFor({ sku: offer.sku }, true);
  assert.equal(discountable.results[0].status, 'provider_offer_terms_mismatch');
  assert.equal(discountable.readyForOfferRouting, false);
  const matched = await reportFor({ sku: offer.sku });
  assert.equal(matched.results[0].status, 'authenticated_link_price_and_catalog_match');
  assert.equal(matched.readyForOfferRouting, true);
  assert.equal(matched.customerFulfillmentVerified, false);
});

test('missing provider credentials cannot silently become an authenticated mapping', () => {
  assert.throws(() => validateStorefrontAuditConfig({}), /trusted_catalog_invalid/);
  const catalog = JSON.stringify([{
    accountId: 'acct_local_inventory', livemode: true,
    paymentLinkId: 'plink_local_inventory', priceId: 'price_local_inventory',
    sku: 'FACTURFORGE-LOCAL-TEST', amountTotal: 1900, currency: 'usd',
    fulfillmentMode: 'manual',
  }]);
  const base = {
    SAVAGE_STRIPE_PRODUCTS_JSON: catalog,
    SAVAGE_STRIPE_ACCOUNT_ID: 'acct_local_inventory',
    SAVAGE_STRIPE_MODE: 'live',
  };
  assert.throws(() => validateStorefrontAuditConfig(base), /account_scoped_read_configuration_required/);
  assert.throws(() => validateStorefrontAuditConfig({
    ...base, SAVAGE_STRIPE_READ_KEY: 'rk_test_local_invalid_mode',
  }), /account_scoped_read_configuration_required/);
  assert.throws(() => validateStorefrontAuditConfig({
    ...base, SAVAGE_STRIPE_ACCOUNT_ID: 'acct_other_local',
    SAVAGE_STRIPE_READ_KEY: 'rk_live_local_inert_not_used',
  }), /catalog_account_mode_or_sku_mismatch/);
});

test('actual operator command fails closed before any provider call without configured evidence', () => {
  const run = spawnSync(process.execPath, ['scripts/audit-stripe-storefront.mjs'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 10000,
    env: {
      PATH: process.env.PATH ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Storefront offer audit failed/);
  assert.equal(run.stdout, '');
});
