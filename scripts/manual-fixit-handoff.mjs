#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COLORING_BOOK_FILES, FIXIT_SKU, isManualFixitTestOffer } from '../api/fulfillment-manifest.mjs';
import { PurchaseLedger } from '../api/purchase-ledger.mjs';
import { validateOfferCatalog } from '../api/stripe-verifier.mjs';
import { privateDirectory, readPrivateJson } from './provision-facturforge-purchases.mjs';

const fail = reason => { throw new Error(`fixit_handoff_${reason}`); };
const handoffSchema = 'savage.fixit-test-manual-handoff.v1';
const checkoutSite = resolve(fileURLToPath(new URL('../', import.meta.url)));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inboxName = 'manual-fixit-test-inbox';

function configuredOffer(env) {
  let catalog;
  try { catalog = validateOfferCatalog(JSON.parse(env.SAVAGE_STRIPE_PRODUCTS_JSON)); }
  catch { fail('test_offer_required'); }
  const offers = catalog.filter(isManualFixitTestOffer);
  if (offers.length !== 1 || catalog.some(offer => offer.livemode || offer.accountId !== offers[0].accountId))
    fail('test_offer_required');
  return offers[0];
}

async function ownedDirectory(path) {
  const directory = resolve(await privateDirectory(path));
  if ((await lstat(directory)).uid !== process.getuid()) fail('private_directory_required');
  if (directory === checkoutSite || directory.startsWith(checkoutSite + sep)) fail('private_directory_required');
  return directory;
}

const optionalStat = async path => {
  try { return await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

async function exactPdf(path, artifact) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const state = await handle.stat();
    if (!state.isFile() || state.nlink !== 1 || state.uid !== process.getuid()
        || (state.mode & 0o077) !== 0 || state.size !== artifact.bytes)
      fail('artifact_invalid');
    const bytes = await handle.readFile();
    if (bytes.length !== artifact.bytes || digest(bytes) !== artifact.sha256
        || bytes.subarray(0, 5).toString() !== '%PDF-') fail('artifact_invalid');
    return bytes;
  } finally { await handle.close(); }
}

async function writeDurable(path, data) {
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(data); await handle.sync(); }
  finally { await handle.close(); }
}

async function syncDirectory(path) {
  const handle = await open(path, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

function receiptFor(reference, artifact) {
  return {
    schema: handoffSchema, orderReference: reference, sku: FIXIT_SKU,
    status: 'packaged_local_test', artifact: { filename: artifact.filename, bytes: artifact.bytes, sha256: artifact.sha256 },
    buyerReceiptVerified: false, packagedAt: new Date().toISOString()
  };
}

async function checkedReceipt(inbox, reference, artifact) {
  const directory = join(inbox, reference);
  if (!await optionalStat(directory)) return null;
  await ownedDirectory(directory);
  const receipt = await readPrivateJson(join(directory, 'receipt.json'));
  if (receipt.schema !== handoffSchema || receipt.orderReference !== reference || receipt.sku !== FIXIT_SKU
      || receipt.status !== 'packaged_local_test' || receipt.buyerReceiptVerified !== false
      || receipt.artifact?.filename !== artifact.filename || receipt.artifact.bytes !== artifact.bytes
      || receipt.artifact.sha256 !== artifact.sha256 || !Number.isFinite(Date.parse(receipt.packagedAt)))
    fail('existing_package_invalid');
  await exactPdf(join(directory, artifact.filename), artifact);
  return { ...receiptFor(reference, artifact), packagedAt: receipt.packagedAt };
}

async function publishPackage(inbox, reference, bytes, artifact) {
  const temp = await mkdtemp(join(inbox, '.writing-'));
  const receipt = receiptFor(reference, artifact);
  try {
    await writeDurable(join(temp, artifact.filename), bytes);
    await writeDurable(join(temp, 'receipt.json'), JSON.stringify(receipt) + '\n');
    await syncDirectory(temp);
    await rename(temp, join(inbox, reference));
    await syncDirectory(inbox);
    return receipt;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

// The command always uses the pinned private manifest. Tests call this seam
// with an isolated PDF fixture so the private book never enters this repo.
export async function runFixitTestHandoff(command, reference, env, artifact = COLORING_BOOK_FILES.bridge) {
  if (process.platform === 'win32') fail('posix_private_storage_required');
  if (!['inspect', 'package'].includes(command) || (command === 'inspect' && reference !== undefined))
    fail('usage');
  if (command === 'package' && !/^[a-f0-9]{64}$/.test(reference ?? '')) fail('invalid_reference');
  if (artifact?.filename !== COLORING_BOOK_FILES.bridge.filename
      || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 5 || artifact.bytes > 8 * 1024 * 1024
      || !/^[a-f0-9]{64}$/.test(artifact.sha256 ?? '')) fail('artifact_invalid');
  const offer = configuredOffer(env);
  const ledgerDirectory = await ownedDirectory(env.SAVAGE_PURCHASE_LEDGER_DIR);
  const ledger = new PurchaseLedger(ledgerDirectory);
  const inbox = join(ledgerDirectory, inboxName);
  if (command === 'inspect') {
    const orders = await ledger.inspectFixitTestOrders(offer);
    if (await optionalStat(inbox)) {
      await ownedDirectory(inbox);
      for (const order of orders) {
        if (order.status !== 'pending') continue;
        try {
          if (await checkedReceipt(inbox, order.reference, artifact)) order.status = 'packaged_local_test';
        } catch {
          order.status = 'package_recovery_required';
        }
      }
    }
    return { schema: handoffSchema, mode: 'test', orders };
  }
  return ledger.withFixitTestOrder(reference, offer, async () => {
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    await ownedDirectory(inbox);
    const existing = await checkedReceipt(inbox, reference, artifact);
    if (existing) return { ...existing, duplicate: true };
    const goods = await ownedDirectory(env.SAVAGE_FULFILLMENT_GOODS_DIR);
    if (goods === ledgerDirectory || goods.startsWith(ledgerDirectory + sep)
        || ledgerDirectory.startsWith(goods + sep)) fail('storage_roots_must_be_distinct');
    const bytes = await exactPdf(join(goods, artifact.filename), artifact);
    return { ...await publishPackage(inbox, reference, bytes, artifact), duplicate: false };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length > 4) fail('usage');
    const result = await runFixitTestHandoff(process.argv[2], process.argv[3], process.env);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const message = /^fixit_handoff_[a-z_]+$/.test(error?.message ?? '')
      ? error.message : 'fixit_handoff_refused';
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  }
}
