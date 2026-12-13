import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const receipt = readFileSync(new URL('../coloring-books/thanks-bridge.html', import.meta.url), 'utf8');
const catalog = readFileSync(new URL('../coloring-books/index.html', import.meta.url), 'utf8');

test('the public Fixit return offers help without confirming payment or granting access', () => {
  assert.doesNotMatch(receipt, /payment confirmed|It(?:&rsquo;|’|')s yours|download your|instant/i);
  assert.doesNotMatch(receipt, /(?:href|src)\s*=\s*["'][^"']+\.pdf\b|glitch-bridge-book\.pdf/i);
  assert.match(receipt, /<h1>Coloring book delivery<\/h1>/);
  assert.match(receipt, /delivered by email automatically on payment/i);
  assert.doesNotMatch(receipt, /manually by email|within one business day/i);
  assert.match(receipt, /href="mailto:savagnic@gmail\.com"/);
});

test('Fixit shows the automated delivery model before checkout', () => {
  const fixit = catalog.match(/<article[^>]*>\s*<h3>Fixit and the Big Bridge<\/h3>[\s\S]*?<\/article>/)?.[0];
  assert.ok(fixit, 'Fixit offer card');
  assert.match(fixit, /<p id="fixit-delivery">[^<]*delivered by email automatically on payment/i);
  assert.doesNotMatch(fixit, /manually by email|within one business day/i);
  assert.match(fixit, /<a\b[^>]*aria-describedby="fixit-delivery"[^>]*>Buy the PDF<\/a>/);
  assert.match(catalog, /delivered by email automatically/i);
});
