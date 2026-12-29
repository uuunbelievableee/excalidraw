import { access } from "node:fs/promises";
import { resolve } from "node:path";

import { preview } from "vite";

// Run the built whiteboard and the same request handler as Vercel on loopback.
export async function serve(createHandler, port = 0) {
  const outDir = resolve("excalidraw-app/build");
  await access(resolve(outDir, "index.html"));
  let handler;
  const { httpServer } = await preview({
    configFile: false,
    envFile: false,
    build: { outDir },
    preview: { host: "127.0.0.1", port, strictPort: true, cors: false },
    plugins: [
      {
        name: "l1-local",
        configurePreviewServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url !== "/api/sandbox") {
              return next();
            }
            try {
              if (!handler || `http://${req.headers.host}` !== origin) {
                res.writeHead(403).end();
                return;
              }
              const request = new Request(origin + req.url, {
                method: req.method,
                headers: req.headers,
                body: req.method === "POST" ? req : undefined,
                duplex: "half",
              });
              const response = await handler(request);
              res.writeHead(
                response.status,
                Object.fromEntries(response.headers),
              );
              res.end(await response.text());
            } catch {
              res.writeHead(500).end();
            }
          });
        },
      },
    ],
  });
  const origin = `http://127.0.0.1:${httpServer.address().port}`;
  try {
    handler = createHandler(origin);
  } catch (error) {
    httpServer.close();
    throw error;
  }
  return { origin, close: () => httpServer.close() };
}
