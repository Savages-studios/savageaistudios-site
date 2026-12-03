import { inspectEvidence, MAX_REPORT_BYTES, workflows } from './workspaces.mjs';

const byId = id => document.getElementById(id);
const family = byId('family');
const form = byId('evidence-form');
const primary = byId('primary-json');
const secondary = byId('secondary-json');
const status = byId('workspace-status');
const error = byId('workspace-error');
const details = byId('result-details');
const submit = form.querySelector('button[type=submit]');
const download = byId('download');

let selected;
let receipt;
let revision = 0;
let workspaceGeneration = 0;
const pendingReads = new WeakMap();
const fileBytes = new WeakMap();

function resetResult(message = 'Add a report or load the example to begin.') {
  revision++;
  receipt = null;
  details.hidden = true;
  status.textContent = message;
  error.textContent = '';
  submit.removeAttribute('aria-disabled');
}

function resetFields() {
  workspaceGeneration++;
  for (const field of [primary, secondary]) {
    pendingReads.delete(field);
    fileBytes.delete(field);
  }
  primary.value = '';
  secondary.value = '';
  byId('primary-file').value = '';
  byId('secondary-file').value = '';
}

function pickWorkflow(id) {
  selected = workflows.find(workflow => workflow.id === id) ?? workflows[0];
  family.value = selected.id;
  byId('workflow-description').textContent = selected.description;
  byId('workflow-source').textContent = selected.source;
  byId('primary-label').textContent = selected.primaryLabel;
  byId('secondary-label').textContent = selected.secondaryLabel ?? 'Comparison report JSON';
  byId('secondary-fields').hidden = !selected.secondaryLabel;
  resetFields();
  resetResult();
}

function bindInput(field, input) {
  field.addEventListener('input', () => {
    pendingReads.delete(field);
    fileBytes.delete(field);
    input.value = '';
    resetResult('Inputs changed. Inspect the evidence to refresh the result.');
  });
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const generation = workspaceGeneration;
    const read = {};
    pendingReads.set(field, read);
    fileBytes.delete(field);
    field.value = '';
    resetResult('Reading the selected file.');
    try {
      if (file.size > MAX_REPORT_BYTES) throw new Error('The selected file exceeds 1 MiB.');
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (generation === workspaceGeneration && pendingReads.get(field) === read) {
        field.value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        fileBytes.set(field, bytes);
        resetResult('File loaded. Inspect the evidence to view the result.');
      }
    } catch (failure) {
      if (generation === workspaceGeneration && pendingReads.get(field) === read) {
        status.textContent = 'File could not be loaded.';
        error.textContent = failure.message;
      }
    } finally {
      if (pendingReads.get(field) === read) pendingReads.delete(field);
    }
  });
}

function appendText(parent, tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  parent.append(element);
  return element;
}

function showResult({ summary, checks, table }) {
  status.textContent = summary;
  const facts = byId('checks');
  facts.replaceChildren();
  for (const check of checks) {
    const entry = document.createElement('div');
    appendText(entry, 'dt', check.label);
    appendText(entry, 'dd', check.detail);
    facts.append(entry);
  }
  const region = byId('table-region');
  const columns = byId('table-columns');
  const rows = byId('table-rows');
  columns.replaceChildren();
  rows.replaceChildren();
  region.hidden = !table?.rows.length;
  if (table?.rows.length) {
    for (const name of table.columns) appendText(columns, 'th', name).scope = 'col';
    for (const record of table.rows) {
      const row = document.createElement('tr');
      for (const value of record) appendText(row, 'td', String(value ?? ''));
      rows.append(row);
    }
  }
  details.hidden = false;
}

for (const workflow of workflows) family.add(new Option(workflow.title, workflow.id));
pickWorkflow(new URL(location.href).searchParams.get('family'));
family.addEventListener('change', () => {
  pickWorkflow(family.value);
  const url = new URL(location.href);
  url.searchParams.set('family', selected.id);
  history.replaceState(null, '', url);
});
bindInput(primary, byId('primary-file'));
bindInput(secondary, byId('secondary-file'));

byId('sample').addEventListener('click', () => {
  resetFields();
  primary.value = JSON.stringify(selected.example, null, 2);
  if (selected.secondExample) secondary.value = JSON.stringify(selected.secondExample, null, 2);
  resetResult('Synthetic example loaded. Inspect it to view the result.');
});

form.addEventListener('reset', event => {
  event.preventDefault();
  resetFields();
  resetResult();
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.hasAttribute('aria-disabled')) return;
  resetResult('Inspecting evidence.');
  if (pendingReads.has(primary) || (selected.secondaryLabel && pendingReads.has(secondary))) {
    status.textContent = 'A file is still loading.';
    return;
  }
  const started = revision;
  submit.setAttribute('aria-disabled', 'true');
  try {
    const output = await inspectEvidence(selected, fileBytes.get(primary) ?? primary.value, fileBytes.get(secondary) ?? secondary.value);
    if (started !== revision) return;
    receipt = output.receipt;
    showResult(output.result);
  } catch (failure) {
    if (started !== revision) return;
    status.textContent = 'Evidence needs attention.';
    error.textContent = failure.message;
  } finally {
    if (started === revision) submit.removeAttribute('aria-disabled');
  }
});

download.addEventListener('click', () => {
  if (!receipt) return;
  const file = new Blob([JSON.stringify(receipt, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = receipt.family + '-local-review.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status.textContent = 'Local review receipt downloaded.';
});

byId('workspace-fallback').hidden = true;
byId('workspace').hidden = false;
