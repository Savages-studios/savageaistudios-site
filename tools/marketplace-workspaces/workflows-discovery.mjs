const PREVIEW_ROWS = 60;
const MAX_ITEMS = 10000;

function record(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be an object.');
  }
  return value;
}

function list(value, label, limit = MAX_ITEMS) {
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error(label + ' must be an array with at most ' + limit + ' entries.');
  }
  return value;
}

function text(value, label, limit = 300) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(label + ' must be text of at most ' + limit + ' characters.');
  }
  return value;
}

function count(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(label + ' must be a nonnegative whole number.');
  }
  return value;
}

function flag(value, label) {
  if (typeof value !== 'boolean') throw new Error(label + ' must be true or false.');
  return value;
}

function choice(value, allowed, label) {
  if (!allowed.includes(value)) throw new Error(label + ' has an unsupported value.');
  return value;
}

function envelope(value, field) {
  const input = record(value, 'Report');
  return Object.hasOwn(input, field) ? input : record(input.data, 'Report data');
}

function display(summary, checks, columns, rows) {
  const visible = rows.slice(0, PREVIEW_ROWS);
  if (visible.length < rows.length) {
    checks.push({ label: 'Preview size', detail: 'Showing ' + visible.length + ' of ' + rows.length + ' rows.' });
  }
  return { summary, checks, table: { columns, rows: visible } };
}

const feedExample = {
  dialect: 'google',
  summary: { rows: 2, accepted: 1, rejected: 1, errors: 1, warnings: 0, duplicateIds: [], missingRequiredColumns: [] },
  rows: [
    { rowIndex: 1, sourceLine: 2, itemId: 'SAMPLE-101', accepted: true, errorCount: 0, warningCount: 0, issues: [] },
    {
      rowIndex: 2, sourceLine: 3, itemId: 'SAMPLE-102', accepted: false, errorCount: 1, warningCount: 0,
      issues: [{ ruleId: 'AVAILABILITY_DATE_REQUIRED', field: 'availability_date', severity: 'error' }],
    },
  ],
};

function inspectFeed(value) {
  const actorResult = value?.data?.schema === 'agentshelf/actor-result/1' ? value.data.result : value;
  const data = envelope(actorResult, 'rows');
  const dialect = choice(data.dialect, ['openai', 'google'], 'Feed dialect');
  const totals = record(data.summary, 'Feed summary');
  const rows = list(data.rows, 'Feed row results');
  let accepted = 0;
  const preview = rows.map(entry => {
    const row = record(entry, 'Feed row');
    const issues = list(row.issues, 'Row issues', 1000).map(issue => {
      record(issue, 'Feed issue');
      return text(issue.ruleId, 'Rule ID', 100) + ' · ' + text(issue.field, 'Rule field', 100);
    });
    if (flag(row.accepted, 'Row accepted')) accepted += 1;
    return [count(row.rowIndex, 'Feed row index'), row.itemId ? text(row.itemId, 'Item ID', 250) : 'Missing ID',
      row.accepted ? 'Accepted in report' : 'Rejected in report', count(row.errorCount, 'Row errors'),
      count(row.warningCount, 'Row warnings'), issues.slice(0, 4).join(', ') || 'None recorded'];
  });
  const rejected = rows.length - accepted;
  if (totals.rows !== rows.length || totals.accepted !== accepted || totals.rejected !== rejected) {
    throw new Error('Feed summary does not match the supplied row results.');
  }
  return display(
    rejected + ' of ' + rows.length + ' ' + dialect + ' feed rows rejected by the report.',
    [
      { label: 'Duplicate IDs', detail: String(list(totals.duplicateIds, 'Duplicate IDs').length) },
      { label: 'Missing required columns', detail: list(totals.missingRequiredColumns, 'Missing columns', 250)
        .slice(0, 12).map(value => text(value, 'Column name', 100)).join(', ') || 'None reported' },
      { label: 'Scope', detail: 'This is a review of the imported findings. Merchant configuration and platform acceptance require separate evidence.' },
    ],
    ['Row', 'Item', 'Report outcome', 'Errors', 'Warnings', 'Up to four rule and field pairs'],
    preview,
  );
}

const pageUrl = 'https://example.test/store';
const engine = { name: 'jsdom', axeVersion: '4.10.3', profile: 'wcag2aa', tags: ['wcag2a', 'wcag2aa'], disabledRules: [] };
const axeIssue = {
  issueId: 'sha256:08952283d107b7327fd7962ff8087af7a7a3005d0105fbc17e2139d7cf0edb1d',
  url: pageUrl, ruleId: 'image-alt', impact: 'critical', type: 'violation', target: '#product-image',
};
function sweepExample(issues) {
  return {
    engine, summary: { pagesRequested: 1, pagesAudited: 1, pagesFailed: 0, totalViolations: issues.length, totalIncomplete: 0 },
    pages: [{ url: pageUrl, engine: engine.name, engineVersion: engine.axeVersion, ok: true, issues }],
  };
}

function sweep(value) {
  const data = envelope(value, 'pages');
  const engine = record(data.engine, 'Sweep engine');
  const scope = JSON.stringify([
    text(engine.name, 'Engine'),
    text(engine.axeVersion, 'Axe version'),
    text(engine.profile, 'Rule profile'),
    list(engine.tags, 'Profile tags', 100).map(value => text(value, 'Rule tag')).sort(),
    list(engine.disabledRules, 'Disabled rules', 100).map(value => text(value, 'Rule ID')).sort(),
  ]);
  const pages = new Map();
  const issues = new Map();
  for (const entry of list(data.pages, 'Sweep pages', 500)) {
    const page = record(entry, 'Page report');
    const url = text(page.url, 'Page URL', 2000);
    if (pages.has(url)) throw new Error('The sweep contains duplicate page URLs.');
    pages.set(url, flag(page.ok, 'Page success'));
    for (const entry of list(page.issues, 'Page issues')) {
      const issue = record(entry, 'Accessibility issue');
      const id = text(issue.issueId, 'Issue ID', 90);
      if (!/^sha256:[a-f0-9]{64}$/.test(id) || issues.has(id) || !page.ok || issue.url !== url) {
        throw new Error('The sweep contains an invalid, duplicate, or out-of-scope issue ID.');
      }
      if (issues.size >= MAX_ITEMS) throw new Error('The sweep has too many issues for this review.');
      issues.set(id, {
        url, rule: text(issue.ruleId, 'Rule ID', 100),
        impact: choice(issue.impact, ['critical', 'serious', 'moderate', 'minor', 'unknown'], 'Issue severity'),
        type: choice(issue.type, ['violation', 'incomplete'], 'Issue type'),
        target: text(issue.target, 'Element target', 1000),
      });
    }
  }
  return { pages, issues, scope };
}

function inspectSweep(value, second) {
  const baseline = sweep(value);
  const current = second == null ? baseline : sweep(second);
  if (baseline.scope !== current.scope) throw new Error('Compare sweeps with the same engine, axe version, and rule profile.');
  const audited = [...current.pages.values()].filter(Boolean).length;
  const preview = [];
  const row = (state, issue) => [state, issue.type, issue.impact, issue.rule, issue.url, issue.target];
  if (second != null) {
    for (const [id, issue] of baseline.issues) {
      if (current.issues.has(id)) continue;
      const state = current.pages.get(issue.url) === true ? 'Absent from rescan' : 'Page not re-audited';
      preview.push(row(state, issue));
    }
  }
  for (const [id, issue] of current.issues) {
    let state = 'Reported';
    if (second != null) {
      if (baseline.issues.has(id)) state = 'Still reported';
      else state = baseline.pages.get(issue.url) === true ? 'New in rescan' : 'Outside audited baseline';
    }
    preview.push(row(state, issue));
  }
  return display(
    current.issues.size + ' reported ' + (current.issues.size === 1 ? 'finding' : 'findings') +
      ' across ' + audited + ' audited ' + (audited === 1 ? 'page.' : 'pages.'),
    [
      { label: 'Page failures', detail: String(current.pages.size - audited) },
      { label: 'Mode', detail: second == null ? 'One captured report' : 'Matched report settings. Comparison uses recorded issue IDs.' },
      { label: 'Scope', detail: 'Automated findings need human review. Absence from a rescan does not establish accessibility conformance.' },
    ],
    ['State', 'Kind', 'Impact', 'Rule', 'Page', 'Target'],
    preview,
  );
}

const exampleEmptyEntity = (entityId) => ({
  entityId, observationCount: 0, coverageRate: 0, observedIndex: null, overallIndex: null,
  signals: [{ code: 'NO_OBSERVATIONS', severity: 'high', message: 'No observations were supplied.', action: 'Collect receipt-backed observations.' }],
});
const evaluationExample = {
  schema: 'dominance-lens/evaluation/1', product: 'dominance-lens', version: '0.1.0',
  plan: { tasks: 50, replicates: 5, entities: 12, expectedObservations: 3000 },
  dataQuality: { valid: true, errors: [], duplicateGrainCount: 0 },
  entities: [
    { entityId: 'sample-candidate', observationCount: 1, coverageRate: 0.004, observedIndex: 60, overallIndex: null,
      signals: [{ code: 'INCOMPLETE_COVERAGE', severity: 'high', message: 'Some planned observations are missing.', action: 'Collect missing observations.' }] },
    exampleEmptyEntity('sample-baseline'),
    ...Array.from({ length: 10 }, (_, index) => exampleEmptyEntity('sample-peer-' + (index + 1))),
  ],
  comparison: {
    dominanceClaimable: false, frontier: [],
    breakthroughs: [{
      id: 'sample-review', label: 'Improve receipt recovery', priority: 'explore', status: 'hypothesis-only',
      experiment: 'Replay a fixed set of interrupted handoffs.', falsifier: 'Recovery time fails to improve.',
    }],
  },
};

function sampledRate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('Coverage rate must be between zero and one.');
  }
  return (value * 100).toFixed(1) + '%';
}

function index(value) {
  if (value === null) return 'Unavailable';
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Evaluation index must be finite or null.');
  return value;
}

function evaluation(value) {
  const data = envelope(value, 'comparison');
  choice(data.schema, ['dominance-lens/evaluation/1'], 'Evaluation schema');
  const quality = record(data.dataQuality, 'Evaluation data quality');
  const plan = record(data.plan, 'Evaluation plan');
  const expected = count(plan.expectedObservations, 'Expected observations');
  const comparison = record(data.comparison, 'Evaluation comparison');
  const entities = list(data.entities, 'Evaluated entities', 250);
  if (entities.length !== count(plan.entities, 'Planned entities') ||
      expected !== count(plan.tasks, 'Planned tasks') * count(plan.replicates, 'Planned replicates') * entities.length) {
    throw new Error('The observation plan does not match the supplied entities.');
  }
  const errors = list(quality.errors, 'Data-quality errors');
  const valid = flag(quality.valid, 'Data-quality status');
  if (valid !== (errors.length === 0)) throw new Error('The data-quality status does not match the supplied errors.');
  const total = entities.reduce((sum, entity) => sum + count(record(entity, 'Evaluation entity').observationCount, 'Entity observations'), 0);
  return { quality, comparison, entities, expected, total };
}

function inspectDominanceAudit(value) {
  const report = evaluation(value);
  const claim = flag(report.comparison.dominanceClaimable, 'Report claim flag');
  const preview = report.entities.map(entity => [
    text(entity.entityId, 'Entity name', 250), entity.observationCount, sampledRate(entity.coverageRate),
    index(entity.observedIndex), index(entity.overallIndex),
  ]);
  return display(
    report.total + ' recorded observations against ' + report.expected + ' expected.',
    [
      { label: 'Data quality recorded by engine', detail: report.quality.valid ? 'Valid' : 'Errors reported' },
      { label: 'Duplicate observations', detail: String(count(report.quality.duplicateGrainCount, 'Duplicate observations')) },
      { label: 'Comparison flag in supplied report', detail: claim ? 'Claimable according to the report. Verify underlying receipts.' : 'A dominance claim is not supported by the report.' },
    ],
    ['Entity', 'Observations', 'Coverage', 'Observed index', 'Overall index'],
    preview,
  );
}

function inspectDominanceLens(value) {
  const report = evaluation(value);
  const hypotheses = list(report.comparison.breakthroughs, 'Experiment hypotheses', 500);
  const preview = hypotheses.map(value => {
    const row = record(value, 'Experiment hypothesis');
    return [text(row.label, 'Hypothesis label'), choice(row.status, ['hypothesis-only', 'candidate'], 'Hypothesis status'),
      choice(row.priority, ['explore', 'high', 'breakthrough'], 'Hypothesis priority'),
      text(row.experiment, 'Proposed experiment', 1600), text(row.falsifier, 'Falsifier', 1600)];
  });
  return display(
    hypotheses.length + ' experiment ' + (hypotheses.length === 1 ? 'hypothesis' : 'hypotheses') + ' in the supplied evaluation report.',
    [
      { label: 'Observation coverage', detail: report.total + ' of ' + report.expected + ' observations recorded' },
      { label: 'Scope', detail: 'The experiment status describes a hypothesis or candidate. Results require the corresponding measured evidence.' },
    ],
    ['Hypothesis', 'Status', 'Priority', 'Experiment to run', 'Evidence that would falsify it'],
    preview,
  );
}

const conformanceExample = {
  generatedAt: '2026-12-02T00:00:00Z',
  totals: { profilesRun: 2, receiptsIssued: 1, fullScope: 1, partialScope: 1 },
  results: [
    { id: 'fixture-time', scope: 'full', status: 'receipt-issued', outcome: 'completed-all-cases-passed',
      metrics: { casesTotal: 2, casesPassed: 2, casesFailed: 0, casesErrored: 0 } },
    { id: 'fixture-local', scope: 'partial', status: 'runner-error' },
  ],
  notAttempted: [{ id: 'fixture-resource', reason: 'Outside fixture scope' }],
};

function inspectConformance(value) {
  const data = envelope(value, 'results');
  const totals = record(data.totals, 'Conformance totals');
  const results = list(data.results, 'Profile results', 500);
  let receipts = 0;
  let full = 0;
  const preview = results.map(value => {
    const row = record(value, 'Profile result');
    const scope = choice(row.scope, ['full', 'partial'], 'Profile scope');
    const status = choice(row.status, ['receipt-issued', 'unsigned', 'runner-error'], 'Runner status');
    if (scope === 'full') full += 1;
    if (status === 'receipt-issued') receipts += 1;
    let counts = 'Unavailable';
    if (row.metrics !== undefined) {
      const metrics = record(row.metrics, 'Case metrics');
      const cases = count(metrics.casesTotal, 'Total cases');
      const passed = count(metrics.casesPassed, 'Passed cases');
      const failed = count(metrics.casesFailed, 'Failed cases');
      const errored = count(metrics.casesErrored, 'Errored cases');
      if (cases !== passed + failed + errored) throw new Error('Case metrics do not match the total.');
      counts = passed + ' pass, ' + failed + ' fail, ' + errored + ' error';
    }
    return [text(row.id, 'Profile ID'), scope, status, row.outcome ? text(row.outcome, 'Profile outcome') : 'Unavailable', counts];
  });
  if (totals.profilesRun !== results.length || totals.receiptsIssued !== receipts ||
      totals.fullScope !== full || totals.partialScope !== results.length - full) {
    throw new Error('Conformance totals do not match the supplied profiles.');
  }
  return display(
    results.length + (results.length === 1 ? ' profile' : ' profiles') +
      ' recorded, with ' + receipts + ' reported ' + (receipts === 1 ? 'receipt.' : 'receipts.'),
    [
      { label: 'Coverage', detail: full + ' full scope, ' + (results.length - full) + ' partial scope' },
      { label: 'Profiles not attempted', detail: String(list(data.notAttempted, 'Excluded profiles', 500).length) },
      { label: 'Scope', detail: 'Reviews recorded deterministic evaluations. Signature verification and broader conformance require separate evidence.' },
    ],
    ['Profile', 'Scope', 'Runner status', 'Recorded outcome', 'Case counts'],
    preview,
  );
}

const diffExample = {
  schema: 'tooldiff/diff/1',
  summary: { toolsBefore: 2, toolsAfter: 2, breaking: 1, additive: 1, neutral: 0, hasBreakingChanges: true },
  changes: [
    { kind: 'tool.removed', impact: 'breaking', tool: 'old_export', path: '/', message: 'The tool was removed.' },
    { kind: 'tool.added', impact: 'additive', tool: 'summarize', path: '/', message: 'The tool was added.' },
  ],
};

function inspectToolDiff(value) {
  const actorDiff = value?.data?.schema === 'tooldiff/actor-result/1' ? value.data.diff : value;
  const data = envelope(actorDiff, 'changes');
  choice(data.schema, ['tooldiff/diff/1'], 'Diff schema');
  const totals = record(data.summary, 'Diff summary');
  const impacts = { breaking: 0, additive: 0, neutral: 0 };
  const preview = list(data.changes, 'Tool changes').map(value => {
    const row = record(value, 'Tool change');
    choice(row.impact, ['breaking', 'additive', 'neutral'], 'Change impact');
    impacts[row.impact] += 1;
    return [row.impact, text(row.tool, 'Tool name'), text(row.path, 'Schema location', 2000), text(row.message, 'Change message', 1600)];
  });
  if (Object.keys(impacts).some(key => impacts[key] !== totals[key]) ||
      flag(totals.hasBreakingChanges, 'Breaking change gate') !== (impacts.breaking > 0)) {
    throw new Error('Diff summary does not match the supplied changes.');
  }
  return display(
    impacts.breaking + ' breaking, ' + impacts.additive + ' additive, and ' + impacts.neutral + ' neutral changes.',
    [
      { label: 'Tools in compared snapshots', detail: count(totals.toolsBefore, 'Before tools') + ' before, ' + count(totals.toolsAfter, 'After tools') + ' after' },
      { label: 'Scope', detail: 'Shows the impact assigned by the imported ToolDiff report. A report compares the two captured snapshots.' },
    ],
    ['Impact', 'Tool', 'Schema path', 'Reported change'],
    preview,
  );
}

export const discoveryWorkflows = [
  {
    id: 'agentshelf', title: 'AgentShelf Feed Audit',
    description: 'Review an exported feed validation report and locate rejected rows by rule and field.',
    source: 'AgentShelf products/agentshelf/src/index.ts · ValidateResult',
    primaryLabel: 'AgentShelf validation report JSON', example: feedExample, inspect: inspectFeed,
  },
  {
    id: 'axesweep', title: 'AxeSweep Audit and Rescan',
    description: 'Review recorded accessibility findings. Add a second sweep to compare the pages covered in both.',
    source: 'AxeSweep products/axesweep/src/index.ts and src/report.ts · SweepResult and issue IDs',
    primaryLabel: 'AxeSweep audit report JSON', example: sweepExample([axeIssue]),
    secondaryLabel: 'AxeSweep rescan report JSON (optional)', secondExample: sweepExample([]), inspect: inspectSweep,
  },
  {
    id: 'competitive-dominance', title: 'Competitive Dominance Audit',
    description: 'Inspect planned versus reported observations, incomplete coverage, and the recorded comparison flag.',
    source: 'Dominance Lens products/dominance-lens/src/index.ts · EvaluationReport',
    primaryLabel: 'Dominance Lens evaluation report JSON', example: evaluationExample, inspect: inspectDominanceAudit,
  },
  {
    id: 'dominance-lens', title: 'Dominance Lens',
    description: 'Review upgrade hypotheses and the experiments and falsifiers recorded for each.',
    source: 'Dominance Lens products/dominance-lens/src/index.ts · EvaluationReport.comparison.breakthroughs',
    primaryLabel: 'Dominance Lens evaluation report JSON', example: evaluationExample, inspect: inspectDominanceLens,
  },
  {
    id: 'mcp-conformance', title: 'MCP Conformance Audit',
    description: 'Read a captured runner summary and distinguish full, partial, and unattempted profiles.',
    source: 'MCP Proof products/mcp-proof/src/conformance.ts · ConformanceSummary',
    primaryLabel: 'MCP Proof conformance summary JSON', example: conformanceExample, inspect: inspectConformance,
  },
  {
    id: 'tooldiff', title: 'ToolDiff',
    description: 'Read reported tool schema changes and locate breaking changes by tool and schema path.',
    source: 'ToolDiff products/tooldiff/src/diff.ts · tooldiff/diff/1',
    primaryLabel: 'ToolDiff comparison report JSON', example: diffExample, inspect: inspectToolDiff,
  },
];
