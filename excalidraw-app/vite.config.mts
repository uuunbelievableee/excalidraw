import path from "path";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import svgrPlugin from "vite-plugin-svgr";
import { ViteEjsPlugin } from "vite-plugin-ejs";
import { VitePWA } from "vite-plugin-pwa";
import checker from "vite-plugin-checker";
import { createHtmlPlugin } from "vite-plugin-html";
import Sitemap from "vite-plugin-sitemap";
import { woff2BrowserPlugin } from "../scripts/woff2/woff2-vite-plugins";

import { APP_ROUTES } from "./app_routes";
import { MERMAID_CHUNKS_LIST_NAME } from "./data/cacheMermaidChunks";

import type { Plugin, Rollup } from "vite";
import {
  createSessionRequestContext,
  handleVscodeSessionRequest,
  type SessionFailureEvent,
} from "../api/vscode/session-service";
import { getVscodeSessionProvider } from "../api/vscode/provider";
import {
  createSessionAccess,
  editorAccessGrantedPage,
  editorAccessPage,
} from "../api/vscode/session-access";

const vscodeSessionApiPlugin = (
  environment: Record<string, string | undefined>,
): Plugin => {
  const gated =
    environment.VSCODE_SESSION_PROVIDER === "openlabs-gateway" ||
    Boolean(
      environment.VSCODE_SESSION_ORIGIN ||
        environment.VSCODE_SESSION_ACCESS_KEY,
    );
  const access = gated
    ? createSessionAccess(environment as NodeJS.ProcessEnv)
    : null;
  // Refuse to initialize a real provider unless its local request gate exists.
  const provider = getVscodeSessionProvider(
    environment.VSCODE_SESSION_PROVIDER === "openlabs" || (gated && !access)
      ? { VSCODE_SESSION_PROVIDER: "unavailable" }
      : environment,
  );
  // The prevalidated signed preview is a one-use bootstrap value. The
  // provider keeps it only in memory; do not leave it in the server process
  // environment after initialization.
  delete process.env.OPENLABS_INITIAL_PREVIEW_URL;
  delete process.env.OPENLABS_INITIAL_PREVIEW_EXPIRES_AT;
  delete environment.OPENLABS_INITIAL_PREVIEW_URL;
  delete environment.OPENLABS_INITIAL_PREVIEW_EXPIRES_AT;
  const writeDiagnostic = (
    event:
      | {
          event: "request";
          requestId: string;
          action: "open" | "refresh";
          trigger: SessionFailureEvent["trigger"];
        }
      | {
          event: "failure";
          requestId?: string;
          action?: "open" | "refresh";
          trigger?: SessionFailureEvent["trigger"];
          stage: SessionFailureEvent["stage"];
          reason?: SessionFailureEvent["reason"];
          httpStatus?: number;
        }
      | {
          event: "response";
          requestId: string;
          action?: "open" | "refresh";
          trigger?: SessionFailureEvent["trigger"];
          httpStatus: number;
          provider?: string;
          reason?: string;
        },
  ) => {
    const details = {
      service: "session_api",
      event: event.event,
      requestId: event.requestId,
      action: event.action,
      trigger: event.trigger,
      ...(event.event === "failure"
        ? {
            stage: event.stage,
            reason: event.reason,
            httpStatus: event.httpStatus,
          }
        : event.event === "response"
        ? {
            httpStatus: event.httpStatus,
            provider: event.provider,
            reason: event.reason,
          }
        : {}),
    };
    const line = JSON.stringify(details) + "\n";
    const diagnosticFile = environment.VSCODE_SESSION_DIAGNOSTIC_FILE;
    if (diagnosticFile) {
      try {
        if (statSync(diagnosticFile).size >= 8192) return;
        appendFileSync(diagnosticFile, line, { encoding: "utf8", mode: 0o600 });
        return;
      } catch {
        // Keep the API response stable if local diagnostics cannot be written.
      }
    }
    console.warn(line.trimEnd());
  };
  const reportFailure = (event: SessionFailureEvent) =>
    writeDiagnostic({ ...event, event: "failure" });

  return {
    name: "vscode-session-api",
    // Serve the mock document before vite-plugin-html's SPA history rewrite.
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] === "/mock-vscode.html") {
          void readFile(
            path.resolve(__dirname, "../public/mock-vscode.html"),
            "utf8",
          ).then(
            (html) => {
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.setHeader("Cache-Control", "no-store");
              res.end(html);
            },
            () => {
              res.statusCode = 503;
              res.end("Mock preview unavailable");
            },
          );
          return;
        }
        const requestUrl = new URL(req.url ?? "/", "https://localhost");
        if (requestUrl.pathname !== "/api/vscode/session") {
          return next();
        }

        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");

        const respond = (statusCode: number, body: unknown) => {
          res.statusCode = statusCode;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          if (statusCode === 405) {
            res.setHeader("Allow", "POST");
          }
          res.end(JSON.stringify(body));
        };

        const contentType = (expected: string) => {
          const value = req.headers["content-type"];
          return (
            typeof value === "string" &&
            value.split(";")[0].trim().toLowerCase() === expected
          );
        };

        const requestContext = createSessionRequestContext(
          req.headers["x-vscode-session-request-id"],
          req.headers["x-vscode-session-trigger"],
        );

        if (gated) {
          if (!access) {
            writeDiagnostic({
              event: "failure",
              requestId: requestContext.requestId,
              trigger: requestContext.trigger,
              stage: "provider",
              reason: "configuration_unavailable",
              httpStatus: 503,
            });
            respond(503, { error: "session_unavailable" });
            return;
          }
          const requestHost = req.headers.host ?? req.headers[":authority"];
          const hostAllowed = access.permitsHost(requestHost);
          const originAllowed =
            req.method !== "POST" || access.permitsOrigin(req.headers.origin);
          if (!hostAllowed || !originAllowed) {
            respond(403, { error: "access_denied" });
            return;
          }

          if (
            requestUrl.searchParams.get("access") === "status" &&
            requestUrl.searchParams.size === 1 &&
            req.method === "GET"
          ) {
            if (access.hasSession(req.headers.cookie)) {
              respond(200, { authorized: true });
            } else {
              respond(401, { error: "access_required" });
            }
            return;
          }
          const accessPage = requestUrl.searchParams.get("access") === "1";
          if (accessPage) {
            if (requestUrl.searchParams.size !== 1) {
              respond(404, { error: "invalid_request" });
              return;
            }
            if (req.method === "GET") {
              res.statusCode = 200;
              res.setHeader("Referrer-Policy", "same-origin");
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.setHeader(
                "Content-Security-Policy",
                "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
              );
              res.end(editorAccessPage);
              return;
            }
            if (req.method !== "POST") {
              respond(405, { error: "method_not_allowed" });
              return;
            }
            if (!contentType("application/x-www-form-urlencoded")) {
              respond(415, { error: "invalid_request" });
              return;
            }
            const formChunks: Buffer[] = [];
            let formSize = 0;
            req.on("data", (chunk: Buffer) => {
              formSize += chunk.length;
              if (formSize > 4096 && !res.writableEnded) {
                respond(413, { error: "invalid_request" });
                req.destroy();
                return;
              }
              formChunks.push(chunk);
            });
            req.on("end", () => {
              if (res.writableEnded) return;
              const form = new URLSearchParams(
                Buffer.concat(formChunks).toString("utf8"),
              );
              const cookie =
                form.size === 1
                  ? access.authenticate({ accessKey: form.get("accessKey") })
                  : null;
              if (!cookie) {
                respond(401, { error: "access_required" });
                return;
              }
              res.setHeader("Referrer-Policy", "same-origin");
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.setHeader(
                "Content-Security-Policy",
                "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
              );
              res.setHeader("Set-Cookie", cookie);
              res.end(editorAccessGrantedPage);
            });
            return;
          }
          if (requestUrl.searchParams.size !== 0) {
            respond(404, { error: "invalid_request" });
            return;
          }
          if (req.method === "POST") {
            if (!access.hasSession(req.headers.cookie)) {
              respond(401, { error: "access_required" });
              return;
            }
            if (!contentType("application/json")) {
              respond(415, { error: "invalid_request" });
              return;
            }
          }
        }

        if (req.method !== "POST") {
          void handleVscodeSessionRequest(
            req.method,
            undefined,
            provider,
            reportFailure,
          ).then(({ statusCode, body }) => respond(statusCode, body));
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        let tooLarge = false;
        req.on("data", (chunk: Buffer) => {
          if (tooLarge) {
            return;
          }
          size += chunk.length;
          if (size > 4096) {
            tooLarge = true;
            respond(413, { error: "invalid_request" });
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", async () => {
          if (tooLarge || res.writableEnded) {
            return;
          }

          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            respond(400, { error: "invalid_request" });
            return;
          }

          const context = requestContext;
          if (
            body &&
            typeof body === "object" &&
            !Array.isArray(body) &&
            ((body as { action?: unknown }).action === "open" ||
              (body as { action?: unknown }).action === "refresh")
          ) {
            writeDiagnostic({
              event: "request",
              requestId: context.requestId,
              trigger: context.trigger,
              action: (body as { action: "open" | "refresh" }).action,
            });
          }
          const result = await handleVscodeSessionRequest(
            req.method,
            body,
            provider,
            reportFailure,
            context,
          );
          writeDiagnostic({
            event: "response",
            requestId: context.requestId,
            trigger: context.trigger,
            action:
              body &&
              typeof body === "object" &&
              !Array.isArray(body) &&
              ((body as { action?: unknown }).action === "open" ||
                (body as { action?: unknown }).action === "refresh")
                ? (body as { action: "open" | "refresh" }).action
                : undefined,
            httpStatus: result.statusCode,
            provider:
              "provider" in result.body ? result.body.provider : undefined,
            reason: "error" in result.body ? result.body.error : undefined,
          });
          respond(result.statusCode, result.body);
        });
        req.on("error", () => {
          if (!res.writableEnded) {
            respond(400, { error: "invalid_request" });
          }
        });
      });
    },
  };
};

/**
 * Collects into `lazyChunkFileNames` the chunks reachable only via a dynamic
 * import of a module matching `moduleRegex`, so we can exclude them from the
 * PWA precache. Needed for large lazy deps that Rollup splits into many
 * arbitrarily named chunks (e.g. mermaid), which `globIgnores` can't target.
 *
 * With `listName`, their file names are also emitted as a JSON asset that
 * index.html points to (`<meta name={listName} content={fileName}>`), for the
 * app to cache them when it needs them.
 */
const lazyChunksPlugin = (
  moduleRegex: RegExp,
  lazyChunkFileNames: Set<string>,
  listName?: string,
): Plugin => ({
  name: "excalidraw-lazy-chunks",
  apply: "build",
  generateBundle(_options, bundle) {
    const chunks = new Map<string, Rollup.OutputChunk>();
    for (const file of Object.values(bundle)) {
      if (file.type === "chunk") {
        chunks.set(file.fileName, file);
      }
    }

    // the dynamically imported module may share its chunk with its deps
    // (no `facadeModuleId` then), so match on any contained module
    const isLazyRoot = (chunk: Rollup.OutputChunk) =>
      chunk.isDynamicEntry &&
      !chunk.isEntry &&
      chunk.moduleIds.some((id) => moduleRegex.test(id));

    const collectReachable = (
      roots: Rollup.OutputChunk[],
      skipDynamicImport: (chunk: Rollup.OutputChunk) => boolean,
    ) => {
      const reachable = new Set<string>();
      const stack = [...roots];
      while (stack.length) {
        const chunk = stack.pop()!;
        if (reachable.has(chunk.fileName)) {
          continue;
        }
        reachable.add(chunk.fileName);
        // static imports are always followed: they're needed whenever the
        // importing chunk is loaded
        for (const fileName of chunk.imports) {
          const next = chunks.get(fileName);
          if (next) {
            stack.push(next);
          }
        }
        for (const fileName of chunk.dynamicImports) {
          const next = chunks.get(fileName);
          if (next && !skipDynamicImport(next)) {
            stack.push(next);
          }
        }
      }
      return reachable;
    };

    const lazyRoots = [...chunks.values()].filter(isLazyRoot);
    if (!lazyRoots.length) {
      this.warn(`no lazy-loaded chunk found for ${moduleRegex}`);
    }

    // anything also reachable without dynamically importing the lazy roots
    // (e.g. deps shared with the main bundle, or a lazy root that Rollup
    // merged into a statically imported chunk) must stay precached
    const reachableOtherwise = collectReachable(
      [...chunks.values()].filter((chunk) => chunk.isEntry),
      isLazyRoot,
    );

    for (const chunk of lazyRoots) {
      if (reachableOtherwise.has(chunk.fileName)) {
        this.warn(
          `${chunk.fileName} (matching ${moduleRegex}) is reachable without a dynamic import, so it's not lazy-loaded and stays precached`,
        );
      }
    }

    lazyChunkFileNames.clear();
    for (const fileName of collectReachable(lazyRoots, () => false)) {
      if (!reachableOtherwise.has(fileName)) {
        lazyChunkFileNames.add(fileName);
      }
    }

    if (listName) {
      this.emitFile({
        type: "asset",
        name: `${listName}.json`,
        source: JSON.stringify([...lazyChunkFileNames]),
      });
    }
  },
  // "post" handlers run in Vite's HTML plugin's `generateBundle`, after ours
  transformIndexHtml: {
    order: "post",
    handler: (_html, { bundle }) => {
      if (!listName) {
        return;
      }
      const list = Object.values(bundle ?? {}).find(
        (file) => file.type === "asset" && file.name === `${listName}.json`,
      );
      if (!list) {
        throw new Error(`${listName}.json wasn't emitted`);
      }
      return [
        {
          tag: "meta",
          attrs: { name: listName, content: list.fileName },
          injectTo: "head",
        },
      ];
    },
  },
});

export default defineConfig(({ mode }) => {
  // To load .env variables
  const envVars = loadEnv(mode, `../`, [
    "VITE_",
    "VSCODE_SESSION_PROVIDER",
    "LOCAL_CODE_SERVER_HOST",
    "LOCAL_VSCODE_GATEWAY_ENABLED",
  ]);
  const localVscodeGatewayEnabled =
    envVars.LOCAL_VSCODE_GATEWAY_ENABLED === "true" ||
    process.env.LOCAL_VSCODE_GATEWAY_ENABLED === "true";
  const localHttpsEnabled = process.env.LOCAL_VSCODE_HTTPS_ENABLED === "true";
  const localTlsCert = process.env.LOCAL_VSCODE_TLS_CERT_FILE;
  const localTlsKey = process.env.LOCAL_VSCODE_TLS_KEY_FILE;
  if (localHttpsEnabled && (!localTlsCert || !localTlsKey)) {
    throw new Error("Local HTTPS requires a certificate and key file.");
  }
  // mermaid (+ its many deps & per-diagram chunks) is lazy-loaded and large,
  // so we don't precache it (the app caches it once the TTD dialog is opened,
  // see `cacheMermaidChunks`). Populated at build time by `lazyChunksPlugin`.
  const mermaidChunkFileNames = new Set<string>();
  // https://vitejs.dev/config/
  return {
    server: {
      port: Number(envVars.VITE_APP_PORT || 3000),
      ...(localVscodeGatewayEnabled || localHttpsEnabled
        ? { host: "127.0.0.1", strictPort: true }
        : {}),
      ...(localHttpsEnabled
        ? {
            https: {
              cert: readFileSync(localTlsCert!),
              key: readFileSync(localTlsKey!),
            },
          }
        : {}),
      // open the browser
      open: !localVscodeGatewayEnabled,
    },
    // We need to specify the envDir since now there are no
    //more located in parallel with the vite.config.ts file but in parent dir
    envDir: "../",
    resolve: {
      alias: [
        {
          find: /^@excalidraw\/common$/,
          replacement: path.resolve(
            __dirname,
            "../packages/common/src/index.ts",
          ),
        },
        {
          find: /^@excalidraw\/common\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/common/src/$1"),
        },
        {
          find: /^@excalidraw\/element$/,
          replacement: path.resolve(
            __dirname,
            "../packages/element/src/index.ts",
          ),
        },
        {
          find: /^@excalidraw\/element\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/element/src/$1"),
        },
        {
          find: /^@excalidraw\/excalidraw$/,
          replacement: path.resolve(
            __dirname,
            "../packages/excalidraw/index.tsx",
          ),
        },
        {
          find: /^@excalidraw\/excalidraw\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/excalidraw/$1"),
        },
        {
          find: /^@excalidraw\/math$/,
          replacement: path.resolve(__dirname, "../packages/math/src/index.ts"),
        },
        {
          find: /^@excalidraw\/math\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/math/src/$1"),
        },
        {
          find: /^@excalidraw\/utils$/,
          replacement: path.resolve(
            __dirname,
            "../packages/utils/src/index.ts",
          ),
        },
        {
          find: /^@excalidraw\/utils\/(.*?)/,
          replacement: path.resolve(__dirname, "../packages/utils/src/$1"),
        },
        {
          find: /^@excalidraw\/fractional-indexing$/,
          replacement: path.resolve(
            __dirname,
            "../packages/fractional-indexing/src/index.ts",
          ),
        },
        {
          find: /^@excalidraw\/laser-pointer$/,
          replacement: path.resolve(
            __dirname,
            "../packages/laser-pointer/src/index.ts",
          ),
        },
      ],
    },
    build: {
      outDir: "build",
      rollupOptions: {
        output: {
          assetFileNames(chunkInfo) {
            if (chunkInfo?.name?.endsWith(".woff2")) {
              const family = chunkInfo.name.split("-")[0];
              return `fonts/${family}/[name][extname]`;
            }

            return "assets/[name]-[hash][extname]";
          },
          // Creating separate chunk for locales except for en and percentages.json so they
          // can be cached at runtime and not merged with
          // app precache. en.json and percentages.json are needed for first load
          // or fallback hence not clubbing with locales so first load followed by offline mode works fine. This is how CRA used to work too.
          manualChunks(id) {
            // Bundler runtime helpers (dynamic import preloading, CJS interop)
            // would otherwise live in the main bundle, and every lazy chunk
            // importing them would get a new file name with each deploy. Tabs
            // still running the previous version would then fail to load
            // non-precached lazy chunks (e.g. mermaid) after a deploy.
            if (
              id === "\0vite/preload-helper.js" ||
              id === "\0commonjsHelpers.js"
            ) {
              return "bundler-helpers";
            }

            if (
              id.includes("packages/excalidraw/locales") &&
              id.match(/en.json|percentages.json/) === null
            ) {
              const index = id.indexOf("locales/");
              // Taking the substring after "locales/"
              return `locales/${id.substring(index + 8)}`;
            }

            if (id.includes("@codemirror/") || id.includes("@lezer/")) {
              return "codemirror.chunk";
            }
          },
        },
      },
      sourcemap: true,
      // don't auto-inline small assets (i.e. fonts hosted on CDN)
      assetsInlineLimit: 0,
    },
    plugins: [
      vscodeSessionApiPlugin({
        VSCODE_SESSION_PROVIDER:
          envVars.VSCODE_SESSION_PROVIDER ??
          process.env.VSCODE_SESSION_PROVIDER,
        VSCODE_SESSION_ORIGIN: process.env.VSCODE_SESSION_ORIGIN,
        VSCODE_SESSION_ACCESS_KEY: process.env.VSCODE_SESSION_ACCESS_KEY,
        VSCODE_SESSION_DIAGNOSTIC_FILE:
          process.env.VSCODE_SESSION_DIAGNOSTIC_FILE,
        OPENLABS_TOKEN: process.env.OPENLABS_TOKEN,
        OPENLABS_EXPECTED_SANDBOX_CREATED_AT:
          process.env.OPENLABS_EXPECTED_SANDBOX_CREATED_AT,
        OPENLABS_INITIAL_PREVIEW_URL: process.env.OPENLABS_INITIAL_PREVIEW_URL,
        OPENLABS_INITIAL_PREVIEW_EXPIRES_AT:
          process.env.OPENLABS_INITIAL_PREVIEW_EXPIRES_AT,
        OPENLABS_SANDBOX_LIFECYCLE_ENABLED:
          process.env.OPENLABS_SANDBOX_LIFECYCLE_ENABLED,
        OPENLABS_ALLOW_NEW_SANDBOX: process.env.OPENLABS_ALLOW_NEW_SANDBOX,
        OPENLABS_CODE_SERVER_AUTH_ENABLED:
          process.env.OPENLABS_CODE_SERVER_AUTH_ENABLED,
        OPENLABS_CODE_SERVER_AUTH_MODE:
          process.env.OPENLABS_CODE_SERVER_AUTH_MODE,
        OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED:
          process.env.OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED,
        VSCODE_GATEWAY_PUBLIC_URL: process.env.VSCODE_GATEWAY_PUBLIC_URL,
        VSCODE_GATEWAY_CONTROL_URL: process.env.VSCODE_GATEWAY_CONTROL_URL,
        VSCODE_GATEWAY_CONTROL_TOKEN: process.env.VSCODE_GATEWAY_CONTROL_TOKEN,
        VSCODE_GATEWAY_CONTROL_CA_FILE:
          process.env.VSCODE_GATEWAY_CONTROL_CA_FILE,
        LOCAL_CODE_SERVER_HOST:
          envVars.LOCAL_CODE_SERVER_HOST ?? process.env.LOCAL_CODE_SERVER_HOST,
        LOCAL_VSCODE_GATEWAY_ENABLED: localVscodeGatewayEnabled
          ? "true"
          : undefined,
      }),
      Sitemap({
        hostname: "https://excalidraw.com",
        outDir: "build",
        exclude: ["/404"],
        changefreq: "monthly",
        // its static in public folder
        generateRobotsTxt: false,
      }),
      woff2BrowserPlugin(),
      lazyChunksPlugin(
        /[\\/]node_modules[\\/]@excalidraw[\\/]mermaid-to-excalidraw[\\/]/,
        mermaidChunkFileNames,
        MERMAID_CHUNKS_LIST_NAME,
      ),
      react(),
      checker({
        typescript: true,
        eslint:
          envVars.VITE_APP_ENABLE_ESLINT === "false"
            ? undefined
            : { lintCommand: 'eslint "./**/*.{js,ts,tsx}"' },
        overlay: {
          initialIsOpen: envVars.VITE_APP_COLLAPSE_OVERLAY === "false",
          badgeStyle: "margin-bottom: 4rem; margin-left: 1rem",
        },
      }),
      svgrPlugin(),
      ViteEjsPlugin(),
      VitePWA({
        registerType: "autoUpdate",
        devOptions: {
          /* set this flag to true to enable in Development mode */
          enabled: envVars.VITE_APP_ENABLE_PWA === "true",
        },

        workbox: {
          // Serve the cached app shell only for the paths the app lives on
          // (matched against pathname + search). Anything else goes to the
          // network, so that unknown paths get the server's 404.
          // To add a path, add it to APP_ROUTES.
          navigateFallbackAllowlist: [
            /^\/(\?|$)/,
            ...Object.values(APP_ROUTES).map(
              (route) => new RegExp(`^${route}(\\?|$)`),
            ),
          ],
          // don't precache fonts, locales and separate chunks
          globIgnores: [
            "404.html",
            "fonts.css",
            "**/locales/**",
            "service-worker.js",
            "**/*.chunk-*.js",
            // CodeMirrorEditor can't be assigned a `.chunk` name via
            // manualChunks because Rollup would hoist shared deps (React)
            // via a static import from the main bundle, defeating lazy
            // loading. So we exclude it by name instead.
            "**/CodeMirrorEditor-*.js",
            // lazy-loaded Firebase SDK, only needed for collab/sharing, which
            // require network anyway
            "**/firebaseSDK-*.js",
          ],
          // mermaid chunks are excluded here rather than via `globIgnores`
          // as their file names are arbitrary
          manifestTransforms: [
            (entries) => ({
              manifest: entries.filter(
                (entry) => !mermaidChunkFileNames.has(entry.url),
              ),
              warnings: [],
            }),
          ],
          runtimeCaching: [
            {
              urlPattern: new RegExp(".+.woff2"),
              handler: "CacheFirst",
              options: {
                cacheName: "fonts",
                expiration: {
                  maxEntries: 1000,
                  maxAgeSeconds: 60 * 60 * 24 * 90, // 90 days
                },
                cacheableResponse: {
                  // 0 to cache "opaque" responses from cross-origin requests (i.e. CDN)
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: new RegExp("fonts.css"),
              handler: "StaleWhileRevalidate",
              options: {
                cacheName: "fonts",
                expiration: {
                  maxEntries: 50,
                },
              },
            },
            {
              urlPattern: new RegExp("locales/[^/]+.js"),
              handler: "CacheFirst",
              options: {
                cacheName: "locales",
                expiration: {
                  maxEntries: 50,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // <== 30 days
                },
              },
            },
            {
              urlPattern: new RegExp("(.chunk-.+|CodeMirrorEditor-.+)\\.js"),
              handler: "CacheFirst",
              options: {
                cacheName: "chunk",
                expiration: {
                  maxEntries: 50,
                  maxAgeSeconds: 60 * 60 * 24 * 90, // <== 90 days
                },
              },
            },
            {
              urlPattern: new RegExp("/assets/[^/]+\\.js$"),
              handler: "CacheFirst",
              options: {
                cacheName: "lazy-chunks",
                expiration: {
                  maxEntries: 200,
                  maxAgeSeconds: 60 * 60 * 24 * 90, // <== 90 days
                },
              },
            },
          ],
          maximumFileSizeToCacheInBytes: 2.3 * 1024 ** 2, // 2.3MB
        },
        manifest: {
          short_name: "Excalidraw",
          name: "Excalidraw",
          description:
            "Excalidraw is a whiteboard tool that lets you easily sketch diagrams that have a hand-drawn feel to them.",
          icons: [
            {
              src: "android-chrome-192x192.png",
              sizes: "192x192",
              type: "image/png",
            },
            {
              src: "apple-touch-icon.png",
              type: "image/png",
              sizes: "180x180",
            },
            {
              src: "favicon-32x32.png",
              sizes: "32x32",
              type: "image/png",
            },
            {
              src: "favicon-16x16.png",
              sizes: "16x16",
              type: "image/png",
            },
          ],
          start_url: "/",
          id: "excalidraw",
          display: "standalone",
          theme_color: "#121212",
          background_color: "#ffffff",
          file_handlers: [
            {
              action: "/",
              accept: {
                "application/vnd.excalidraw+json": [".excalidraw"],
              },
            },
          ],
          screenshots: [
            {
              src: "/screenshots/virtual-whiteboard.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/wireframe.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/illustration.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/shapes.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/collaboration.png",
              type: "image/png",
              sizes: "462x945",
            },
            {
              src: "/screenshots/export.png",
              type: "image/png",
              sizes: "462x945",
            },
          ],
        },
      }),
      createHtmlPlugin({
        minify: true,
      }),
    ],
    publicDir: "../public",
  };
});
