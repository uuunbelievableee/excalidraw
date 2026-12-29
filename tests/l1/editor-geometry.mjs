import assert from "node:assert/strict";

const fields = ["id", "x", "y", "width", "height"];

// Compare scene coordinates with the live wrapper before stroke padding.
// Read both storage keys and the DOM in the same turn. Reopening may change
// viewport scroll or zoom without changing the element's scene coordinates.
function snapshot(node) {
  const doc = node.ownerDocument;
  const storage = doc.defaultView.localStorage;
  const editors = JSON.parse(storage.getItem("excalidraw") || "[]").filter(
    (item) =>
      !item.isDeleted &&
      item.type === "embeddable" &&
      item.link === "#vscode" &&
      item.customData?.kind === "vscode",
  );
  const embeds = doc.querySelectorAll(".vscode-embed");
  if (editors.length !== 1 || embeds.length !== 1) {
    return { issue: editors.length !== 1 ? "scene-count" : "view-count" };
  }
  const wrapper = embeds[0].closest(".excalidraw__embeddable-container__inner");
  const { scrollX, scrollY, zoom } = JSON.parse(
    storage.getItem("excalidraw-state") || "{}",
  );
  const scale = zoom?.value;
  if (
    !wrapper ||
    ![scrollX, scrollY, scale].every(Number.isFinite) ||
    scale <= 0
  ) {
    return { issue: "viewport" };
  }
  const { id, version, x, y, width, height } = editors[0];
  const canvas = node.getBoundingClientRect();
  const rect = wrapper.getBoundingClientRect();
  const projected = {
    x: canvas.x + (x + scrollX) * scale,
    y: canvas.y + (y + scrollY) * scale,
    width: width * scale,
    height: height * scale,
  };
  // CSS layout rounds subpixels. Persisted coordinates stay exact below.
  const mismatch = Object.keys(projected).find(
    (key) => !(Math.abs(projected[key] - rect[key]) <= 0.5),
  );
  if (mismatch) {
    return { issue: `render-${mismatch}` };
  }
  return {
    current: { id, version, x, y, width, height },
    scrollX,
    scrollY,
    scale,
  };
}

function mismatch(step, current, reference) {
  if (!reference) {
    return;
  }
  if (step === "restore") {
    return fields.find((key) => current[key] !== reference[key]);
  }
  if (current.id !== reference.id) {
    return "id";
  }
  if (current.version === reference.version) {
    return "version";
  }
  if (step === "move") {
    return current.x > reference.x && current.y > reference.y
      ? undefined
      : "movement";
  }
  return current.width < reference.width && current.height < reference.height
    ? undefined
    : "resize";
}

// A drag may persist an intermediate version before pointerup. Require a
// matching, unchanged scene and viewport for longer than LocalData's 300 ms
// debounce. This runs only in the screenshot pass.
async function geometry(page, step, reference) {
  const canvas = page.locator("canvas.interactive");
  let previous;
  let stable = 0;
  let issue;
  for (let attempt = 0; attempt < 80; attempt++) {
    const frame = await canvas.evaluate(snapshot);
    issue = frame.issue || mismatch(step, frame.current, reference);
    const key = issue ? null : JSON.stringify(frame);
    stable = key && key === previous ? stable + 1 : 0;
    if (stable >= 4) {
      return frame.current;
    }
    previous = key;
    await page.waitForTimeout(100);
  }
  const reason = `Editor geometry ${step} failed (${issue || "unstable"})`;
  process.stderr.write(`${reason}\n`);
  throw new Error(reason);
}

async function drag(page, x, y, dx, dy) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
}

export async function moveAndResize(page) {
  const embed = page.locator(".vscode-embed");
  const initial = await geometry(page, "initial");
  await page.getByTestId("vscode-select").click();
  const rect = await embed.boundingBox();
  await drag(page, rect.x + 35, rect.y + 19, 36, 28);
  const moved = await geometry(page, "move", initial);
  const next = await embed.boundingBox();
  await drag(page, next.x + next.width + 6, next.y + next.height + 4, -84, -52);
  const resized = await geometry(page, "resize", moved);
  assert.ok(resized.width < initial.width && resized.height < initial.height);
  const finalRect = await embed.boundingBox();
  assert.ok(finalRect.x > rect.x && finalRect.y > rect.y);
  assert.ok(finalRect.width < rect.width && finalRect.height < rect.height);
  return { initial, resized };
}

export async function checkRestored(page, resized) {
  await geometry(page, "restore", resized);
}
