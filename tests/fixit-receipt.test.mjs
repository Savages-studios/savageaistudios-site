import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const catalog = readFileSync(new URL('../coloring-books/index.html', import.meta.url), 'utf8');

test('public Glitch order returns offer help without confirming payment or granting access', () => {
  for (const book of ['bird', 'bridge', 'honey', 'moon', 'rain']) {
    const receipt = readFileSync(new URL('../coloring-books/thanks-' + book + '.html', import.meta.url), 'utf8');
    assert.doesNotMatch(receipt, /payment confirmed|It(?:&rsquo;|’|')s yours|download your|instant/i, book);
    assert.doesNotMatch(receipt, /(?:href|src)\s*=\s*["'][^"']+\.pdf\b|glitch-bridge-book\.pdf/i, book);
    assert.match(receipt, /<h1>Coloring book delivery<\/h1>/, book);
    assert.match(receipt, /Stripe receipt and keep the order reference for delivery support/i, book);
    assert.doesNotMatch(receipt, /automatically on payment|within one business day/i, book);
    assert.match(receipt, /href="mailto:savagnic@gmail\.com"/, book);
  }
});

test('Fixit keeps its listed price and routes unpublished checkout to inquiries', () => {
  const fixit = catalog.match(/<article[^>]*>\s*<h3>Fixit and the Big Bridge<\/h3>[\s\S]*?<\/article>/)?.[0];
  assert.ok(fixit, 'Fixit offer card');
  assert.match(fixit, /<p id="fixit-delivery">Ask us about PDF availability or help with an existing order\.<\/p>/);
  assert.match(fixit, /\$9 · checkout paused/);
  assert.match(fixit, /<a\b[^>]*href="\.\.\/contact\.html"[^>]*aria-describedby="fixit-delivery"[^>]*>Ask about availability<\/a>/);
  assert.doesNotMatch(catalog, /delivered by email automatically|buy\.stripe\.com/i);
});
