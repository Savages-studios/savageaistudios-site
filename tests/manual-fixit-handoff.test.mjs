import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { COLORING_BOOK_FILES, FIXIT_SKU } from '../api/fulfillment-manifest.mjs';
import { createStripeWebhookRoute } from '../api/stripe-webhook.mjs';
import { runFixitTestHandoff } from '../scripts/manual-fixit-handoff.mjs';

const SECRET = 'whsec_fixit_offline_fixture_only';
const NOW = 1780000000;
const ACCOUNT = 'acct_offline_fixit';
const EMAIL = 'fixture-buyer@example.invalid';
const SESSION = 'cs_test_offline_fixit';
const INTENT = 'pi_offline_fixit';
const OFFER = Object.freeze({
  accountId: ACCOUNT, livemode: false, paymentLinkId: 'plink_offline_fixit', priceId: 'price_offline_fixit',
  sku: FIXIT_SKU, amountTotal: 900, currency: 'usd', fulfillmentMode: 'manual'
});
const hash = input => createHash('sha256').update(input).digest('hex');
const REFERENCE = hash(`test:${SESSION}`);
const CONTENT = Buffer.from('%PDF-1.4\n% local Fixit delivery fixture\n%%EOF\n');
const ARTIFACT = { ...COLORING_BOOK_FILES.bridge, bytes: CONTENT.length, sha256: hash(CONTENT) };
const CHECKOUT = {
  id: 'evt_offline_fixit_checkout', type: 'checkout.session.completed', account: ACCOUNT, livemode: false,
  data: { object: { object: 'checkout.session', id: SESSION, livemode: false, status: 'complete',
    payment_status: 'paid', payment_link: OFFER.paymentLinkId, payment_intent: INTENT,
    customer_details: { email: EMAIL }, metadata: { sku: FIXIT_SKU }, amount_total: 900, currency: 'usd',
    line_items: { data: [{ price: { id: OFFER.priceId }, quantity: 1 }], has_more: false }
  } }
};
const REFUND = {
  id: 'evt_offline_fixit_refund', type: 'charge.refunded', account: ACCOUNT, livemode: false,
  data: { object: { object: 'charge', id: 'ch_offline_fixit_refund', payment_intent: INTENT,
    amount: 900, amount_refunded: 900, currency: 'usd', livemode: false } }
};
const CLI = fileURLToPath(new URL('../scripts/manual-fixit-handoff.mjs', import.meta.url));
const cli = promisify(execFile);
const skip = process.platform === 'win32' ? 'requires verified POSIX private modes and directory sync' : false;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'fixit-test-handoff-'));
  const ledgerDirectory = join(root, 'ledger');
  const goodsDirectory = join(root, 'goods');
  const inbox = join(ledgerDirectory, 'manual-fixit-test-inbox');
  const artifactPath = join(goodsDirectory, ARTIFACT.filename);
  await mkdir(ledgerDirectory, { mode: 0o700 });
  await mkdir(goodsDirectory, { mode: 0o700 });
  await writeFile(artifactPath, CONTENT, { mode: 0o600 });
  const env = { SAVAGE_STRIPE_PRODUCTS_JSON: JSON.stringify([OFFER]),
    SAVAGE_PURCHASE_LEDGER_DIR: ledgerDirectory, SAVAGE_FULFILLMENT_GOODS_DIR: goodsDirectory };
  const handler = createStripeWebhookRoute({ signingSecret: SECRET, offers: [OFFER], ledgerDirectory,
    nowSeconds: () => NOW, stripeFetch: () => assert.fail('fixture attempted upstream Stripe') });
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  async function post(event, secret = SECRET) {
    const body = Buffer.from(JSON.stringify(event));
    const signature = createHmac('sha256', secret).update(`${NOW}.`).update(body).digest('hex');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/stripe/webhook`, {
      method: 'POST', headers: { 'stripe-signature': `t=${NOW},v1=${signature}` }, body
    });
    return { status: response.status, body: await response.json() };
  }
  const inspect = () => runFixitTestHandoff('inspect', undefined, env, ARTIFACT);
  const packageOrder = () => runFixitTestHandoff('package', REFERENCE, env, ARTIFACT);
  return { ledgerDirectory, artifactPath, inbox, env, post, inspect, packageOrder };
}

test('a verified paid Fixit test checkout is inspected, packaged privately and replayed once', { skip }, async t => {
  const f = await fixture(t);
  const unsigned = await f.post(CHECKOUT, 'whsec_fixture_wrong_signature');
  assert.equal(unsigned.status, 400);
  const unpaid = structuredClone(CHECKOUT);
  unpaid.data.object.payment_status = 'unpaid';
  assert.equal((await f.post(unpaid)).status, 400);
  assert.deepEqual((await f.inspect()).orders, []);
  assert.deepEqual(await readdir(f.ledgerDirectory), []);
  const paid = await f.post(CHECKOUT);
  assert.deepEqual(paid.body, { received: true, recorded: true, duplicate: false, fulfillmentStatus: 'pending' });
  const { stdout, stderr } = await cli(process.execPath, [CLI, 'inspect'], { env: f.env });
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout).orders, [{ reference: REFERENCE, status: 'pending' }]);
  const result = await f.packageOrder();
  assert.equal(result.status, 'packaged_local_test');
  assert.equal(result.duplicate, false);
  assert.equal(result.buyerReceiptVerified, false);
  assert.deepEqual(result.artifact, { filename: ARTIFACT.filename, bytes: CONTENT.length, sha256: hash(CONTENT) });
  const slot = join(f.inbox, REFERENCE);
  assert.equal((await stat(slot)).mode & 0o777, 0o700);
  assert.equal((await stat(join(slot, 'receipt.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(slot, ARTIFACT.filename))).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(join(slot, ARTIFACT.filename)), CONTENT);
  const receipt = await readFile(join(slot, 'receipt.json'), 'utf8');
  assert.equal(JSON.parse(receipt).packagedAt, result.packagedAt);
  assert.doesNotMatch(stdout + receipt + JSON.stringify(result), /buyer@example|cs_test_|evt_offline_|acct_offline_|pi_offline_/);
  assert.deepEqual((await f.inspect()).orders, [{ reference: REFERENCE, status: 'packaged_local_test' }]);
  const duplicate = await f.packageOrder();
  assert.deepEqual(duplicate, { ...result, duplicate: true });
  assert.equal(await readFile(join(slot, 'receipt.json'), 'utf8'), receipt);
  assert.deepEqual(await readdir(f.inbox), [REFERENCE]);
});

test('wrong mode, binding, or artifact refuses the handoff before any package is visible', { skip }, async t => {
  const f = await fixture(t);
  assert.equal((await f.post(CHECKOUT)).status, 200);
  const live = { ...f.env, SAVAGE_STRIPE_PRODUCTS_JSON: JSON.stringify([{ ...OFFER, livemode: true }]) };
  await assert.rejects(cli(process.execPath, [CLI, 'package', REFERENCE], { env: live }), error => {
    assert.equal(error.stdout, '');
    assert.equal(error.stderr.trim(), 'fixit_handoff_test_offer_required');
    return true;
  });
  for (const mismatched of [
    { priceId: 'price_offline_other' }, { paymentLinkId: 'plink_offline_other' }, { accountId: 'acct_offline_other' }
  ]) {
    const env = { ...f.env, SAVAGE_STRIPE_PRODUCTS_JSON: JSON.stringify([{ ...OFFER, ...mismatched }]) };
    await assert.rejects(runFixitTestHandoff('package', REFERENCE, env, ARTIFACT), /order_unavailable/);
  }
  await writeFile(f.artifactPath, CONTENT.toString().replace('Fixit', 'Other'));
  await assert.rejects(f.packageOrder(), /artifact_invalid/);
  assert.deepEqual(await readdir(f.inbox), []);
  const stalled = await f.inspect();
  assert.equal(stalled.orders[0].status, 'pending');
});

test('a damaged receipt blocks only its own Fixit package', { skip }, async t => {
  const f = await fixture(t);
  const secondCheckout = structuredClone(CHECKOUT);
  secondCheckout.id = 'evt_offline_fixit_second_checkout';
  secondCheckout.data.object.id = 'cs_test_offline_fixit_second';
  secondCheckout.data.object.payment_intent = 'pi_offline_fixit_second';
  const secondReference = hash(`test:${secondCheckout.data.object.id}`);
  const statusesByReference = orders => Object.fromEntries(orders.map(order => [order.reference, order.status]));
  assert.equal((await f.post(CHECKOUT)).status, 200);
  assert.equal((await f.post(secondCheckout)).status, 200);
  assert.equal((await f.packageOrder()).status, 'packaged_local_test');

  const firstPackage = join(f.inbox, REFERENCE);
  const firstReceipt = join(firstPackage, 'receipt.json');
  const truncatedReceipt = '{"partialFixture":';
  await writeFile(firstReceipt, truncatedReceipt);

  const { stdout, stderr } = await cli(process.execPath, [CLI, 'inspect'], { env: f.env });
  assert.equal(stderr, '');
  assert.deepEqual(statusesByReference(JSON.parse(stdout).orders), {
    [REFERENCE]: 'package_recovery_required',
    [secondReference]: 'pending'
  });
  assert.doesNotMatch(stdout, /partialFixture|buyer@example|cs_test_|evt_offline_|acct_offline_|pi_offline_/);

  await assert.rejects(cli(process.execPath, [CLI, 'package', REFERENCE], { env: f.env }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(error.stderr.trim(), 'fixit_handoff_refused');
    return true;
  });
  assert.equal(await readFile(firstReceipt, 'utf8'), truncatedReceipt);
  assert.deepEqual(await readFile(join(firstPackage, ARTIFACT.filename)), CONTENT);
  assert.deepEqual(await readdir(f.inbox), [REFERENCE]);

  const secondPackage = await runFixitTestHandoff('package', secondReference, f.env, ARTIFACT);
  assert.equal(secondPackage.status, 'packaged_local_test');
  assert.deepEqual(statusesByReference((await f.inspect()).orders), {
    [REFERENCE]: 'package_recovery_required',
    [secondReference]: 'packaged_local_test'
  });
  assert.equal(await readFile(firstReceipt, 'utf8'), truncatedReceipt);
});

for (const refundFirst of [false, true]) {
  test(`a verified refund ${refundFirst ? 'before' : 'after'} checkout blocks local packaging`, { skip }, async t => {
    const f = await fixture(t);
    if (refundFirst) assert.equal((await f.post(REFUND)).body.unmatched, true);
    assert.equal((await f.post(CHECKOUT)).status, 200);
    if (!refundFirst) assert.equal((await f.post(REFUND)).body.revoked, true);
    await Promise.all([
      assert.rejects(f.packageOrder(), /order_unavailable/),
      assert.rejects(f.packageOrder(), /order_unavailable/)
    ]);
    assert.deepEqual((await f.inspect()).orders, [{ reference: REFERENCE, status: 'revoked' }]);
    await assert.rejects(stat(f.inbox), { code: 'ENOENT' });
  });
}

test('simultaneous manual attempts publish one receipt; a refund and package honor the same lock', { skip }, async t => {
  const f = await fixture(t);
  assert.equal((await f.post(CHECKOUT)).status, 200);
  const lock = join(f.ledgerDirectory, `${hash(INTENT)}.fixit-test-lock`);
  await mkdir(lock, { mode: 0o700 });
  await assert.rejects(f.packageOrder(), /fixit_handoff_busy/);
  assert.equal((await f.post(REFUND)).status, 503);
  await rm(lock, { recursive: true });
  const concurrent = await Promise.allSettled([f.packageOrder(), f.packageOrder()]);
  assert.equal(concurrent.filter(x => x.status === 'fulfilled' && !x.value.duplicate).length, 1);
  for (const result of concurrent) {
    if (result.status === 'rejected') assert.match(result.reason.message, /fixit_handoff_busy/);
  }
  assert.deepEqual(await readdir(f.inbox), [REFERENCE]);
  assert.equal((await f.post(REFUND)).body.revoked, true);
  await assert.rejects(f.packageOrder(), /order_unavailable/);
  assert.deepEqual((await f.inspect()).orders, [{ reference: REFERENCE, status: 'revoked' }]);
  assert.deepEqual(await readdir(f.inbox), [REFERENCE], 'earlier receipt remains as evidence');
});


test('worker exit holds a test intent until quiesced recovery and refund replay', { skip }, async t => {
  const f = await fixture(t);
  assert.equal((await f.post(CHECKOUT)).status, 200);
  const ledgerModule = new URL('../api/purchase-ledger.mjs', import.meta.url).href;
  const child = `import { PurchaseLedger } from ${JSON.stringify(ledgerModule)};
    const ledger = new PurchaseLedger(process.env.SAVAGE_PURCHASE_LEDGER_DIR);
    const [offer] = JSON.parse(process.env.SAVAGE_STRIPE_PRODUCTS_JSON);
    await ledger.withFixitTestOrder(process.argv[1], offer, () => process.exit(19));`;
  await assert.rejects(cli(process.execPath, ['--input-type=module', '-e', child, REFERENCE], { env: f.env }), { code: 19 });
  const lock = join(f.ledgerDirectory, `${hash(INTENT)}.fixit-test-lock`);
  assert.equal((await stat(lock)).isDirectory(), true);
  await assert.rejects(f.packageOrder(), /fixit_handoff_busy/);
  assert.equal((await f.post(REFUND)).status, 503);
  await assert.rejects(stat(f.inbox), { code: 'ENOENT' });
  // The child exited and the two blocked requests finished. Recovery removes
  // the empty lock only and replays the waiting refund before packaging resumes.
  await rmdir(lock);
  assert.equal((await f.post(REFUND)).body.revoked, true);
  await assert.rejects(f.packageOrder(), /order_unavailable/);
});
