import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { collectStorefrontCheckoutLinks, validateStorefrontAuditConfig } from '../scripts/audit-stripe-storefront.mjs';

test('the Glitch inquiry release retains other storefront checkouts and removes Glitch checkouts', async () => {
  const rows = await collectStorefrontCheckoutLinks(process.cwd());
  assert.equal(rows.length, 18);
  assert.ok(rows.every(({ pages }) => pages.length > 0 && pages.every(page =>
    !page.startsWith('coloring-books/') && page !== 'products/coloring-books-bundle-29/index.html')));
  const catalog = await readFile(new URL('../catalog/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(catalog, /every product with a live checkout|each listing carries its catalog price and its live buy link/i);
  const start = catalog.indexOf('<h2>Coloring Books</h2>');
  assert.notEqual(start, -1);
  const section = catalog.slice(start, catalog.indexOf('</section>', start));
  assert.doesNotMatch(section, /buy\.stripe\.com/);
  assert.equal((section.match(/href="\.\.\/contact\.html" aria-label="Ask about availability — /g) || []).length, 7);
  const bundle = await readFile(new URL('../products/coloring-books-bundle-29/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(bundle, /automatically on payment/i);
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
