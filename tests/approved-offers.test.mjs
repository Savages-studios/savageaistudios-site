import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { collectStorefrontCheckoutLinks } from '../scripts/audit-stripe-storefront.mjs';

const read = (page) => readFile(new URL('../' + page, import.meta.url), 'utf8');

test('Repo Reality Audit has one name and $199 across entry points', async () => {
  const aliases = ['catalog/index.html', 'work.html', 'faultline.html', 'products/index.html'];
  for (const alias of aliases) {
    const html = await read(alias);
    assert.match(html, /<h3><a href="[^"]*repo-reality-audit\/">Repo Reality Audit<\/a><\/h3>[\s\S]*?<span class="price">\$199 one-time<\/span>/, alias);
    assert.doesNotMatch(html, /GitHub Forensic Audit/i, alias);
  }
  const product = await read('products/repo-reality-audit/index.html');
  assert.match(product, /<h1>Repo Reality Audit<\/h1>/);
  assert.match(product, /\$199 one-time/);
  assert.match(product, /repository URL or location/);
  assert.match(product, /within one business day after payment and receipt/);
  assert.doesNotMatch(product, /buy\.stripe\.com/, 'a $199 account-bound link is required before activating checkout');
});

test('the five-book offer uses the manual delivery promise', async () => {
  const pages = [
    'coloring-books/index.html', 'products/coloring-books-bundle-29/index.html',
    ...['bird', 'bridge', 'honey', 'moon', 'rain'].map(title => `coloring-books/thanks-${title}.html`),
  ];
  for (const page of pages) {
    const html = await read(page);
    assert.match(html, /manually by email, usually within one business day/, page);
    assert.doesNotMatch(html, /automatically on payment|buy the complete set/i, page);
  }
  const collection = await read(pages[0]);
  assert.match(collection, /All-Five Glitch Bundle/);
  assert.match(collection, /\$45[\s\S]*?saves \$16/);
  const links = await collectStorefrontCheckoutLinks(process.cwd());
  assert.ok(!links.some(({ url }) => url.endsWith('/3cIbJ00Xa4Wkav80yY4Ni1l')));
});

test('catalog and product pages name the actual Pack and Navigator deliverables', async () => {
  const catalog = await read('catalog/index.html');
  assert.match(catalog, /\.\.\/products\/facturforge-pack\/">FacturForge Pack/);
  const pack = await read('products/facturforge-pack/index.html');
  assert.match(pack, /100 invoice documents/);
  assert.match(pack, /\$19 one-time/);
  assert.match(pack, /manually by email, usually within one business day after purchase/);
  assert.doesNotMatch(pack, /buy\.stripe\.com/, 'current link provisions credits; the published offer describes a file pack');
  const navigator = await read('products/phase-space-navigator/index.html');
  assert.match(navigator, /\$79 one-time/);
  for (const widget of ['GraphCanvas', 'DSitSphere', 'EnergyManifold']) {
    assert.ok(navigator.includes(`<li>${widget}</li>`));
  }
  assert.match(navigator, /download link and a simple install guide by email/);
  assert.doesNotMatch(navigator, /buy\.stripe\.com/);
  assert.match(await read('products/domain-vertical-audit/index.html'), /within one business day after payment and receipt of the domain/);
});
