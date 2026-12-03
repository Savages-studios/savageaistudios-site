import { reviewProbe } from "./review.mjs";

const form = document.getElementById("probe-form");
const receipt = document.getElementById("probe-receipt");
const videoFile = document.getElementById("probe-mp4");
const submit = document.getElementById("review-files");
const status = document.getElementById("probe-status");
const error = document.getElementById("probe-error");
const empty = document.getElementById("probe-empty");
const result = document.getElementById("probe-result");
const preview = document.getElementById("probe-video");
const previewNote = document.getElementById("probe-preview-note");

let selection = 0;
let objectUrl = "";

function clearReview() {
  selection += 1;
  result.hidden = true;
  empty.hidden = false;
  status.textContent = "";
  error.textContent = "";
  previewNote.textContent = "";
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = "";
    preview.removeAttribute("src");
    preview.load();
  }
}

form.addEventListener("change", clearReview);
form.addEventListener("reset", clearReview);
preview.addEventListener("error", () => {
  if (!result.hidden) {
    previewNote.textContent = "This browser could not play the selected MP4. The byte hash still matches the receipt.";
  }
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  clearReview();
  const currentSelection = selection;
  const file = videoFile.files[0];
  status.textContent = "Checking receipt and MP4…";
  try {
    const checked = await reviewProbe(receipt.files[0], file);
    if (selection !== currentSelection) return;
    document.getElementById("mp4-sha").textContent = checked.mp4Hash;
    document.getElementById("checkpoint-sha").textContent = checked.checkpointPin;
    document.getElementById("checkpoint-step").textContent = checked.checkpointStep;
    document.getElementById("output-geometry").textContent =
      `${checked.frames} frames · ${checked.fps} fps · ${checked.width} × ${checked.height} px`;
    objectUrl = URL.createObjectURL(file);
    preview.src = objectUrl;
    empty.hidden = true;
    result.hidden = false;
    status.textContent = "The MP4 hash and reported checkpoint pin match. This is a probe only.";
  } catch (cause) {
    if (selection !== currentSelection) return;
    status.textContent = "";
    error.textContent = cause.message;
  }
});

submit.disabled = false;
