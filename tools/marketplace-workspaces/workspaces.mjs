import { discoveryWorkflows } from './workflows-discovery.mjs';
import { evidenceWorkflows } from './workflows-evidence.mjs';

export const workflows = [...discoveryWorkflows, ...evidenceWorkflows];
export const MAX_REPORT_BYTES = 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function readReport(input, label) {
  const uploaded = input instanceof Uint8Array;
  if (!uploaded && (typeof input !== 'string' || !input.trim())) throw new Error('Add ' + label + ' to continue.');
  if ((uploaded ? input.byteLength : input.length) > MAX_REPORT_BYTES) throw new Error(label + ' exceeds 1 MiB.');
  const bytes = uploaded ? input : encoder.encode(input);
  if (bytes.byteLength > MAX_REPORT_BYTES) throw new Error(label + ' exceeds 1 MiB.');
  let report;
  try {
    report = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error(label + ' must be valid UTF-8 JSON.');
  }
  if (report === null || typeof report !== 'object') throw new Error(label + ' must contain a JSON object or array.');
  return { report, bytes, source: uploaded ? 'file-bytes' : 'entered-text' };
}

async function digest(bytes) {
  if (!globalThis.crypto?.subtle) throw new Error('Open this workspace on HTTPS or localhost to calculate input digests.');
  const data = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(data), octet => octet.toString(16).padStart(2, '0')).join('');
}

export async function inspectEvidence(workflow, raw, secondRaw) {
  const primary = readReport(raw, workflow.primaryLabel);
  const hasSecond = secondRaw instanceof Uint8Array || (typeof secondRaw === 'string' && secondRaw.trim());
  const secondary = workflow.secondaryLabel && hasSecond ? readReport(secondRaw, workflow.secondaryLabel) : null;
  const result = await workflow.inspect(primary.report, secondary?.report);
  const inputs = [];
  for (const input of [primary, secondary]) {
    if (input) inputs.push({ role: input === primary ? 'primary' : 'comparison', bytes: input.bytes.length, source: input.source, sha256: await digest(input.bytes) });
  }
  return {
    result,
    receipt: {
      schema: 'savage.marketplace-local-evidence-review.v1',
      scope: 'local-report-review',
      family: workflow.id,
      inputs,
    },
  };
}
