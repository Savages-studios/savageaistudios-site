import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  BRIEF_SCHEMA, inspectMaster, prepareBrief, readBrief, recordReview
} from '../tools/video-studio-review/contract.mjs';

const input = {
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
};

const digest = content => createHash('sha256').update(content).digest('hex');
const asJson = (value, name) => new File([JSON.stringify(value, null, 2) + '\n'], name);
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, sortKeys(item)]));
  }
  return value;
}
const sign = entry => ({ ...entry, entryDigest: digest(JSON.stringify(sortKeys(entry))) });

async function fixture(providerKey = 'forgeRenderer') {
  const brief = await prepareBrief(input);
  const bytes = Buffer.from('synthetic unit-test bytes only');
  const clipRecord = { bytes: bytes.length, sha256: digest(bytes) };
  const briefRef = { briefId: brief.briefId, sha256: brief.sha256 };
  const battery = {
    schemaVersion: 'savage.video-studio.battery-receipt.v1',
    receiptClass: 'standing-battery',
    jobId: brief.jobId,
    batteryStatus: 'partially-measured',
    clip: clipRecord,
    checks: {
      clipIntegrity: { status: 'measured', ...clipRecord },
      containerProbe: { status: 'measured', durationSeconds: 3 },
      audioEssence: { status: 'unmeasured' }
    }
  };
  const batteryFile = asJson(battery, 'battery.json');
  const entry = {
    schemaVersion: 'savage.video-studio.production-entry.v1',
    status: 'produced',
    jobId: brief.jobId,
    brief: briefRef,
    render: { providerKey },
    trainingPair: {
      brief: briefRef,
      clip: clipRecord,
      caption: { text: brief.caption, sha256: digest(brief.caption), source: 'derived' }
    },
    batteryReceipt: {
      receiptClass: 'standing-battery',
      batteryStatus: battery.batteryStatus,
      receiptSha256: digest(Buffer.from(await batteryFile.arrayBuffer()))
    },
    prevEntryDigest: null
  };
  const clip = new File([bytes], 'master.mp4');
  return { brief, entry, battery, batteryFile, entryFile: asJson(sign(entry), 'entry.json'), clip };
}

test('Studio v1 brief agrees with the pinned upstream compiler and reopens without changing identity', async () => {
  const brief = await prepareBrief(input);
  assert.equal(brief.input.schemaVersion, BRIEF_SCHEMA);
  assert.equal(brief.sha256, '57fa90eaf1644edcc8ac028479c472be3d696b71440c2c7b0534f8bf5e38b3f3');
  assert.equal(brief.briefId, 'brief-48e1ab798217');
  assert.equal(brief.jobId, 'render-master-3c71c74f5ce0');
  assert.deepEqual(await readBrief(asJson(brief.input, 'brief.json')), brief);
  const authored = await prepareBrief({ ...input, platform: 'linkedin', aspectRatio: undefined, caption: 'Lamp up close.' });
  assert.equal(authored.input.aspectRatio, '4:5');
  assert.equal(authored.captionSource, 'author');
  assert.equal(authored.caption, 'Lamp up close.');
});

test('brief validation rejects malformed data, operator inputs, and unsupported version', async () => {
  await assert.rejects(prepareBrief({ ...input, hook: '  ' }), /first-shot hook/);
  await assert.rejects(prepareBrief({ ...input, durationSeconds: 0 }), /greater than zero/);
  await assert.rejects(prepareBrief({ ...input, platform: 'toString' }), /supported platform/);
  await assert.rejects(prepareBrief({ ...input, audio: {} }), /operator settings/);
  await assert.rejects(prepareBrief({ ...input, schemaVersion: 'future.v2' }), /v1 Studio/);
  await assert.rejects(readBrief(new File(['{'], 'broken.json')), /valid JSON/);
  await assert.rejects(readBrief(new File([Buffer.from([0xff])], 'invalid.json')), /UTF-8/);
});

test('master bytes, raw receipt bytes, and verified ledger entry bind to the prepared brief', async () => {
  const pack = await fixture();
  const decision = await inspectMaster(pack.brief, pack.entryFile, pack.batteryFile, pack.clip);
  assert.equal(decision.reviewable, true);
  assert.equal(decision.audioStatus, 'unmeasured');
  assert.equal(decision.measuredSeconds, 3);
  const cli = asJson({ outcome: 'produced', entry: sign(pack.entry) }, 'produce.json');
  assert.deepEqual(await inspectMaster(pack.brief, cli, pack.batteryFile, pack.clip), decision);
  const review = recordReview(decision, 'ready-for-operator', 'Reviewed the cut.');
  assert.equal(review.scope, 'local-review-only');
  assert.equal(review.clipSha256, decision.clipSha256);
  assert.equal(review.batterySha256, decision.batterySha256);
});

test('changed bytes or cross-brief records cannot leave a verified disposition', async () => {
  const pack = await fixture();
  const { brief, entry, entryFile, batteryFile, clip } = pack;
  const other = await prepareBrief({ ...input, title: 'Desk lamp relaunch' });
  await assert.rejects(inspectMaster(other, entryFile, batteryFile, clip), /belong to the prepared brief/);
  const changed = asJson({ ...sign(entry), status: 'produced', jobId: 'other' }, 'entry.json');
  await assert.rejects(inspectMaster(brief, changed, batteryFile, clip), /entry digest/);
  const changedClip = new File([Buffer.alloc(clip.size, 'x')], 'master.mp4');
  await assert.rejects(inspectMaster(brief, entryFile, batteryFile, changedClip), /recorded video bytes/);
  const changedReceipt = new File(['\uFEFF', await batteryFile.text()], 'battery.json');
  await assert.rejects(inspectMaster(brief, entryFile, changedReceipt, clip), /battery receipt does not match/);
  await assert.rejects(inspectMaster(brief, entryFile, batteryFile, null), /delivered MP4/);
});

test('local proof engine supports a revision record and cannot qualify as a production master', async () => {
  const { brief, entryFile, batteryFile, clip } = await fixture('localStub');
  const check = await inspectMaster(brief, entryFile, batteryFile, clip);
  assert.equal(check.reviewable, false);
  assert.throws(() => recordReview(check, 'ready-for-operator', 'looks good'), /Forge production master/);
  assert.throws(() => recordReview(check, 'revision-requested', ' '), /notes/);
  assert.equal(recordReview(check, 'revision-requested', 'Use a production-rendered master.').disposition, 'revision-requested');
});
