export const FRAME_COUNT = 8;
export const FRAME_SIZE = 64;
const MAX_FRAME_BYTES = 128 * 1024;
const PNG_HEADER = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
const frameOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export function checkPngHeader(bytes) {
  if (bytes.length < 33 || !PNG_HEADER.every((value, index) => bytes[index] === value)) {
    throw new Error("must be a PNG image");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.getUint32(16) !== FRAME_SIZE || header.getUint32(20) !== FRAME_SIZE) {
    throw new Error("must be 64 × 64 pixels");
  }
}

export async function prepareFrames(selectedFiles, decodeImage) {
  if (selectedFiles.length !== FRAME_COUNT) {
    throw new Error("Choose exactly eight PNG files.");
  }
  const files = [...selectedFiles].sort((left, right) => frameOrder.compare(left.name, right.name));
  const frames = [];
  for (const [index, file] of files.entries()) {
    try {
      if (index && frameOrder.compare(file.name, files[index - 1].name) === 0) {
        throw new Error("needs a unique filename and frame number");
      }
      if (file.size > MAX_FRAME_BYTES) {
        throw new Error("exceeds the 128 KiB per-frame limit");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      checkPngHeader(bytes);
      let image;
      try {
        image = await decodeImage(new Blob([bytes], { type: "image/png" }));
      } catch {
        throw new Error("could not be decoded as a PNG");
      }
      const expectedSize = image.width === FRAME_SIZE && image.height === FRAME_SIZE;
      image.close();
      if (!expectedSize) {
        throw new Error("must decode to 64 × 64 pixels");
      }
      frames.push({ name: file.name, base64: base64(bytes) });
    } catch (error) {
      throw new Error(file.name + " " + error.message + ".");
    }
  }
  return frames;
}

function base64(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function reconstructionRequest(frames) {
  return { frames_png_b64: frames.map(frame => frame.base64) };
}
