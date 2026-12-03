// Import-only views for Marketplace evidence produced by the upstream tools.
const MAX_ROWS = 500;
const EXAMPLE_TIME = "2026-01-01T00:00:00.000Z";
const SAMPLE_DIGEST_A = "sha256:" + "1".repeat(64);
const SAMPLE_DIGEST_B = "sha256:" + "2".repeat(64);
const SAMPLE_DIGEST_C = "sha256:" + "3".repeat(64);

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an object.`);
  }
  return value;
}

function list(value, label) {
  if (!Array.isArray(value) || value.length > MAX_ROWS) {
    throw new Error(`Expected ${label} to be a list of at most ${MAX_ROWS} items.`);
  }
  return value;
}

function string(value, label, max = 1000) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`Expected readable ${label} text of at most ${max} characters.`);
  }
  return value;
}

function count(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label} count.`);
  return value;
}

function digest(value, label) {
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw new Error(`Expected a SHA-256 digest for ${label}.`);
  }
  return value;
}

function schema(value, expected) {
  const input = object(value, expected);
  if (input.schema !== expected) throw new Error(`Expected schema ${expected}.`);
  return input;
}

function tally(value, keys) {
  const input = object(value, "counts");
  return Object.fromEntries(keys.map(key => [key, count(input[key], key)]));
}

function oneOf(value, choices, label) {
  if (!choices.includes(value)) throw new Error(`Unexpected ${label}.`);
  return value;
}

const note = (label, detail) => ({label, detail: String(detail)});
const grid = (columns, rows) => ({columns, rows});

function efileReport(value) {
  const input = schema(value, "efilepack/actor-result/1");
  if (input.ok !== true) throw new Error("This eFile result did not produce a report.");
  const payload = object(input.data, "eFile actor data");
  const report = object(object(payload.result, "eFile result envelope").data, "eFile pack report");
  const stats = tally(report.summary, ["certificates", "complete", "incomplete", "errors", "warnings", "infos"]);
  if (stats.complete + stats.incomplete !== stats.certificates) throw new Error("eFile certificate counts disagree.");
  const failures = object(report.summary.elementFailures, "element failures");
  const entries = list(report.elements, "certificate elements");
  const failureSummary = [];
  for (const entry of entries) {
    const item = object(entry, "certificate element");
    const invalid = count(failures[count(item.n, "element number")] ?? 0, "element failures");
    if (invalid > stats.certificates) throw new Error("Element failures exceed the certificate count.");
    if (invalid) failureSummary.push(`${string(item.key, "element name")}: ${invalid}`);
  }
  const artifacts = list(payload.artifacts, "artifact manifest").map(entry => {
    const record = object(entry, "artifact");
    return [string(record.key, "artifact name", 180), count(record.rows, "artifact rows"),
      count(record.bytes, "artifact bytes"), digest(record.digest, "artifact")];
  });
  return {
    summary: `${stats.complete} complete and ${stats.incomplete} incomplete records in the supplied structure report.`,
    checks: [
      note("Reported findings", `${stats.errors} errors, ${stats.warnings} warnings, ${stats.infos} informational`),
      note("Reported element failures", failureSummary.join("; ") || "None reported"),
      note("Source dataset SHA-256", digest(report.datasetDigest, "eFile input dataset")),
      note("Review scope", "Verify the listed hashes separately against delivered CSV bytes. This view reads reported structure findings and manifest expectations."),
    ],
    table: grid(["Artifact", "Rows", "Bytes", "Expected digest"], artifacts),
  };
}

function invoiceReport(value) {
  const input = object(value, "EN16931 result");
  let report = input;
  if (input.schema === "en16931-check/actor-result/1") {
    report = object(input.data, "invoice actor data").validation;
  }
  report = schema(report, "en16931-check/result/1");
  const resultCounts = tally(report.counts, ["fatal", "warning", "rulesEvaluated"]);
  const coverage = schema(report.coverage, "en16931-check/coverage/1");
  const includedRules = list(coverage.implemented, "included rules");
  if (count(coverage.implementedCount, "coverage") !== includedRules.length
      || resultCounts.rulesEvaluated > includedRules.length) {
    throw new Error("The rule counts do not agree with the coverage manifest.");
  }
  const excluded = list(coverage.notImplemented, "excluded rule families")
    .map(entry => string(object(entry, "excluded family").family, "excluded family", 160));
  const rows = list(report.findings, "invoice findings").map(entry => {
    const finding = object(entry, "invoice finding");
    return [string(finding.rule, "rule identifier", 120),
      oneOf(finding.severity, ["fatal", "warning"], "invoice severity"),
      string(finding.pointer, "document path"), string(finding.message, "finding")];
  });
  const fatal = rows.filter(row => row[1] === "fatal").length;
  if (fatal !== resultCounts.fatal || rows.length - fatal !== resultCounts.warning
      || report.passedCoveredRules !== (fatal === 0)) throw new Error("Invoice verdict and findings disagree.");
  return {
    summary: `${oneOf(report.syntax, ["ubl", "cii"], "invoice syntax").toUpperCase()} report with ${fatal} fatal ${fatal === 1 ? "finding" : "findings"} in the covered subset.`,
    checks: [
      note("Document SHA-256", digest(report.documentHash, "invoice document")),
      note("Recorded coverage", `${resultCounts.rulesEvaluated} evaluated from the ${includedRules.length} listed rules`),
      note("Excluded by this coverage manifest", excluded.join("; ") || "No exclusions enumerated in this upload"),
      note("Review scope", "This view reads reported findings and coverage. It makes no conformance or submission determination."),
    ],
    table: grid(["Rule", "Severity", "Path", "Reported finding"], rows),
  };
}

// Match @savage/invoice-core's canonical UTF-16 sort and sorted, newline-joined digest set.
function canonical(value, depth = 0) {
  if (depth > 64) throw new Error("Evidence JSON is too deeply nested.");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1)).join(",")}]`;
  const input = object(value, "canonical evidence");
  const members = Object.keys(input).sort().map(key => {
    return `${JSON.stringify(key)}:${canonical(input[key], depth + 1)}`;
  });
  return `{${members.join(",")}}`;
}

async function sha256(text) {
  if (!globalThis.crypto?.subtle) throw new Error("This view needs local Web Crypto to check evidence digests.");
  const bytes = new TextEncoder().encode(text);
  const calculated = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return "sha256:" + Array.from(calculated, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function vatBundle(value) {
  const input = object(value, "VATProof bundle");
  const data = input.schema === "vatproof/actor-result/1"
    ? object(object(input.data, "VAT actor data").result, "VAT result envelope").data : null;
  const bundle = schema(data ? object(data, "VAT result data").bundle : input, "vatproof.bundle/1");
  const records = list(bundle.records, "VAT evidence records");
  if (count(bundle.recordCount, "VAT records") !== records.length) throw new Error("VAT bundle record count does not match.");
  const expected = digest(bundle.bundleDigest, "VAT bundle");
  const recordedDigests = [];
  const rows = [];
  for (const entry of records) {
    const record = schema(entry, "vatproof.evidence/1");
    const {recordDigest, ...body} = record;
    const recordHash = digest(recordDigest, "VAT record");
    if (await sha256(canonical(body)) !== recordHash) throw new Error("A VAT record digest did not match its contents.");
    recordedDigests.push(recordHash);
    const vies = body.vies === null ? null : object(body.vies, "VIES observation");
    if (vies && typeof vies.fromFixture !== "boolean") throw new Error("VIES observation has no fixture status.");
    const observation = vies ? (vies.fromFixture ? "Recorded fixture" : "Recorded upstream observation") : "No VIES observation";
    rows.push([string(body.vatNumber, "VAT identifier", 180),
      oneOf(body.verdict, ["valid", "invalid", "indeterminate", "skipped"], "recorded VAT verdict"),
      observation, recordHash]);
  }
  if (await sha256(recordedDigests.sort().join("\n")) !== expected) {
    throw new Error("The VAT bundle digest did not match the record digests.");
  }
  return {
    summary: `Checked SHA-256 consistency for ${rows.length} supplied VAT evidence records and the bundle.`,
    checks: [
      note("Bundle digest", expected),
      note("Review scope", "Matching hashes establish internal consistency only. The browser performs no registration lookups and cannot establish origin or current status."),
    ],
    table: grid(["Identifier in file", "Recorded outcome", "Recorded scope", "Record digest"], rows),
  };
}

const CHANGE_KEYS = ["added", "removed", "changed", "unchanged"];

function diffPoint(value, label) {
  const point = object(value, label);
  return {
    version: string(point.version, `${label} version`, 180),
    hash: digest(point.hash, `${label} rule corpus`),
    ruleCount: count(point.ruleCount, `${label} rules`),
  };
}

function ruleDiff(value) {
  const input = object(value, "rule diff");
  const report = schema(input.diff ?? input, "rule-delta/diff/1");
  const from = diffPoint(report.from, "starting");
  const to = diffPoint(report.to, "ending");
  const totals = tally(report.summary, CHANGE_KEYS);
  const reported = {added: 0, removed: 0, changed: 0};
  const changes = list(report.changes, "rule changes").map(entry => {
    const change = object(entry, "rule change");
    const type = oneOf(change.changeClass, ["added", "removed", "changed"], "change type");
    reported[type]++;
    const impact = list(change.impactTags, "impact tags").map(tag => string(tag, "impact tag", 120)).join(", ");
    const fields = list(change.fieldChanges, "changed fields")
      .map(field => string(object(field, "field change").pointer, "field pointer", 300)).join(", ");
    return [string(change.id, "rule identifier", 160), type, impact || "None reported", fields || "No field pointers"];
  });
  if (Object.keys(reported).some(key => reported[key] !== totals[key])
      || from.ruleCount !== totals.removed + totals.changed + totals.unchanged
      || to.ruleCount !== totals.added + totals.changed + totals.unchanged) {
    throw new Error("Rule change counts do not match the report.");
  }
  return {framework: string(report.framework, "framework", 160), from, to, totals, changes};
}

function showRuleDiff(value) {
  const report = ruleDiff(value);
  return {
    summary: `${report.framework} ${report.from.version} → ${report.to.version}. Read ${report.changes.length} reported rule changes.`,
    checks: [
      note("Starting corpus digest", report.from.hash),
      note("Ending corpus digest", report.to.hash),
      note("Review scope", "Fields and impact tags describe changes in the supplied documents."),
    ],
    table: grid(["Rule", "Change", "Impact tags", "Field paths"], report.changes),
  };
}

function showDeltaMemo(value) {
  const input = object(value, "regulatory delta report");
  const memo = schema(input.memo ?? input, "rule-delta/change-memo/1");
  if (memo.approved !== false) throw new Error("Rule Delta emits staged memos with approved set to false.");
  const counts = tally(memo.counts, CHANGE_KEYS);
  const actual = {added: 0, removed: 0, changed: 0};
  const rows = list(memo.lines, "memo lines").map(entry => {
    const line = object(entry, "memo line");
    const type = oneOf(line.changeClass, ["added", "removed", "changed"], "change type");
    actual[type]++;
    const areas = list(line.areas, "profile areas").map(area => string(area, "profile area", 160));
    return [string(line.ruleId, "rule identifier", 160), type, areas.join(", ") || "None listed"];
  });
  if (Object.keys(actual).some(key => actual[key] !== counts[key])) {
    throw new Error("The staged memo and change counts disagree.");
  }
  const framework = string(memo.framework, "framework", 160);
  return {
    summary: `Staged memo for ${framework} ${string(memo.fromVersion, "starting version", 180)} → ${string(memo.toVersion, "ending version", 180)}.`,
    checks: [
      note("Review state", "Human approval required"),
      note("Starting corpus digest", digest(memo.fromHash, "starting corpus")),
      note("Ending corpus digest", digest(memo.toHash, "ending corpus")),
      note("Review scope", "The supplied comparison describes document changes and remains staged for review."),
    ],
    table: grid(["Rule", "Change", "Profile areas in memo"], rows),
  };
}

function showDeltaMonitor(firstValue, secondValue) {
  const first = ruleDiff(firstValue);
  const second = ruleDiff(secondValue);
  if (first.framework !== second.framework || first.to.hash !== second.from.hash
      || first.to.version !== second.from.version || first.to.ruleCount !== second.from.ruleCount) {
    throw new Error("The comparisons do not share an identical boundary corpus and version.");
  }
  return {
    summary: `Two supplied comparisons connect at ${first.framework} ${first.to.version}.`,
    checks: [
      note("Shared recorded corpus digest", first.to.hash),
      note("Review scope", "This is a continuity check on supplied reports. The view does not fetch sources, schedule runs, or send alerts."),
    ],
    table: grid(["Version pair", "Added", "Removed", "Changed", "Unchanged"], [first, second].map(report => [
      `${report.from.version} → ${report.to.version}`, ...CHANGE_KEYS.map(key => report.totals[key]),
    ])),
  };
}

function mcpTotals(metrics) {
  const totals = tally(metrics, ["casesTotal", "casesPassed", "casesFailed", "casesErrored", "toolsAdvertised"]);
  if (totals.casesPassed + totals.casesFailed + totals.casesErrored !== totals.casesTotal) {
    throw new Error("The evaluation case counts disagree.");
  }
  return totals;
}

function showMcpProof(value) {
  const input = object(value, "MCP proof");
  const nested = input.result?.data ?? input;
  const signed = input.body ? input : nested.receipt;
  if (signed) {
    const body = schema(signed.body, "wsc/receipt/1");
    const result = object(body.result, "recorded evaluation");
    if (result.operation !== "mcp-proof.evaluate" || body.producer?.name !== "mcp-proof") {
      throw new Error("The signed envelope does not describe an MCP Proof evaluation.");
    }
    const metrics = mcpTotals(result.metrics);
    const signature = object(signed.signature, "recorded signature");
    oneOf(signature.algorithm, ["ed25519"], "recorded signature algorithm");
    const subject = object(body.subject, "recorded subject");
    const attributes = object(subject.attributes, "recorded evaluation attributes");
    return {
      summary: `Receipt records ${metrics.casesPassed} passed of ${metrics.casesTotal} cases.`,
      checks: [
        note("Recorded outcome", string(result.outcome, "outcome", 160)),
        note("Recorded tool snapshot", digest(attributes.toolSchemaSnapshotHash, "tool snapshot")),
        note("Recorded evaluation set", digest(attributes.evaluationSetHash, "evaluation set")),
        note("Signature information", `${string(signature.kid, "key identifier", 240)}. Authenticity and trust require separate verification.`),
        note("Body digest in record", digest(signature.bodyHash, "receipt body")),
      ],
    };
  }
  const report = object(nested.report ?? input, "evaluation report");
  if (report.product !== "mcp-proof") throw new Error("Expected an MCP Proof evaluation report.");
  const metrics = mcpTotals(report.metrics);
  const expected = {pass: metrics.casesPassed, fail: metrics.casesFailed, errored: metrics.casesErrored};
  const actual = {pass: 0, fail: 0, errored: 0};
  const rows = list(report.cases, "recorded cases").map(entry => {
    const item = object(entry, "recorded case");
    const status = oneOf(item.status, ["pass", "fail", "errored"], "evaluation case status");
    actual[status]++;
    return [string(item.id, "case identifier", 160), string(item.tool, "tool name", 180), status,
      string(item.reason, "recorded reason")];
  });
  if (Object.keys(actual).some(key => actual[key] !== expected[key])) {
    throw new Error("Evaluation case rows disagree with the recorded totals.");
  }
  return {
    summary: `Report records ${metrics.casesPassed} passed of ${metrics.casesTotal} cases.`,
    checks: [
      note("Recorded tool snapshot", digest(object(report.snapshot, "tool snapshot").hash, "tool snapshot")),
      note("Recorded evaluation set", digest(object(report.evaluationSet, "evaluation set").hash, "evaluation set")),
      note("Recorded scope", "This import contains evaluation observations. It performs no MCP calls and provides no accreditation."),
    ],
    table: grid(["Case", "Tool", "Recorded outcome", "Reason in report"], rows),
  };
}

const sampleEfile = {
  schema: "efilepack/actor-result/1", ok: true,
  meta: {product: "efilepack", productVersion: "0.1.0", storage: "memory"},
  data: {
    result: {ok: true, data: {
      summary: {certificates: 2, complete: 1, incomplete: 1, errors: 1, warnings: 0, infos: 0,
        duplicateIds: [], elementFailures: {4: 1}},
      elements: [{n: 4, key: "recordsCustodian", label: "Records contact"}],
      datasetDigest: SAMPLE_DIGEST_A,
    }},
    artifacts: [
      {key: "internal-registry.csv", contentType: "text/csv", rows: 1, bytes: 180, digest: SAMPLE_DIGEST_B},
      {key: "rejection-report.csv", contentType: "text/csv", rows: 1, bytes: 220, digest: SAMPLE_DIGEST_C},
    ],
  },
};

const sampleInvoice = {
  schema: "en16931-check/result/1",
  syntax: "ubl",
  rootElement: "Invoice",
  invoiceNumber: "SYNTHETIC-001",
  documentHash: SAMPLE_DIGEST_A,
  passedCoveredRules: false,
  findings: [{rule: "BR-01", severity: "fatal", pointer: "/Invoice/CustomizationID",
    message: "Specification identifier is missing in this example."}],
  counts: {fatal: 1, warning: 0, rulesEvaluated: 1},
  coverage: {schema: "en16931-check/coverage/1", implementedCount: 1,
    implemented: [{id: "BR-01", severity: "fatal"}],
    notImplemented: [{family: "Full syntax schemas"}, {family: "Network-specific rules"}]},
};

function sampleDiff(from, to, fromHash, toHash, pointer) {
  return {
    schema: "rule-delta/diff/1",
    framework: "Synthetic example",
    from: {version: from, hash: fromHash, ruleCount: 2, publishedAt: null, source: null},
    to: {version: to, hash: toHash, ruleCount: 2, publishedAt: null, source: null},
    summary: {added: 0, removed: 0, changed: 1, unchanged: 1, byImpactTag: {"statement-text": 1}},
    identical: false,
    changes: [{id: "EXAMPLE-01", changeClass: "changed", beforeHash: fromHash, afterHash: toHash,
      impactTags: ["statement-text"], fieldChanges: [{pointer, before: "First example", after: "Updated example"}],
      titleBefore: "Example", titleAfter: "Example"}],
  };
}
const sampleFirstDiff = sampleDiff("v1", "v2", SAMPLE_DIGEST_A, SAMPLE_DIGEST_B, "/statement");
const sampleNextDiff = sampleDiff("v2", "v3", SAMPLE_DIGEST_B, SAMPLE_DIGEST_C, "/statement");

const sampleMemo = {
  schema: "rule-delta/change-memo/1", approved: false, approvalRequired: "Human approval required.",
  framework: "Synthetic example", fromVersion: "v1", toVersion: "v2",
  fromHash: SAMPLE_DIGEST_A, toHash: SAMPLE_DIGEST_B, generatedAt: EXAMPLE_TIME,
  headline: "One recorded change.", counts: {added: 0, removed: 0, changed: 1, unchanged: 1},
  affectedAreas: ["Example profile"],
  lines: [{ruleId: "EXAMPLE-01", changeClass: "changed", title: "Example",
    impactTags: ["statement-text"], areas: ["Example profile"], changedPointers: ["/statement"]}],
  boundaries: ["Synthetic example for workflow review."],
};

const sampleMcpProof = {
  product: "mcp-proof", productVersion: "0.1.0",
  server: {serverName: "offline-sample", serverVersion: "1.0"},
  evaluationSet: {name: "synthetic-known-answer", version: "1", hash: SAMPLE_DIGEST_A, caseCount: 2},
  snapshot: {hash: SAMPLE_DIGEST_B, toolCount: 1, toolNames: ["sample-sum"]},
  metrics: {casesTotal: 2, casesPassed: 1, casesFailed: 1, casesErrored: 0, toolsAdvertised: 1},
  cases: [
    {id: "known-answer", tool: "sample-sum", status: "pass", reason: "Recorded output matched the synthetic expectation."},
    {id: "negative-control", tool: "sample-sum", status: "fail", reason: "Synthetic case contains an intentional mismatch."},
  ],
};

const sampleVatRecord = {
  schema: "vatproof.evidence/1", input: "ZZ-EXAMPLE", vatNumber: "ZZ-EXAMPLE", countryCode: "ZZ",
  format: {patternValid: false, checksum: "unavailable", structurallyPlausible: false, reasons: ["Synthetic example"]},
  vies: null, verdict: "skipped", rationale: "No upstream lookup was performed.", producedAt: EXAMPLE_TIME,
  recordDigest: "sha256:a0d9d336f5eb6585903b553af8a069241b857f960dc30047cd960249a7c41d37",
};
const sampleVat = {
  schema: "vatproof.bundle/1", producedAt: EXAMPLE_TIME, recordCount: 1,
  bundleDigest: "sha256:85ad6434610c9afa467c5d49c0af40bca6ac94ae773c63c7e7ce9b311fb40324", records: [sampleVatRecord],
};

export const evidenceWorkflows = [
  {id: "efile-pack", title: "eFile Pack", primaryLabel: "eFile actor result JSON",
    description: "Review a certificate-data report and the reported CSV artifact manifest.",
    source: "eFile Pack actor result and PackResult", example: sampleEfile, inspect: efileReport},
  {id: "en16931", title: "EN16931 Check", primaryLabel: "Invoice validation result JSON",
    description: "Read captured UBL or CII findings alongside the rule coverage recorded by the validator.",
    source: "EN16931 Check ValidationResult and coverage manifest", example: sampleInvoice, inspect: invoiceReport},
  {id: "regulatory-delta", title: "Regulatory Delta Report", primaryLabel: "Staged Rule Delta memo JSON",
    description: "Review the staged change memo and the profile areas recorded in it.",
    source: "Rule Delta ChangeMemo and compare result", example: sampleMemo, inspect: showDeltaMemo},
  {id: "vatproof", title: "VATProof Pack", primaryLabel: "VATProof bundle JSON",
    description: "Check record and bundle hashes locally and distinguish fixture observations from recorded lookups.",
    source: "VATProof EvidenceRecord and EvidenceBundle", example: sampleVat, inspect: vatBundle},
  {id: "regulatory-monitor", title: "Regulatory Change Monitor", primaryLabel: "First Rule Delta diff JSON",
    secondaryLabel: "Next Rule Delta diff JSON", secondExample: sampleNextDiff,
    description: "Check whether two recorded comparisons share the same boundary version and corpus digest.",
    source: "Rule Delta RuleSetDiff from and to corpus fingerprints", example: sampleFirstDiff, inspect: showDeltaMonitor},
  {id: "mcp-proof", title: "MCP Proof", primaryLabel: "MCP Proof report or receipt JSON",
    description: "Read recorded evaluation cases or a receipt summary without contacting an MCP server.",
    source: "MCP Proof EvaluationReport and wsc/receipt/1", example: sampleMcpProof, inspect: showMcpProof},
  {id: "rule-delta", title: "Rule Delta", primaryLabel: "Rule Delta diff JSON",
    description: "Read recorded change classes, impact tags, and field pointers across a versioned rule corpus.",
    source: "Rule Delta RuleSetDiff and RuleChange", example: sampleFirstDiff, inspect: showRuleDiff},
];
