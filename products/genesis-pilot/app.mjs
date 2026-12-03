import { FRAME_COUNT, prepareFrames, reconstructionRequest } from "./preflight.mjs";
import { syntheticFrames } from "./sample.mjs";

const fileInput = document.getElementById("frame-files");
const sampleButton = document.getElementById("load-sample");
const clearButton = document.getElementById("clear-clip");
const downloadButton = document.getElementById("download-request");
const status = document.getElementById("frame-status");
const error = document.getElementById("frame-error");
const empty = document.getElementById("preview-empty");
const ready = document.getElementById("preview-ready");
const position = document.getElementById("frame-position");
const image = document.getElementById("frame-image");
const caption = document.getElementById("frame-caption");
const orderDetails = document.getElementById("order-details");
const orderList = document.getElementById("ordered-frames");

let frames = [];
let isSynthetic = false;
let selectionVersion = 0;

function resetPreview() {
  frames = [];
  empty.hidden = false;
  ready.hidden = true;
  status.textContent = "";
  error.textContent = "";
  position.value = "1";
  image.removeAttribute("src");
  image.alt = "";
  caption.textContent = "";
  orderDetails.open = false;
  orderList.replaceChildren();
}

function showFrame() {
  const index = Number(position.value) - 1;
  const frame = frames[index];
  const label = "Frame " + (index + 1) + " of " + FRAME_COUNT;
  const time = (index / 8).toFixed(3) + " s";
  image.src = "data:image/png;base64," + frame.base64;
  image.alt = isSynthetic ? "Synthetic teal ball above a lavender floor" : "Selected PNG frame";
  caption.textContent = label + " · " + time + " · " + frame.name;
  position.setAttribute("aria-valuetext", label + ", " + time);
}

async function loadFrames(getFiles, sample) {
  const version = ++selectionVersion;
  resetPreview();
  clearButton.hidden = false;
  status.textContent = "Checking PNG frames…";
  try {
    const checked = await prepareFrames(await getFiles(), createImageBitmap);
    if (version !== selectionVersion) return;
    frames = checked;
    isSynthetic = sample;
    orderList.replaceChildren(...frames.map(frame => {
      const entry = document.createElement("li");
      entry.textContent = frame.name;
      return entry;
    }));
    showFrame();
    empty.hidden = true;
    ready.hidden = false;
    status.textContent = (sample ? "Synthetic clip ready. " : "") +
      "Eight 64 × 64 PNG frames passed preflight. Request JSON is ready.";
  } catch (cause) {
    if (version !== selectionVersion) return;
    status.textContent = "";
    error.textContent = cause.message;
  }
}

fileInput.addEventListener("change", () => {
  const files = [...fileInput.files];
  if (files.length) void loadFrames(() => files, false);
});
sampleButton.addEventListener("click", () => {
  fileInput.value = "";
  void loadFrames(syntheticFrames, true);
});
clearButton.addEventListener("click", () => {
  selectionVersion += 1;
  fileInput.value = "";
  resetPreview();
  fileInput.focus();
  clearButton.hidden = true;
  status.textContent = "Clip cleared.";
});
position.addEventListener("input", showFrame);

downloadButton.addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(reconstructionRequest(frames), null, 2) + "\n"], {
    type: "application/json"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "genesis-reconstruction-request.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status.textContent = "Reconstruction request download started.";
});
