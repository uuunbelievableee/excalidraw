import assert from "node:assert/strict";
import test from "node:test";

import { checkRestored, moveAndResize } from "./editor-geometry.mjs";

const initial = {
  type: "embeddable",
  customData: { kind: "vscode" },
  link: "#vscode",
  id: "fixture",
  x: 100,
  y: 120,
  width: 1040,
  height: 680,
  version: 1,
};
const moved = { ...initial, x: initial.x + 36, y: initial.y + 28, version: 2 };
// The cloud report captured the eleventh of twelve steps (-77, -48)
// before the full drag (-84, -52) reached persistence.
const interim = { ...moved, width: 963, height: 632, version: 3 };
const final = { ...moved, width: 956, height: 628, version: 4 };

function board(read, { scrollX = 0, scrollY = 0, zoom = { value: 1 } } = {}) {
  let action = 0;
  let ms = 0;
  const viewport = { scrollX, scrollY, zoom };
  const canvas = { x: 12, y: 20 };
  const rect = () => {
    const [, shown] = read(action, ms);
    return {
      x: canvas.x + (shown.x + scrollX) * zoom.value,
      y: canvas.y + (shown.y + scrollY) * zoom.value,
      width: shown.width * zoom.value,
      height: shown.height * zoom.value,
    };
  };
  const node = {
    getBoundingClientRect: () => canvas,
    ownerDocument: {
      defaultView: {
        localStorage: {
          getItem(key) {
            const [stored] = read(action, ms);
            return JSON.stringify(key === "excalidraw" ? [stored] : viewport);
          },
        },
      },
      querySelectorAll: () => [
        { closest: () => ({ getBoundingClientRect: rect }) },
      ],
    },
  };
  return {
    locator: () => ({ evaluate: (fn) => fn(node), boundingBox: rect }),
    getByTestId: () => ({ click() {} }),
    mouse: {
      move() {},
      down() {},
      up() {
        action++;
        ms = 0;
      },
    },
    waitForTimeout(t) {
      ms += t;
    },
  };
}

test("a stale eleventh step cannot become the saved geometry while the display has advanced", async () => {
  const page = board((step, ms) => {
    if (!step) {
      return [initial, initial];
    }
    if (step === 1) {
      return [moved, moved];
    }
    return [ms < 600 ? interim : final, final];
  });
  const { resized } = await moveAndResize(page);
  assert.equal(resized.width, 956);
  assert.equal(resized.height, 628);
  // A restored viewport can be re-centred without changing the scene.
  await checkRestored(
    board(() => [final, final], {
      scrollX: -50,
      scrollY: 20,
      zoom: { value: 0.75 },
    }),
    resized,
  );
});

test("a matching but transient display and save must outlast the debounce", async () => {
  const page = board((step, ms) => {
    const frame = [initial, moved, ms <= 300 ? interim : final][step];
    return [frame, frame];
  });
  assert.equal((await moveAndResize(page)).resized.width, 956);
});

test("restore checks exact scene identity and all coordinates plus rendered geometry", async (t) => {
  const logs = [];
  t.mock.method(process.stderr, "write", (line) => logs.push(line));
  for (const key of ["id", "x", "y", "width", "height"]) {
    const changed = {
      ...final,
      [key]: key === "id" ? "replacement" : final[key] + 0.01,
    };
    await assert.rejects(
      checkRestored(
        board(() => [changed, changed]),
        final,
      ),
      new RegExp(`restore failed \\(${key}\\)`),
    );
  }
  await assert.rejects(
    checkRestored(
      board(() => [final, interim]),
      final,
    ),
    /render-width/,
  );
  assert.doesNotMatch(logs.join(""), /fixture|replacement|\d/);
});
