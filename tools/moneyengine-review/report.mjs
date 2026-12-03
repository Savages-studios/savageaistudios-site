export const REPORT_SCHEMA = 'savage-money.service-dashboard.v124';
export const MAX_REPORT_BYTES = 1024 * 1024;
export const STAGES = Object.freeze({
  case_opened: ['Case opened', 'Attach verified local evidence', 'attach_verified_local_evidence'],
  evidence_pinned: ['Evidence pinned', 'Generate a validated private packet', 'generate_validated_private_packet'],
  packet_generated: ['Packet generated', 'Perform independent human review', 'perform_independent_human_review'],
  operator_review_recorded: ['Operator review recorded', 'Seal private artifacts', 'seal_private_artifacts'],
  private_artifact_sealed: ['Private artifact sealed', 'Verify buyer-controlled delivery separately', 'verify_buyer_controlled_delivery_outside_this_module'],
  local_acknowledgment_recorded: ['Local acknowledgment recorded', 'Obtain independent acceptance before closure', 'perform_independent_acceptance_before_closure'],
  case_closed: ['Case closed', 'No local journal step remains', 'none'],
  case_revoked: ['Case revoked', 'No local journal step remains', 'none'],
});

const REQUIRED = [
  'schema', 'asOfUtc', 'caseCount', 'stages', 'overdueCount', 'blockedCount', 'cases',
  'claimsFiled', 'paymentProviderQueried', 'independentlyVerifiedRevenueCents',
  'buyerDeliveryVerified', 'requiresHumanOperator', 'contentSha256', 'operatorMac',
  'operatorMacIsNotThirdPartySignature',
];
const CASE_FIELDS = [
  'caseId', 'journalHead', 'sequence', 'stage', 'nextOperatorAction',
  'secondsSinceLastRecordedAction', 'overdue', 'localArtifactStatus', 'blocker',
  'customerPaymentIndependent', 'customerDeliveryIndependent',
];
const SEALED_STAGES = new Set(['private_artifact_sealed', 'local_acknowledgment_recorded', 'case_closed']);
const TERMINAL_STAGES = new Set(['case_closed', 'case_revoked']);
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const UTC_SECONDS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasFields(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function isDigest(value) {
  return typeof value === 'string' && HEX_DIGEST.test(value);
}

function utcTimestamp(value) {
  if (typeof value !== 'string' || !UTC_SECONDS.test(value) || value.startsWith('0000')) return false;
  const clock = new Date(value);
  return Number.isFinite(clock.getTime()) && clock.toISOString().slice(0, 19) === value.slice(0, 19);
}

function validateRow(row, number) {
  const label = `Case row ${number}`;
  requireValue(hasFields(row, CASE_FIELDS) && isDigest(row.caseId) && isDigest(row.journalHead),
    `${label} has an invalid shape or digest.`);
  requireValue(typeof row.stage === 'string' && Object.hasOwn(STAGES, row.stage) &&
    row.nextOperatorAction === STAGES[row.stage][2],
    `${label} has an invalid stage or next operator action.`);
  requireValue(Number.isSafeInteger(row.sequence) && row.sequence >= 1 &&
    Number.isSafeInteger(row.secondsSinceLastRecordedAction) && row.secondsSinceLastRecordedAction >= 0 &&
    typeof row.overdue === 'boolean' && !(row.overdue && TERMINAL_STAGES.has(row.stage)),
  `${label} has an invalid sequence, age or overdue flag.`);
  requireValue(row.customerPaymentIndependent === false && row.customerDeliveryIndependent === false,
    `${label} has unexpected independent-evidence flags.`);

  const sealed = SEALED_STAGES.has(row.stage);
  const invalidSeal = row.localArtifactStatus === 'missing_or_invalid_private_artifact';
  requireValue(sealed ? row.localArtifactStatus === 'local_seal_byte_verified' || invalidSeal :
    row.localArtifactStatus === 'not_applicable', `${label} has an inconsistent local artifact status.`);
  requireValue(row.blocker === (invalidSeal ? 'sealed_artifact_missing_or_changed' : null),
    `${label} has an inconsistent blocker.`);
}

// Report schema keys and values are all ASCII. Sorted, compact JSON reproduces
// the Python exporter's exact content hash input without importing its HMAC.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function verifyReport(text) {
  const bytes = new TextEncoder();
  requireValue(typeof text === 'string' && bytes.encode(text).length <= MAX_REPORT_BYTES,
    'Select a JSON report up to 1 MiB.');
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw new Error('The selected report is not valid JSON.');
  }
  requireValue(hasFields(report, REQUIRED) && report.schema === REPORT_SCHEMA, 'Select a MoneyEngine V124 status report.');
  requireValue(utcTimestamp(report.asOfUtc) && isDigest(report.contentSha256) && isDigest(report.operatorMac),
    'The report timestamp or a digest field is invalid.');
  requireValue(report.claimsFiled === 0 && report.paymentProviderQueried === false &&
    report.independentlyVerifiedRevenueCents === 0 && report.buyerDeliveryVerified === false &&
    report.requiresHumanOperator === true && report.operatorMacIsNotThirdPartySignature === true,
  'The report has unexpected scope flags.');
  requireValue(Array.isArray(report.cases) && report.caseCount === report.cases.length &&
    isObject(report.stages), 'Case totals do not agree with the report rows.');

  const stages = {};
  let previous = '';
  let overdue = 0;
  let blocked = 0;
  for (const [index, row] of report.cases.entries()) {
    validateRow(row, index + 1);
    requireValue(row.caseId > previous, 'Case IDs must be unique and sorted in the V124 export order.');
    previous = row.caseId;
    stages[row.stage] = (stages[row.stage] ?? 0) + 1;
    overdue += Number(row.overdue);
    blocked += Number(row.blocker !== null);
  }
  requireValue(hasFields(report.stages, Object.keys(stages)) &&
    Object.entries(stages).every(([stage, count]) => report.stages[stage] === count) &&
    overdue === report.overdueCount && blocked === report.blockedCount,
  'Stage, overdue or blocked totals do not agree with the report rows.');

  const {contentSha256, operatorMac, operatorMacIsNotThirdPartySignature, ...core} = report;
  requireValue(globalThis.crypto?.subtle, 'A secure browser context is required for the digest check.');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.encode(canonical(core)));
  const hex = Array.from(new Uint8Array(digest), (octet) => octet.toString(16).padStart(2, '0')).join('');
  requireValue(hex === contentSha256, 'The report content does not match its declared SHA-256 digest.');
  return {asOfUtc: report.asOfUtc, contentSha256, stages, overdue, blocked, cases: report.cases};
}

export function compareReports(baseline, current) {
  requireValue(baseline.asOfUtc <= current.asOfUtc, 'The baseline report must be dated at or before the current report.');
  const previous = new Map(baseline.cases.map((row) => [row.caseId, row]));
  const comparisons = current.cases.map((row) => {
    const before = previous.get(row.caseId);
    previous.delete(row.caseId);
    if (!before) return {row, change: 'Added'};
    if (before.stage !== row.stage) return {row, before, change: 'Stage changed'};
    if (before.localArtifactStatus !== row.localArtifactStatus || before.overdue !== row.overdue) {
      return {row, before, change: 'Status changed'};
    }
    return {row, before, change: before.journalHead === row.journalHead ? 'Unchanged' : 'Journal head changed'};
  });
  for (const row of previous.values()) comparisons.push({row, change: 'Missing from current report'});
  return comparisons;
}
