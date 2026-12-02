import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const pages = [
  'coloring-books/index.html', 'products/coloring-books-bundle-29/index.html',
  ...['honey', 'bird', 'rain', 'bridge', 'moon'].map(book => 'coloring-books/thanks-' + book + '.html')
];
test('Glitch storefront and receipt pages describe the approved manual PDF delivery window', async () => {
  for (const page of pages) {
    const source = await readFile(new URL('../' + page, import.meta.url), 'utf8');
    assert.match(source, /within one business day after payment is confirmed/, page);
    assert.doesNotMatch(source, /automatically on payment|<p class="kicker">Payment confirmed<\/p>/i, page);
  }
});
