const RECEIPT_KIND = "genesis-first-light-inference-receipt";
const SHA256 = /^[0-9a-f]{64}$/i;
const RECEIPT_LIMIT = 64 * 1024;
const MP4_LIMIT = 64 * 1024 * 1024;

function normalizedHash(value, field) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new Error(`${field} must be a 64-character hexadecimal SHA-256.`);
  }
  return value.toLowerCase();
}

function readReceipt(text) {
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    throw new Error("The receipt is not valid JSON.");
  }
  if (receipt?.kind !== RECEIPT_KIND) {
    throw new Error("Choose a First Light inference receipt.");
  }
  if (receipt.quality?.status !== "probe-not-production" || receipt.dit?.trained !== false) {
    throw new Error("This reviewer accepts only the untrained First Light probe receipt format.");
  }
  const checkpoint = receipt.checkpoint;
  if (checkpoint?.family !== "vq" || !Number.isSafeInteger(checkpoint.step) || checkpoint.step < 0) {
    throw new Error("The receipt must report a VQ checkpoint and a non-negative integer step.");
  }
  const checkpointPin = normalizedHash(checkpoint.pin_sha256, "Checkpoint pin");
  if (checkpointPin !== normalizedHash(checkpoint.actual_sha256, "Reported checkpoint hash")) {
    throw new Error("The reported checkpoint hash differs from the checkpoint pin.");
  }
  const { frames, fps, frame_width: width, frame_height: height, mp4_sha256: expected } = receipt.output ?? {};
  if ([frames, fps, width, height].some(value => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error("The receipt must report positive integer frame count, rate and dimensions.");
  }
  return { checkpointPin, checkpointStep: checkpoint.step, frames, fps, width, height,
    expected: normalizedHash(expected, "MP4 hash") };
}

export async function reviewProbe(receiptFile, clipFile) {
  if (!receiptFile?.size || receiptFile.size > RECEIPT_LIMIT) {
    throw new Error("Choose a receipt JSON between 1 byte and 64 KiB.");
  }
  if (!clipFile?.size || clipFile.size > MP4_LIMIT) {
    throw new Error("Choose an MP4 between 1 byte and 64 MiB.");
  }
  if (!globalThis.crypto?.subtle) {
    throw new Error("Local SHA-256 needs a secure browser context such as HTTPS or localhost.");
  }
  const { expected, ...reported } = readReceipt(await receiptFile.text());
  const bytes = new Uint8Array(await clipFile.arrayBuffer());
  // The First Light ffmpeg encoder writes a file type box at the start of its MP4.
  if (bytes.length < 16 || String.fromCharCode(...bytes.subarray(4, 8)) !== "ftyp") {
    throw new Error("The selected output does not start with a First Light MP4 file signature.");
  }
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const mp4Hash = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  if (mp4Hash !== expected) {
    throw new Error("The MP4 SHA-256 does not match the receipt. Select the original output for this run.");
  }
  return { mp4Hash, ...reported };
}
