#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DeliveryLog } from '../api/fulfillment.mjs';
import { privateDirectory, readPrivateJson } from './provision-facturforge-purchases.mjs';

const schema = 'savage.automated-delivery-restore.v1';
const digestPattern = /^[a-f0-9]{64}$/;
const ledgerFilePattern = /^[a-f0-9]{64}\.(?:json|claim)$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = reason => { throw new Error('delivery_restore:' + reason); };

function sameFile(before, after) {
  return before.dev === after.dev && before.ino === after.ino
    && before.mode === after.mode && before.nlink === after.nlink
    && before.size === after.size && before.mtimeNs === after.mtimeNs
    && before.ctimeNs === after.ctimeNs;
}

async function readStateFile(path) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n
      || (process.platform !== 'win32' && (before.mode & 0o077n) !== 0n))
    fail('unsafe_state_file');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameFile(before, await handle.stat({ bigint: true }))) fail('state_changed_during_read');
    const bytes = await handle.readFile();
    if (!sameFile(before, await handle.stat({ bigint: true }))) fail('state_changed_during_read');
    return { path, state: before, digest: sha256(bytes) };
  } finally {
    await handle.close();
  }
}

export async function deliveryRestoreCheckpoint(purchaseDirectory, deliveryDirectory) {
  await privateDirectory(purchaseDirectory);
  await privateDirectory(deliveryDirectory);
  const purchaseRoot = resolve(purchaseDirectory);
  const deliveryRoot = resolve(deliveryDirectory);
  const roots = await Promise.all([purchaseRoot, deliveryRoot].map(path => lstat(path, { bigint: true })));
  const names = (await readdir(purchaseRoot)).filter(name => ledgerFilePattern.test(name)).sort();
  const purchases = [];
  for (const name of names) purchases.push(await readStateFile(join(purchaseRoot, name)));

  const deliveryLog = new DeliveryLog(deliveryRoot);
  let journal;
  try {
    journal = await readStateFile(deliveryLog.path);
  } catch (error) {
    if (error.code === 'ENOENT') fail('delivery_journal_missing');
    throw error;
  }
  const rows = await deliveryLog.records();
  if (rows.some((row, index) => row.schemaVersion !== 1 || row.sequence !== index))
    fail('invalid_delivery_record_sequence');

  for (const file of [...purchases, journal]) {
    if (!sameFile(file.state, await lstat(file.path, { bigint: true })))
      fail('state_changed_during_read');
  }
  for (const [index, path] of [purchaseRoot, deliveryRoot].entries()) {
    if (!sameFile(roots[index], await lstat(path, { bigint: true }))) fail('state_changed_during_read');
    await privateDirectory(path);
  }
  return {
    schema, purchaseFiles: purchases.length, deliveryRecords: rows.length,
    purchaseSha256: sha256(JSON.stringify(names.map((name, index) => [name, purchases[index].digest]))),
    deliverySha256: journal.digest,
  };
}

export async function verifyAutomatedDeliveryRestore(expected, purchaseDirectory, deliveryDirectory) {
  if (expected?.schema !== schema
      || !Number.isSafeInteger(expected.purchaseFiles) || expected.purchaseFiles < 0
      || !Number.isSafeInteger(expected.deliveryRecords) || expected.deliveryRecords < 0
      || !digestPattern.test(expected.purchaseSha256 ?? '') || !digestPattern.test(expected.deliverySha256 ?? ''))
    fail('invalid_checkpoint');
  const observed = await deliveryRestoreCheckpoint(purchaseDirectory, deliveryDirectory);
  if (observed.purchaseFiles !== expected.purchaseFiles || observed.purchaseSha256 !== expected.purchaseSha256)
    fail('purchase_ledger_mismatch');
  if (observed.deliveryRecords !== expected.deliveryRecords || observed.deliverySha256 !== expected.deliverySha256)
    fail('delivery_journal_mismatch');
  return { ...observed, restoredBytesMatchCheckpoint: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, purchaseDirectory, deliveryDirectory, expectedPath, ...extra] = process.argv.slice(2);
    if (extra.length || !['checkpoint', 'verify'].includes(command)
        || !isAbsolute(purchaseDirectory ?? '') || !isAbsolute(deliveryDirectory ?? '')
        || (command === 'checkpoint' ? expectedPath !== undefined : !isAbsolute(expectedPath ?? '')))
      fail('usage_checkpoint_or_verify_absolute_purchase_dir_absolute_delivery_dir_optional_checkpoint');
    const result = command === 'checkpoint'
      ? await deliveryRestoreCheckpoint(purchaseDirectory, deliveryDirectory)
      : await verifyAutomatedDeliveryRestore(await readPrivateJson(expectedPath), purchaseDirectory, deliveryDirectory);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    const message = error?.message ?? '';
    const reason = message.startsWith('delivery_restore:') ? message : 'delivery_restore:state_or_checkpoint_invalid';
    process.stderr.write(reason + '\n');
    process.exitCode = 1;
  }
}
