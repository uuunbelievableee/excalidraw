import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

import { withIsolatedChrome } from "./isolated-chrome.mjs";

let cacheable = 0;
let privateCalls = 0;
let unexpected = 0;
const app = createServer((req, res) => {
  if (req.url === "/asset.js") {
    cacheable++;
    res.writeHead(200, {
      "Cache-Control": "public, max-age=3600",
      "Content-Type": "application/javascript",
    });
    return res.end("document.body.dataset.loaded = 'yes'");
  }
  if (req.url === "/private") {
    privateCalls++;
    res.writeHead(200, { "Cache-Control": "private, no-store" });
    return res.end("ok");
  }
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end('<body><script src="/asset.js"></script></body>');
});
const other = createServer((_, res) => {
  unexpected++;
  res.end("blocked");
});
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}
try {
  const allowed = await listen(app);
  const blocked = await listen(other);
  await withIsolatedChrome(allowed, async (browser) => {
    const page = await browser.newPage();
    const visit = async () => {
      await page.goto(allowed);
      await page.locator('body[data-loaded="yes"]').waitFor({ timeout: 3000 });
      assert.ok(await page.evaluate(async () => (await fetch("/private")).ok));
    };
    await visit();
    await visit();
    assert.equal(cacheable, 1);
    assert.equal(privateCalls, 2);
    await assert.rejects(page.goto(blocked, { timeout: 3000 }));
    assert.equal(unexpected, 0);
    await page.route("**/*", (route) => route.continue());
    await visit();
    await visit();
    assert.equal(cacheable, 3);
    assert.equal(privateCalls, 4);
    process.stdout.write(
      "PASS normal asset cache, no-store, restricted origins, no cache with interception\n",
    );
  });
} finally {
  app.close();
  other.close();
}
