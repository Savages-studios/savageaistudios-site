import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  prepareFrames, reconstructionRequest
} from "../products/genesis-pilot/preflight.mjs";

function frame(name, { size = 33, width = 64 } = {}) {
  const bytes = new Uint8Array(size);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const header = new DataView(bytes.buffer);
  header.setUint32(16, width);
  header.setUint32(20, 64);
  return new File([bytes], name, { type: "image/png" });
}

const names = [10, 1, 9, 4, 8, 2, 5, 6];
const fileSet = () => names.map(index => frame("frame-" + index + ".png"));
const expectedOrder = [1, 2, 4, 5, 6, 8, 9, 10].map(index => "frame-" + index + ".png");
const decoder = async () => ({ width: 64, height: 64, close() {} });

test("preflight sorts filenames numerically and exports only the raw base64 PNG request field", async () => {
  const files = fileSet();
  const frames = await prepareFrames(files, decoder);
  assert.deepEqual(frames.map(item => item.name), expectedOrder);
  const request = reconstructionRequest(frames);
  assert.deepEqual(Object.keys(request), ["frames_png_b64"]);
  assert.equal(request.frames_png_b64.length, 8);
  for (const payload of request.frames_png_b64) {
    assert.deepEqual(Buffer.from(payload, "base64"), Buffer.from(await files[0].arrayBuffer()));
  }
});

test("preflight refuses missing frames and ambiguous filename order", async () => {
  await assert.rejects(prepareFrames(fileSet().slice(1), decoder), /exactly eight/);
  const duplicates = [...fileSet().slice(1), frame("FRAME-01.PNG")];
  await assert.rejects(prepareFrames(duplicates, decoder), /unique filename/);
});

test("preflight rejects signature, dimensions and file-size failures before any decode", async () => {
  const neverDecode = async () => assert.fail("bad input was passed to the decoder");
  const others = fileSet().slice(1);
  await assert.rejects(prepareFrames([new File(["image?"], "a.png"), ...others], neverDecode), /must be a PNG/);
  await assert.rejects(prepareFrames([frame("a.png", { width: 32 }), ...others], neverDecode), /64 × 64/);
  await assert.rejects(prepareFrames([frame("a.png", { size: 128 * 1024 + 1 }), ...others], neverDecode), /128 KiB/);
});

test("preflight rejects actual decoder failures even when the header looks correct", async () => {
  await assert.rejects(prepareFrames(fileSet(), async () => { throw new Error("broken PNG"); }), /could not be decoded/);
  let closed = false;
  await assert.rejects(prepareFrames(fileSet(), async () => ({
    width: 32,
    height: 64,
    close() { closed = true; }
  })), /must decode to 64 × 64/);
  assert.equal(closed, true);
});
