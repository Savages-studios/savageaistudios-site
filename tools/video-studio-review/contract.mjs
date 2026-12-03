export const BRIEF_SCHEMA = 'savage.video-production-brief.v1';
const ENTRY_SCHEMA = 'savage.video-studio.production-entry.v1';
const BATTERY_SCHEMA = 'savage.video-studio.battery-receipt.v1';
const REVIEW_SCHEMA = 'savage.video-studio.local-review.v1';
const DIGEST = /^[0-9a-f]{64}$/;
export const JSON_LIMIT = 512 * 1024;
export const VIDEO_LIMIT = 128 * 1024 * 1024;

export const ASPECTS = Object.freeze({
  youtube: '9:16',
  instagram: '9:16',
  x: '9:16',
  reddit: '16:9',
  linkedin: '4:5'
});

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be a JSON object.');
  }
  return value;
}

function field(value, label, maxLength, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string') throw new Error(label + ' must be text.');
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error('Enter ' + label + '.');
  if (trimmed.length > maxLength) throw new Error(label + ' must be at most ' + maxLength + ' characters.');
  return trimmed;
}

function list(value, label, maxLength) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 24) {
    throw new Error(label + ' must be a list of at most 24 entries.');
  }
  return value.map(item => field(item, 'a ' + label + ' entry', maxLength, true));
}

// Keep JS JSON serialization and sorted keys in step with the Studio brief and ledger.
function canonical(value, depth = 0) {
  if (depth > 24) throw new Error('JSON exceeds the supported nesting depth.');
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}';
  }
  return JSON.stringify(value);
}

async function sha256(bytes) {
  if (!globalThis.crypto?.subtle) throw new Error('Open the workspace on HTTPS or localhost to use SHA-256.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function hashText(text) {
  return sha256(new TextEncoder().encode(text));
}

function parseObject(text, label) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(label + ' is not valid JSON.');
  }
  return requireObject(parsed, label);
}

export async function prepareBrief(values) {
  requireObject(values, 'Production brief');
  if (values.schemaVersion != null && values.schemaVersion !== BRIEF_SCHEMA) {
    throw new Error('Choose a v1 Studio production brief.');
  }
  const allowedKeys = new Set([
    'schemaVersion', 'title', 'hook', 'platform', 'aspectRatio', 'durationSeconds',
    'enginePreference', 'caption', 'proofRefs', 'sceneBeats', 'proofClaim', 'overmindStinger'
  ]);
  if (Object.keys(values).some(key => !allowedKeys.has(key)) ||
      (values.enginePreference != null && values.enginePreference !== 'auto') ||
      (values.overmindStinger != null && values.overmindStinger !== false)) {
    throw new Error('This workspace opens buyer briefs. Use the Studio pipeline for operator settings and compiled records.');
  }

  const title = field(values.title, 'a project title', 100, true);
  const hook = field(values.hook, 'a first-shot hook', 400, true);
  const platform = values.platform ?? 'youtube';
  if (!Object.hasOwn(ASPECTS, platform)) throw new Error('Choose a supported platform.');
  const aspectRatio = values.aspectRatio ?? ASPECTS[platform];
  if (!['9:16', '16:9', '4:5'].includes(aspectRatio)) throw new Error('Choose a supported aspect ratio.');
  const durationSeconds = values.durationSeconds ?? 30;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Enter a duration greater than zero.');
  }

  const caption = field(values.caption, 'Caption', 1200);
  const proofClaim = field(values.proofClaim, 'Factual claim', 800);
  const proofRefs = list(values.proofRefs, 'evidence reference', 300);
  const sceneBeats = list(values.sceneBeats, 'scene beat', 500);
  const input = {
    schemaVersion: BRIEF_SCHEMA,
    title,
    hook,
    platform,
    aspectRatio,
    durationSeconds,
    enginePreference: 'auto',
    ...(caption ? { caption } : {}),
    proofRefs,
    sceneBeats,
    proofClaim,
    overmindStinger: false
  };

  const captionSource = caption ? 'author' : 'derived';
  const compiled = { ...input, caption: caption || title + '. ' + hook, captionSource };
  const sha = await hashText(canonical(compiled));
  const briefId = 'brief-' + (await hashText(sha)).slice(0, 12);
  const jobId = 'render-master-' + (await hashText('production:' + briefId)).slice(0, 12);
  return { input, briefId, jobId, sha256: sha, caption: compiled.caption, captionSource };
}

export async function readBrief(file) {
  const { text } = await readJsonFile(file, 'Production brief');
  return prepareBrief(parseObject(text, 'Production brief'));
}

async function readJsonFile(file, label) {
  if (!file || file.size <= 0) throw new Error('Choose the ' + label.toLowerCase() + ' file.');
  if (file.size > JSON_LIMIT) throw new Error(label + ' exceeds the 512 KiB browser limit.');
  const bytes = await file.arrayBuffer();
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes };
  } catch {
    throw new Error(label + ' must use UTF-8 encoding.');
  }
}

export async function inspectMaster(brief, entryFile, batteryFile, clipFile) {
  if (!brief) throw new Error('Prepare or reopen the production brief first.');
  const [entryInput, batteryInput] = await Promise.all([
    readJsonFile(entryFile, 'Production entry'),
    readJsonFile(batteryFile, 'Battery receipt')
  ]);
  const production = parseObject(entryInput.text, 'Production entry');
  const entry = production.outcome === 'produced'
    ? requireObject(production.entry, 'Produced ledger entry')
    : production;
  const battery = parseObject(batteryInput.text, 'Battery receipt');
  if (entry.schemaVersion !== ENTRY_SCHEMA || entry.status !== 'produced') {
    throw new Error('Choose a produced Studio ledger entry or the produced result from the Studio CLI.');
  }
  if (battery.schemaVersion !== BATTERY_SCHEMA || battery.receiptClass !== 'standing-battery') {
    throw new Error('Choose the Studio standing-battery receipt.');
  }
  const { entryDigest, ...entryBody } = entry;
  if (typeof entryDigest !== 'string' || !DIGEST.test(entryDigest) ||
      await hashText(canonical(entryBody)) !== entryDigest) {
    throw new Error('Production entry digest does not match its contents.');
  }
  if (entry.jobId !== brief.jobId || battery.jobId !== brief.jobId ||
      entry.brief?.briefId !== brief.briefId || entry.trainingPair?.brief?.briefId !== brief.briefId ||
      entry.brief.sha256 !== brief.sha256 || entry.trainingPair.brief.sha256 !== brief.sha256) {
    throw new Error('The production entry and battery receipt must belong to the prepared brief.');
  }
  if (entry.trainingPair.caption?.text !== brief.caption ||
      entry.trainingPair.caption?.source !== brief.captionSource ||
      entry.trainingPair.caption?.sha256 !== await hashText(brief.caption)) {
    throw new Error('Caption evidence does not match the prepared brief.');
  }
  const batteryRef = entry.batteryReceipt;
  const batteryDigest = await sha256(batteryInput.bytes);
  if (batteryRef?.receiptClass !== 'standing-battery' ||
      batteryRef.receiptSha256 !== batteryDigest || batteryRef.batteryStatus !== battery.batteryStatus) {
    throw new Error('The battery receipt does not match the production entry.');
  }
  const expectedClip = entry.trainingPair?.clip;
  const integrity = battery.checks?.clipIntegrity;
  if (typeof expectedClip?.sha256 !== 'string' || !DIGEST.test(expectedClip.sha256) ||
      !Number.isSafeInteger(expectedClip.bytes) ||
      expectedClip.bytes <= 0 || integrity?.status !== 'measured' ||
      battery.clip?.bytes !== expectedClip.bytes || battery.clip?.sha256 !== expectedClip.sha256 ||
      integrity.bytes !== expectedClip.bytes || integrity.sha256 !== expectedClip.sha256) {
    throw new Error('The production and battery clip records disagree.');
  }
  if (!clipFile || !/\.mp4$/i.test(clipFile.name ?? '') || clipFile.size <= 0) {
    throw new Error('Choose the delivered MP4 file.');
  }
  if (clipFile.size > VIDEO_LIMIT) throw new Error('The MP4 exceeds the 128 MiB browser limit.');
  if (clipFile.size !== expectedClip.bytes || await sha256(await clipFile.arrayBuffer()) !== expectedClip.sha256) {
    throw new Error('The selected MP4 does not match the recorded video bytes.');
  }

  const provider = field(entry.render?.providerKey, 'a provider key', 80, true);
  const status = field(battery.batteryStatus, 'a battery status', 80, true);
  const audioStatus = field(battery.checks?.audioEssence?.status, 'an audio measurement status', 80, true);
  return {
    provider,
    batteryStatus: status,
    audioStatus,
    reviewable: provider === 'forgeRenderer',
    requestedSeconds: brief.input.durationSeconds,
    measuredSeconds: battery.checks?.containerProbe?.durationSeconds ?? null,
    briefId: brief.briefId,
    jobId: brief.jobId,
    briefSha256: brief.sha256,
    entryDigest,
    batterySha256: batteryDigest,
    clipSha256: expectedClip.sha256,
    clipBytes: expectedClip.bytes
  };
}

export function recordReview(handoff, decision, comment) {
  if (!handoff) throw new Error('Check the handoff files before recording a review.');
  if (!['ready-for-operator', 'revision-requested'].includes(decision)) {
    throw new Error('Choose a review disposition.');
  }
  if (!handoff.reviewable && decision === 'ready-for-operator') {
    throw new Error('Only a matching Forge production master can be marked ready for operator review.');
  }
  return {
    schemaVersion: REVIEW_SCHEMA,
    disposition: decision,
    scope: 'local-review-only',
    briefId: handoff.briefId,
    jobId: handoff.jobId,
    briefSha256: handoff.briefSha256,
    clipSha256: handoff.clipSha256,
    entryDigest: handoff.entryDigest,
    batterySha256: handoff.batterySha256,
    notes: field(comment, 'Review notes', 1600, decision === 'revision-requested')
  };
}
