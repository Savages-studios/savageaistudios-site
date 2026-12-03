import {demoReports} from './demo-reports.mjs';
import {compareReports, MAX_REPORT_BYTES, STAGES, verifyReport} from './report.mjs';

const byId = (id) => document.getElementById(id);
const inputs = {current: byId('current-file'), baseline: byId('baseline-file')};
const statuses = {current: byId('current-status'), baseline: byId('baseline-status')};
const tickets = {current: 0, baseline: 0};
const reports = {current: null, baseline: null};
const results = byId('results');
const filter = byId('queue-filter');
const search = byId('case-search');
const list = byId('case-list');
const comparison = byId('comparison');
const ARTIFACT_STATUS = {
  not_applicable: 'No sealed artifact expected at this stage',
  local_seal_byte_verified: 'Export records a locally verified seal',
  missing_or_invalid_private_artifact: 'Sealed artifact is missing or invalid',
};
let usingExample = false;

function describeAge(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours} hr ${minutes} min`;
}

function addText(parent, tag, text, className) {
  const child = document.createElement(tag);
  child.textContent = text;
  if (className) child.className = className;
  parent.append(child);
  return child;
}

function renderCase({row, before, change}) {
  const item = document.createElement('li');
  item.className = 'card';
  addText(item, 'h3', `Case ${row.caseId}`);
  addText(item, 'p', `${STAGES[row.stage][0]} · Journal sequence ${row.sequence}`);
  if (change) {
    const detail = before && before.stage !== row.stage ? ` from ${STAGES[before.stage][0]}` : '';
    addText(item, 'p', `${change}${detail}`);
  }
  if (change === 'Missing from current report') {
    addText(item, 'p', 'Last seen in the baseline. Check the export scope in the private workspace.');
    return item;
  }
  addText(item, 'p', row.overdue ? `Overdue · ${describeAge(row.secondsSinceLastRecordedAction)} at export` :
    `Age at export · ${describeAge(row.secondsSinceLastRecordedAction)}`);
  addText(item, 'p', ARTIFACT_STATUS[row.localArtifactStatus], row.blocker ? 'blocker' : '');
  addText(item, 'p', row.blocker ? 'Review the sealed artifact and its custody record in the private workspace.' :
    `Next local action · ${STAGES[row.stage][1]}`);
  const details = document.createElement('details');
  addText(details, 'summary', 'Journal head digest');
  addText(details, 'code', row.journalHead, 'digest');
  item.append(details);
  return item;
}

function render() {
  const current = reports.current;
  results.hidden = !current;
  list.replaceChildren();
  comparison.textContent = '';
  if (!current) {
    for (const target of ['case-count', 'overdue-count', 'blocked-count', 'report-digest', 'report-source', 'queue-summary']) {
      byId(target).textContent = '';
    }
    return;
  }

  byId('case-count').textContent = current.cases.length;
  byId('overdue-count').textContent = current.overdue;
  byId('blocked-count').textContent = current.blocked;
  byId('report-digest').textContent = current.contentSha256;
  const source = usingExample ? 'Synthetic example' : 'Imported snapshot';
  byId('report-source').textContent = `${source} · ${current.asOfUtc}`;
  let rows = current.cases.map((row) => ({row}));
  if (reports.baseline) {
    try {
      rows = compareReports(reports.baseline, current);
      const changed = rows.filter(({change}) => change !== 'Unchanged').length;
      comparison.textContent = `${changed} comparison ${changed === 1 ? 'change' : 'changes'} since ${reports.baseline.asOfUtc}.`;
    } catch (error) {
      comparison.textContent = error.message;
    }
  }

  const hasComparison = rows.some(({change}) => change !== undefined) ||
    Boolean(reports.baseline && reports.baseline.asOfUtc <= current.asOfUtc);
  filter.querySelector('[value="changes"]').disabled = !hasComparison;
  if (!hasComparison && filter.value === 'changes') filter.value = 'all';
  const prefix = search.value.trim().toLowerCase();
  const predicates = {
    all: () => true,
    attention: ({row}) => row.overdue || Boolean(row.blocker),
    blocked: ({row}) => Boolean(row.blocker),
    overdue: ({row}) => row.overdue,
    changes: ({change}) => change && change !== 'Unchanged',
  };
  const shown = rows.filter((entry) => entry.row.caseId.startsWith(prefix) &&
    (filter.value === 'changes' || entry.change !== 'Missing from current report') && predicates[filter.value](entry));
  byId('queue-summary').textContent = shown.length === 0
    ? 'No cases match these filters.'
    : `Showing ${shown.length} ${shown.length === 1 ? 'case' : 'cases'}.`;
  list.append(...shown.map(renderCase));
}

function reset(keepInput) {
  for (const name of Object.keys(inputs)) {
    tickets[name]++;
    if (name !== keepInput) inputs[name].value = '';
    statuses[name].textContent = '';
    reports[name] = null;
  }
  filter.value = 'all';
  search.value = '';
  usingExample = false;
  byId('workspace-status').textContent = '';
}

async function openFile(name) {
  const file = inputs[name].files[0];
  if (!file) return;
  if (usingExample) reset(name);
  const ticket = ++tickets[name];
  reports[name] = null;
  statuses[name].textContent = 'Checking report…';
  render();
  try {
    if (file.size > MAX_REPORT_BYTES) throw new Error('Select a JSON report up to 1 MiB.');
    const report = await verifyReport(await file.text());
    if (ticket !== tickets[name]) return;
    reports[name] = report;
    statuses[name].textContent = 'Report content checked.';
  } catch (error) {
    if (ticket !== tickets[name]) return;
    statuses[name].textContent = error.message;
    inputs[name].value = '';
  }
  render();
}

byId('load-demo').addEventListener('click', async () => {
  reset();
  usingExample = true;
  const {current, baseline} = tickets;
  byId('workspace-status').textContent = 'Checking synthetic example…';
  render();
  try {
    const checked = await Promise.all(
      ['current', 'baseline'].map((name) => verifyReport(JSON.stringify(demoReports[name]))),
    );
    if (current !== tickets.current || baseline !== tickets.baseline) return;
    [reports.current, reports.baseline] = checked;
    byId('workspace-status').textContent = 'Synthetic example loaded.';
  } catch {
    if (current !== tickets.current || baseline !== tickets.baseline) return;
    byId('workspace-status').textContent = 'The synthetic example could not be checked in this browser.';
  }
  render();
});

byId('clear').addEventListener('click', () => {
  reset();
  render();
  byId('workspace-status').textContent = 'Reports cleared.';
});
for (const [name, input] of Object.entries(inputs)) {
  input.addEventListener('change', () => openFile(name));
}
filter.addEventListener('change', render);
search.addEventListener('input', render);
byId('workspace').hidden = false;
