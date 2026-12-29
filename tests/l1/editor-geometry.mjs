import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// Wait for the app's debounced persistence. Only return geometry and identity,
// never the scene, device storage, or the contents of the preview.
async function geometry(page, previousVersion) {
  const canvas = page.locator("canvas.interactive");
  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await canvas.evaluate((node) => {
      const view = node.ownerDocument.defaultView;
      const editors = JSON.parse(
        view.localStorage.getItem("excalidraw") || "[]",
      ).filter(
        (item) =>
          !item.isDeleted &&
          item.type === "embeddable" &&
          item.link === "#vscode" &&
          item.customData?.kind === "vscode",
      );
      if (editors.length !== 1) {
        return null;
      }
      const { id, version, x, y, width, height } = editors[0];
      return { id, version, x, y, width, height };
    });
    if (current && current.version !== previousVersion) {
      return current;
    }
    await delay(100);
  }
  throw new Error("Editor geometry was not persisted");
}

async function drag(page, x, y, dx, dy) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
}

export async function moveAndResize(page) {
  const embed = page.locator(".vscode-embed");
  const initial = await geometry(page);
  await page.getByTestId("vscode-select").click();
  const rect = await embed.boundingBox();
  await drag(page, rect.x + 35, rect.y + 19, 36, 28);
  const moved = await geometry(page, initial.version);
  assert.equal(initial.id, moved.id);
  assert.ok(moved.x > initial.x && moved.y > initial.y);
  const next = await embed.boundingBox();
  await drag(page, next.x + next.width + 6, next.y + next.height + 4, -84, -52);
  const resized = await geometry(page, moved.version);
  assert.equal(initial.id, resized.id);
  assert.ok(resized.width < initial.width && resized.height < initial.height);
  const finalRect = await embed.boundingBox();
  assert.ok(finalRect.x > rect.x && finalRect.y > rect.y);
  assert.ok(finalRect.width < rect.width && finalRect.height < rect.height);
  return { initial, resized };
}

export async function checkRestored(page, resized) {
  const restored = await geometry(page);
  for (const key of ["id", "x", "y", "width", "height"]) {
    assert.equal(restored[key], resized[key]);
  }
}
