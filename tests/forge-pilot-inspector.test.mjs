import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  inspectForgeFiles, parseForgeReceipt,
} from '../products/forge-pilot/inspector.mjs';

const sampleDirectory = new URL('../products/forge-pilot/', import.meta.url);
const receiptText = await readFile(new URL('sample-receipt.json', sampleDirectory), 'utf8');
const fixtureOutput = new Blob([await readFile(new URL('sample-output.txt', sampleDirectory))]);
const fixtureReceipt = new Blob([receiptText]);

test('Forge pilot verifies the receipt built upstream and the bundled bytes', async () => {
  const actual = await inspectForgeFiles(fixtureReceipt, fixtureOutput);
  assert.deepEqual(actual, {
    job: 'forge-inspector-synthetic-v1',
    receiptDigest: 'b1d372bfc2da030b3b80abac9894945d494eb84500a7f5cc97a9caa0a9abe35b',
    outputDigest: '556a79e3d56ac4f1f664bf40a27642cfa2a95e20618062d5282daae84b286a3b',
    signature: 'No signature provided',
  });
});

test('Forge pilot detects a changed receipt core and wrong output independently', async () => {
  const changed = { ...JSON.parse(receiptText), job_id: 'different-job' };
  await assert.rejects(
    inspectForgeFiles(new Blob([JSON.stringify(changed)]), fixtureOutput), /Receipt checksum mismatch/,
  );
  await assert.rejects(inspectForgeFiles(fixtureReceipt, new Blob(['wrong'])), /Output checksum mismatch/);
});

test('Forge pilot refuses incomplete, malformed, and unsupported receipts', () => {
  const receipt = JSON.parse(receiptText);
  assert.throws(() => parseForgeReceipt('{'), /not valid JSON/);
  assert.throws(() => parseForgeReceipt('{}'), /missing the Forge receipt fields/);
  assert.throws(() => parseForgeReceipt(JSON.stringify({ ...receipt, status: 'failed' })), /completed Forge job/);
  assert.throws(() => parseForgeReceipt(JSON.stringify({ ...receipt, tau: 0.5 })), /supported profile/);
  assert.throws(
    () => parseForgeReceipt(JSON.stringify({ ...receipt, input_hashes: [] })), /missing the Forge receipt fields/,
  );
  assert.throws(
    () => parseForgeReceipt(JSON.stringify({ ...receipt, input_hashes: { input: 'z'.repeat(64) } })),
    /supported Forge job shape/,
  );
});

test('Forge pilot distinguishes checksum consistency from signature verification', async () => {
  const receipt = new Blob([JSON.stringify({ ...JSON.parse(receiptText), signature: { value: 'untrusted' } })]);
  const actual = await inspectForgeFiles(receipt, fixtureOutput);
  assert.equal(actual.signature, 'Signature present, not checked');
});

test('Forge pilot refuses missing or oversize files before reading them', async () => {
  await assert.rejects(inspectForgeFiles(null, fixtureOutput), /Choose both/);
  await assert.rejects(inspectForgeFiles({ size: 65537 }, fixtureOutput), /exceeds 64 KiB/);
  await assert.rejects(inspectForgeFiles(fixtureReceipt, { size: 134217729 }), /exceeds 128 MiB/);
});
