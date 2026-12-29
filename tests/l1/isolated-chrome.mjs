import { once } from "node:events";
import { createServer } from "node:net";

import { chromium } from "playwright";

// Playwright's page.route disables Chromium's HTTP cache for every request.
// For timing runs only, restrict the browser at launch. Unlisted destinations
// hit a disposable local socket that closes without reading or forwarding.
export async function withIsolatedChrome(origin, run) {
  const deny = createServer((socket) => socket.destroy());
  deny.listen(0, "127.0.0.1");
  await once(deny, "listening");
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.L1_BROWSER || "chrome",
      proxy: {
        server: `http://127.0.0.1:${deny.address().port}`,
        bypass: `<-loopback>,${origin},https://*.daytonaproxy01.net:443,wss://*.daytonaproxy01.net:443`,
      },
    });
    await run(browser);
  } finally {
    deny.close();
    await browser?.close();
  }
}
