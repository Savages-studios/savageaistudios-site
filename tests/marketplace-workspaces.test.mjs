import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspectEvidence, MAX_REPORT_BYTES, workflows } from '../tools/marketplace-workspaces/workspaces.mjs';

const families = [
  ['agentshelf', /1 of 2 google feed rows rejected/],
  ['axesweep', /0 reported findings across 1 audited page/],
  ['competitive-dominance', /1 recorded observations against 3000 expected/],
  ['dominance-lens', /1 experiment hypothesis/],
  ['mcp-conformance', /2 profiles recorded, with 1 reported receipt/],
  ['tooldiff', /1 breaking, 1 additive, and 0 neutral/],
  ['efile-pack', /1 complete and 1 incomplete records/],
  ['en16931', /UBL report with 1 fatal finding/],
  ['regulatory-delta', /Staged memo/],
  ['vatproof', /SHA-256 consistency for 1 supplied VAT evidence records/],
  ['regulatory-monitor', /Two supplied comparisons connect/],
  ['mcp-proof', /1 passed of 2 cases/],
  ['rule-delta', /Read 1 reported rule changes/],
];

test('workspace inventory maps each of the thirteen marketplace families to an exact route option', () => {
  assert.deepEqual(workflows.map(workflow => workflow.id), families.map(([id]) => id));
});

for (const [id, expected] of families) {
  test(id + ' accepts its emitted evidence shape and rejects unrelated JSON', async () => {
    const workflow = workflows.find(entry => entry.id === id);
    const primary = JSON.stringify(workflow.example);
    const secondary = workflow.secondExample ? JSON.stringify(workflow.secondExample) : '';
    const { result, receipt } = await inspectEvidence(workflow, primary, secondary);
    assert.match(result.summary, expected);
    assert.ok(result.checks.length > 0);
    assert.ok(result.table.rows.length > 0);
    assert.ok(result.table.rows.every(row => row.length === result.table.columns.length));
    assert.deepEqual(receipt, {
      schema: 'savage.marketplace-local-evidence-review.v1',
      scope: 'local-report-review',
      family: id,
      inputs: [primary, secondary].filter(Boolean).map((raw, index) => ({
        role: index === 0 ? 'primary' : 'comparison',
        bytes: Buffer.byteLength(raw),
        source: 'entered-text',
        sha256: createHash('sha256').update(raw).digest('hex'),
      })),
    });
    await assert.rejects(inspectEvidence(workflow, '{}', secondary));
  });
}

test('untouched uploaded file digests preserve BOM and CRLF bytes independently of the displayed text', async () => {
  const workflow = workflows[0];
  const utf8 = Buffer.from('\uFEFF' + JSON.stringify(workflow.example, null, 2).replaceAll('\n', '\r\n'));
  const { receipt } = await inspectEvidence(workflow, new Uint8Array(utf8), '');
  assert.equal(receipt.inputs[0].source, 'file-bytes');
  assert.equal(receipt.inputs[0].bytes, utf8.byteLength);
  assert.equal(receipt.inputs[0].sha256, createHash('sha256').update(utf8).digest('hex'));
});

test('source parsing fails closed for oversized, malformed and non-UTF-8 reports', async () => {
  await assert.rejects(inspectEvidence(workflows[0], 'x'.repeat(MAX_REPORT_BYTES + 1)), /exceeds/);
  await assert.rejects(inspectEvidence(workflows[0], '[broken'), /valid UTF-8 JSON/);
  await assert.rejects(inspectEvidence(workflows[0], new Uint8Array([255, 254])), /valid UTF-8 JSON/);
  await assert.rejects(inspectEvidence(workflows[0], '42'), /object or array/);
});

test('a tampered VAT receipt does not produce a local review receipt', async () => {
  const workflow = workflows.find(entry => entry.id === 'vatproof');
  const edited = structuredClone(workflow.example);
  edited.bundleDigest = 'sha256:' + 'a'.repeat(64);
  await assert.rejects(inspectEvidence(workflow, JSON.stringify(edited)), /bundle.+digest/i);
});

test('a discontinuous regulatory comparison does not produce a review receipt', async () => {
  const workflow = workflows.find(entry => entry.id === 'regulatory-monitor');
  const bridge = structuredClone(workflow.secondExample);
  bridge.from.version = 'different-version';
  await assert.rejects(inspectEvidence(workflow, JSON.stringify(workflow.example), JSON.stringify(bridge)), /identical boundary corpus and version/i);
});
