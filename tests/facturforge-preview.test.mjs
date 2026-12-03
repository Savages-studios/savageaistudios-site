import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { invoices, scenarios } from '../products/facturforge-pack/preview/pack-index.mjs';

const cents = amount => {
  assert.match(amount, /^[0-9]+\.[0-9]{2}$/);
  return Number(amount.replace('.', ''));
};

test('preview preserves the pinned synthetic pack cardinalities and balances', () => {
  assert.equal(invoices.length, 100);
  assert.equal(new Set(invoices.map(invoice => invoice.id)).size, 100);
  assert.equal(new Set(invoices.map(invoice => invoice.sha256)).size, 100);
  assert.equal(invoices.reduce((sum, invoice) => sum + invoice.lines, 0), 252);
  for (const scenario of Object.keys(scenarios)) {
    assert.equal(invoices.filter(invoice => invoice.scenario === scenario).length, 10);
  }
  for (const invoice of invoices) {
    assert.match(invoice.id, /^SYNTH-FFP100-[0-9]{3}$/);
    assert.match(invoice.sha256, /^[a-f0-9]{64}$/);
    assert.equal(cents(invoice.due), 0);
    assert.equal(cents(invoice.net) + cents(invoice.vat), cents(invoice.gross));
  }
});

test('preview only links to this site and uses no file intake or order controls', () => {
  const page = readFileSync(new URL('../products/facturforge-pack/preview/index.html', import.meta.url), 'utf8');
  assert.match(page, /name="robots" content="noindex"/);
  assert.doesNotMatch(page, /(?:href|src)="(?:https?:)?\/\//i);
  assert.doesNotMatch(page, /type="file"|action=|type="submit"/i);
});
