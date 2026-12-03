import assert from 'node:assert/strict';
import test from 'node:test';
import {demoReports} from '../tools/moneyengine-review/demo-reports.mjs';
import {compareReports, MAX_REPORT_BYTES, verifyReport} from '../tools/moneyengine-review/report.mjs';

const copyCurrent = () => structuredClone(demoReports.current);
const verify = (report) => verifyReport(JSON.stringify(report));

test('MoneyEngine review verifies both snapshots emitted by the V124 Python engine', async () => {
  const baseline = await verify(demoReports.baseline);
  const current = await verify(demoReports.current);
  assert.equal(baseline.cases.length, 3);
  assert.equal(baseline.overdue, 1);
  assert.equal(current.cases.length, 4);
  assert.equal(current.blocked, 1);
  assert.equal(current.overdue, 0);
  assert.equal(current.cases.filter((row) => row.localArtifactStatus === 'missing_or_invalid_private_artifact').length, 1);
  assert.equal(Object.hasOwn(current, 'operatorMac'), false);
  const differences = compareReports(baseline, current);
  assert.deepEqual(differences.map(({change}) => change).sort(),
    ['Added', 'Stage changed', 'Stage changed', 'Unchanged']);
  assert.throws(() => compareReports(current, baseline), /at or before/);
});

test('MoneyEngine review rejects a digest mismatch after a plausible field change', async () => {
  const changed = copyCurrent();
  changed.cases[0].secondsSinceLastRecordedAction++;
  await assert.rejects(verify(changed), /declared SHA-256/);
});

test('MoneyEngine review rejects inconsistent statuses, duplicates and unexpected scope fields', async () => {
  const duplicated = copyCurrent();
  duplicated.cases[1] = duplicated.cases[0];
  await assert.rejects(verify(duplicated), /unique and sorted/);
  const badCount = copyCurrent();
  badCount.blockedCount++;
  await assert.rejects(verify(badCount), /blocked totals/);
  const badScope = copyCurrent();
  badScope.buyerDeliveryVerified = true;
  await assert.rejects(verify(badScope), /unexpected scope/);
  const badBlocker = copyCurrent();
  badBlocker.cases.find((row) => row.blocker).blocker = null;
  await assert.rejects(verify(badBlocker), /inconsistent blocker/);
});

test('MoneyEngine review fails closed for unsupported input and runner limits', async () => {
  await assert.rejects(verifyReport('{'), /not valid JSON/);
  await assert.rejects(verify({schema: 'other'}), /V124 status report/);
  await assert.rejects(verifyReport(' '.repeat(MAX_REPORT_BYTES + 1)), /up to 1 MiB/);
  const badClock = copyCurrent();
  badClock.asOfUtc = '2026-02-31T18:00:00+00:00';
  await assert.rejects(verify(badClock), /timestamp/);
});

test('A baseline-only case is a missing snapshot row and carries no inferred journal transition', async () => {
  const baseline = await verify(demoReports.baseline);
  const current = await verify(demoReports.current);
  const gone = baseline.cases[0];
  const differences = compareReports(baseline, {...current, cases: current.cases.filter((row) => row.caseId !== gone.caseId)});
  assert.deepEqual(differences.find((item) => item.row.caseId === gone.caseId),
    {row: gone, change: 'Missing from current report'});
});
