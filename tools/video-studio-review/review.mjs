import { ASPECTS, inspectMaster, prepareBrief, readBrief, recordReview } from './contract.mjs';

const byId = id => document.getElementById(id);
const briefForm = byId('brief-form');
const briefImport = byId('brief-file');
const masterForm = byId('master-form');
const reviewForm = byId('review-form');
const preview = byId('master-preview');
const briefFields = byId('brief-fields');
const masterFields = byId('master-fields');
const prepareButton = byId('prepare-brief');
const checkButton = byId('check-master');
const decision = byId('decision');
const readyOption = decision.querySelector('[value="ready-for-operator"]');

let currentBrief = null;
let currentHandoff = null;
let currentPreviewUrl = null;
let briefRevision = 0;
let handoffRevision = 0;

function status(id, message, failed = false) {
  const element = byId(id);
  element.textContent = message;
  element.toggleAttribute('data-error', failed);
}

function clearHandoff() {
  handoffRevision++;
  currentHandoff = null;
  byId('master-result').hidden = true;
  reviewForm.hidden = true;
  reviewForm.reset();
  status('review-status', '');
  status('preview-status', '');
  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = null;
    preview.removeAttribute('src');
    preview.load();
  }
  checkButton.disabled = !currentBrief;
}

function clearBrief() {
  briefRevision++;
  currentBrief = null;
  byId('brief-result').hidden = true;
  status('brief-status', '');
  status('master-status', 'Prepare a brief to unlock handoff verification.');
  status('preview-status', '');
  masterFields.disabled = true;
  clearHandoff();
}

function setBrief(brief, message) {
  currentBrief = brief;
  byId('brief-id').textContent = brief.briefId;
  byId('brief-caption').textContent = brief.caption;
  byId('brief-result').hidden = false;
  masterFields.disabled = false;
  checkButton.disabled = false;
  status('brief-status', message);
  status('master-status', 'Choose the production entry, receipt, and MP4 for this brief.');
}

function populate(input) {
  for (const name of ['title', 'hook', 'platform', 'aspectRatio', 'durationSeconds', 'caption', 'proofClaim']) {
    briefForm.elements.namedItem(name).value = input[name] ?? '';
  }
  for (const name of ['proofRefs', 'sceneBeats']) {
    briefForm.elements.namedItem(name).value = (input[name] ?? []).join('\n');
  }
}

function lines(value) {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function downloadJson(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

briefFields.disabled = false;
prepareButton.disabled = false;
briefImport.disabled = false;
byId('load-example').disabled = false;

byId('load-example').addEventListener('click', () => {
  clearBrief();
  briefImport.value = '';
  populate({
    title: 'Desk lamp launch',
    hook: 'Open on the light switching from a tight pool to a wider desk wash.',
    platform: 'youtube',
    aspectRatio: '9:16',
    durationSeconds: 3,
    sceneBeats: [
      'Show the light over an open notebook.',
      'Change the angle to reveal the dimmer.',
      'End on the lamp silhouette.'
    ]
  });
  status('brief-status', 'Example filled. Prepare the brief to generate its ID.');
});

briefForm.addEventListener('input', clearBrief);
byId('platform').addEventListener('change', event => {
  byId('aspect').value = ASPECTS[event.target.value];
});

briefForm.addEventListener('submit', async event => {
  event.preventDefault();
  clearBrief();
  const revision = briefRevision;
  const form = Object.fromEntries(new FormData(briefForm));
  try {
    const brief = await prepareBrief({
      ...form,
      durationSeconds: byId('duration').valueAsNumber,
      sceneBeats: lines(form.sceneBeats),
      proofRefs: lines(form.proofRefs)
    });
    if (revision === briefRevision) setBrief(brief, 'Brief prepared. Download the JSON to keep it.');
  } catch (error) {
    if (revision === briefRevision) status('brief-status', error.message, true);
  }
});

briefImport.addEventListener('change', async () => {
  const file = briefImport.files[0];
  if (!file) return;
  clearBrief();
  const revision = briefRevision;
  try {
    const brief = await readBrief(file);
    if (revision !== briefRevision) return;
    populate(brief.input);
    setBrief(brief, 'Saved brief reopened. Its handoff files can now be checked.');
  } catch (error) {
    if (revision === briefRevision) status('brief-status', error.message, true);
  } finally {
    if (revision === briefRevision) briefImport.value = '';
  }
});

byId('download-brief').addEventListener('click', () => {
  if (currentBrief) downloadJson(currentBrief.briefId + '.json', currentBrief.input);
});

masterForm.addEventListener('change', () => {
  clearHandoff();
  if (currentBrief) status('master-status', 'Files changed. Run verification before reviewing.');
});

masterForm.addEventListener('submit', async event => {
  event.preventDefault();
  clearHandoff();
  const revision = handoffRevision;
  const clip = byId('clip-file').files[0];
  checkButton.disabled = true;
  status('master-status', 'Checking brief, receipt and master hashes…');
  try {
    const handoff = await inspectMaster(currentBrief, byId('entry-file').files[0], byId('battery-file').files[0], clip);
    if (revision !== handoffRevision) return;
    currentHandoff = handoff;
    byId('master-provider').textContent = handoff.provider;
    byId('master-battery').textContent = handoff.batteryStatus + ' / audio ' + handoff.audioStatus;
    const measured = Number.isFinite(handoff.measuredSeconds) ? handoff.measuredSeconds + ' seconds' : 'unmeasured';
    byId('master-duration').textContent = handoff.requestedSeconds + ' seconds requested / ' + measured + ' measured';
    byId('master-digest').textContent = handoff.clipSha256;
    byId('master-result').hidden = false;
    reviewForm.hidden = false;
    readyOption.disabled = true;
    currentPreviewUrl = URL.createObjectURL(clip);
    preview.src = currentPreviewUrl;
    status('master-status', handoff.reviewable
      ? 'The master matches the brief and receipts. Preview it before recording a disposition.'
      : 'The files match. This renderer is outside the production review path, so you can only request a revision.');
    status('preview-status', 'Opening the selected video in this browser…');
  } catch (error) {
    if (revision === handoffRevision) status('master-status', error.message, true);
  } finally {
    if (revision === handoffRevision) checkButton.disabled = false;
  }
});

preview.addEventListener('loadedmetadata', () => {
  if (!currentHandoff || preview.currentSrc !== currentPreviewUrl) return;
  if (preview.videoWidth <= 0 || !Number.isFinite(preview.duration) || preview.duration <= 0) {
    status('preview-status', 'The selected media has no playable video stream in this browser.', true);
    return;
  }
  readyOption.disabled = !currentHandoff.reviewable;
  status('preview-status', 'Video loaded. Review the local preview before recording a disposition.');
});

preview.addEventListener('error', () => {
  if (!currentHandoff || preview.currentSrc !== currentPreviewUrl) return;
  readyOption.disabled = true;
  if (decision.value === 'ready-for-operator') decision.value = 'revision-requested';
  status('preview-status', 'This browser cannot open the verified master. You can request a revision.', true);
});

reviewForm.addEventListener('submit', event => {
  event.preventDefault();
  try {
    if (decision.value === 'ready-for-operator' && readyOption.disabled) {
      throw new Error('Open a supported video preview before marking it ready.');
    }
    const record = recordReview(currentHandoff, decision.value, byId('review-notes').value);
    downloadJson(record.briefId + '-review.json', record);
    status('review-status', 'Local review record downloaded.');
  } catch (error) {
    status('review-status', error.message, true);
  }
});
