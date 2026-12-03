import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { reviewProbe } from "../tools/first-light-review/review.mjs";

const clipBytes = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
const actual = createHash("sha256").update(clipBytes).digest("hex");
const hash = "abcde09876543210".repeat(4);

function makeReceipt() {
  return {
    kind: "genesis-first-light-inference-receipt",
    checkpoint: { family: "vq", step: 0, pin_sha256: hash, actual_sha256: hash, path: "/private/checkpoint" },
    output: { frames: 8, fps: 8, frame_width: 64, frame_height: 64, mp4_sha256: actual, mp4: "/private/probe.mp4" },
    generation: { caption: "private caption" },
    quality: { status: "probe-not-production" },
    dit: { trained: false },
  };
}

const json = value => new Blob([JSON.stringify(value)]);
const clip = new Blob([clipBytes], { type: "video/mp4" });

test("checks MP4 bytes and reported pin without returning paths or caption", async () => {
  assert.deepEqual(await reviewProbe(json(makeReceipt()), clip), {
    mp4Hash: actual, checkpointPin: hash, checkpointStep: 0, frames: 8, fps: 8, width: 64, height: 64,
  });
});

test("refuses mismatched output even when it starts with the expected MP4 box", async () => {
  const tampered = new Blob([clipBytes, Buffer.from([0])]);
  await assert.rejects(reviewProbe(json(makeReceipt()), tampered), /MP4 SHA-256 does not match/);
});

test("refuses missing, large or non-MP4 inputs before showing a result", async () => {
  await assert.rejects(reviewProbe(null, clip), /receipt JSON/);
  await assert.rejects(reviewProbe(json(makeReceipt()), null), /Choose an MP4/);
  await assert.rejects(reviewProbe({ size: 65537 }, clip), /64 KiB/);
  await assert.rejects(reviewProbe(json(makeReceipt()), { size: 67108865 }), /64 MiB/);
  await assert.rejects(reviewProbe(json(makeReceipt()), new Blob(["wrong bytes"])), /MP4 file signature/);
  await assert.rejects(reviewProbe(new Blob(["{"]), clip), /not valid JSON/);
});

test("refuses receipts from other engines and anything claiming trained generation", async () => {
  const wrongKind = { ...makeReceipt(), kind: "other" };
  const wrongQuality = { ...makeReceipt(), quality: { status: "production" } };
  const wrongModel = { ...makeReceipt(), dit: { trained: true } };
  await assert.rejects(reviewProbe(json(wrongKind), clip), /First Light inference receipt/);
  await assert.rejects(reviewProbe(json(wrongQuality), clip), /untrained First Light probe/);
  await assert.rejects(reviewProbe(json(wrongModel), clip), /untrained First Light probe/);
});

test("refuses malformed hashes and incompatible reported fields", async () => {
  const wrongPin = makeReceipt();
  wrongPin.checkpoint.actual_sha256 = "b".repeat(64);
  await assert.rejects(reviewProbe(json(wrongPin), clip), /differs from the checkpoint pin/);
  const wrongHash = makeReceipt();
  wrongHash.output.mp4_sha256 = "bad";
  await assert.rejects(reviewProbe(json(wrongHash), clip), /64-character hexadecimal SHA-256/);
  const wrongFamily = makeReceipt();
  wrongFamily.checkpoint.family = "fsq";
  await assert.rejects(reviewProbe(json(wrongFamily), clip), /VQ checkpoint/);
  const wrongSize = makeReceipt();
  wrongSize.output.frame_width = 0;
  await assert.rejects(reviewProbe(json(wrongSize), clip), /positive integer frame count/);
});
