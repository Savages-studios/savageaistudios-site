import { FRAME_COUNT, FRAME_SIZE } from "./preflight.mjs";

const heights = [15, 22, 31, 43, 51, 44, 39, 43];

export async function syntheticFrames() {
  const canvas = document.createElement("canvas");
  canvas.width = FRAME_SIZE;
  canvas.height = FRAME_SIZE;
  const ctx = canvas.getContext("2d");
  const files = [];
  for (let frame = 0; frame < FRAME_COUNT; frame += 1) {
    drawFrame(ctx, frame);
    const data = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    if (!data) throw new Error("The browser could not create the synthetic PNG clip.");
    files.push(new File([data], "sample-" + (frame + 1) + ".png", { type: "image/png" }));
  }
  return files;
}

function drawFrame(ctx, frame) {
  ctx.fillStyle = "#19202b";
  ctx.fillRect(0, 0, FRAME_SIZE, FRAME_SIZE);
  ctx.fillStyle = "#34394a";
  ctx.fillRect(0, 58, FRAME_SIZE, 6);
  ctx.fillStyle = "#c6b2fb";
  ctx.fillRect(0, 57, FRAME_SIZE, 1);

  const x = 11 + frame * 6;
  const y = heights[frame];
  ctx.fillStyle = "#5ce4c1";
  ctx.beginPath();
  ctx.arc(x, y, 6, 0, 2 * Math.PI);
  ctx.fill();
  ctx.fillStyle = "#f1fff8";
  ctx.fillRect(x - 2, y - 3, 2, 2);
}
