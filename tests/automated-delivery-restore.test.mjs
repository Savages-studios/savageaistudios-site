import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DeliveryLog, recipientHash } from '../api/fulfillment.mjs';
import { PurchaseLedger } from '../api/purchase-ledger.mjs';
import {
  deliveryRestoreCheckpoint, verifyAutomatedDeliveryRestore,
} from '../scripts/verify-automated-delivery-restore.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'savage-restore-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceLedger = join(root, 'source');
  const sourceJournal = join(sourceLedger, 'delivery-log');
  const restoredLedger = join(root, 'restored');
  const restoredJournal = join(restoredLedger, 'delivery-log');
  const order = {
    eventId: 'evt_private_fixture', sessionId: 'cs_test_private_fixture',
    customerEmail: 'buyer@example.invalid', sku: 'FIXTURE-RESTORE-SKU', amountTotal: 900,
    currency: 'usd', accountId: 'acct_fixture', livemode: false,
    observedAt: '2026-12-02T00:00:00.000Z', fulfillmentMode: 'automated',
  };
  await new PurchaseLedger(sourceLedger).record(order);
  const log = new DeliveryLog(sourceJournal);
  const row = {
    eventId: order.eventId, sessionId: order.sessionId, sku: order.sku,
    recipientHash: recipientHash(order.customerEmail), reason: null, deliverables: [],
  };
  await log.append({ ...row, outcome: 'reserved' });
  const prefix = await readFile(log.path);
  await log.append({ ...row, outcome: 'delivered' });
  await cp(sourceLedger, restoredLedger, { recursive: true });
  const expected = await deliveryRestoreCheckpoint(sourceLedger, sourceJournal);
  return { root, sourceLedger, sourceJournal, restoredLedger, restoredJournal,
    journalPath: join(restoredJournal, 'delivery-log.jsonl'), expected, prefix };
}

test('an exact restored purchase and delivery snapshot passes without changing state or disclosing identities', async t => {
  const state = await fixture(t);
  const before = await readFile(state.journalPath);
  const result = await verifyAutomatedDeliveryRestore(state.expected, state.restoredLedger, state.restoredJournal);
  assert.equal(result.restoredBytesMatchCheckpoint, true);
  assert.equal(result.purchaseFiles, 2);
  assert.equal(result.deliveryRecords, 2);
  assert.deepEqual(await readFile(state.journalPath), before);
  assert.deepEqual((await readdir(state.restoredLedger)).sort(), (await readdir(state.sourceLedger)).sort());
  assert.doesNotMatch(JSON.stringify(result), /buyer@example|evt_|cs_test_|FIXTURE-RESTORE-SKU|acct_fixture/);
});

test('an absent journal fails closed and stays absent', async t => {
  const state = await fixture(t);
  await rm(state.journalPath);
  await assert.rejects(verifyAutomatedDeliveryRestore(state.expected, state.restoredLedger, state.restoredJournal),
    /delivery_journal_missing/);
  assert.deepEqual(await readdir(state.restoredJournal), []);
});

test('a stale but internally valid journal prefix fails comparison with the independently held checkpoint', async t => {
  const state = await fixture(t);
  await writeFile(state.journalPath, state.prefix);
  assert.equal((await new DeliveryLog(state.restoredJournal).records()).length, 1);
  await assert.rejects(verifyAutomatedDeliveryRestore(state.expected, state.restoredLedger, state.restoredJournal),
    /delivery_journal_mismatch/);
});

test('a same-size edit in a committed purchase file fails byte comparison', async t => {
  const state = await fixture(t);
  const sale = (await readdir(state.restoredLedger)).find(name => name.endsWith('.json'));
  const salePath = join(state.restoredLedger, sale);
  const before = await readFile(salePath, 'utf8');
  const after = before.replace('buyer@example.invalid', 'other@example.invalid');
  assert.notEqual(after, before);
  assert.equal(after.length, before.length);
  await writeFile(salePath, after);
  await assert.rejects(verifyAutomatedDeliveryRestore(state.expected, state.restoredLedger, state.restoredJournal),
    /purchase_ledger_mismatch/);
});

test('checkpoint capture refuses an invalid delivery hash chain', async t => {
  const state = await fixture(t);
  const original = await readFile(state.journalPath, 'utf8');
  await writeFile(state.journalPath, original.replace('"delivered"', '"failed"'));
  await assert.rejects(deliveryRestoreCheckpoint(state.restoredLedger, state.restoredJournal), /hash chain is broken/);
});

test('checkpoint capture refuses an unsafe journal path', { skip: process.platform === 'win32' }, async t => {
  const state = await fixture(t);
  await rm(state.journalPath);
  await symlink(join(state.sourceJournal, 'delivery-log.jsonl'), state.journalPath);
  await assert.rejects(deliveryRestoreCheckpoint(state.restoredLedger, state.restoredJournal), /unsafe_state_file/);
});

test('the CLI captures and verifies an independently held checkpoint, and redacts failures', async t => {
  const state = await fixture(t);
  const executable = fileURLToPath(new URL('../scripts/verify-automated-delivery-restore.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8' });
  const capture = run('checkpoint', state.sourceLedger, state.sourceJournal);
  assert.equal(capture.status, 0, capture.stderr);
  assert.deepEqual(JSON.parse(capture.stdout), state.expected);
  const checkpoint = join(state.root, 'held-checkpoint.json');
  await writeFile(checkpoint, capture.stdout, { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(checkpoint, 0o600);
  const verify = run('verify', state.restoredLedger, state.restoredJournal, checkpoint);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).restoredBytesMatchCheckpoint, true);
  await writeFile(checkpoint, '{ "private_hint": "buyer@example.invalid" }\n');
  const failure = run('verify', state.restoredLedger, state.restoredJournal, checkpoint);
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.equal(failure.stderr, 'delivery_restore:invalid_checkpoint\n');
});
