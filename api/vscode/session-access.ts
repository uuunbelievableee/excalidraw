import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const COOKIE = "__Host-ai-builder-editor";
const SESSION_SECONDS = 60 * 60;
const ACCESS_URL = "/api/vscode/session?access=1";

const equal = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

const parseOrigin = (value: string | undefined) => {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" && value === url.origin ? value : null;
  } catch {
    return null;
  }
};

export const editorAccessPage = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>编辑器访问授权</title>
<h1>编辑器访问授权</h1>
<form method="post" action="${ACCESS_URL}">
<label>访问密钥 <input type="password" name="accessKey" autocomplete="off" required maxlength="64"></label>
<button type="submit">授权</button>
</form>
<p>授权后，返回白板重新连接编辑器。</p>
</html>`;

export const editorAccessGrantedPage = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>编辑器访问已授权</title>
<h1>编辑器访问已授权</h1><p>返回白板，点击重新连接。</p>
<a href="/">打开白板</a></html>`;

export const createSessionAccess = (environment: NodeJS.ProcessEnv) => {
  const origin = parseOrigin(environment.VSCODE_SESSION_ORIGIN);
  const key = environment.VSCODE_SESSION_ACCESS_KEY;
  if (!origin || !key || !/^[a-f0-9]{64}$/.test(key)) {
    return null;
  }

  const sign = (payload: string) =>
    createHmac("sha256", Buffer.from(key, "hex"))
      .update(`ai-builder/editor/v1\n${origin}\n${payload}`)
      .digest("base64url");

  const sessionIdentity = (header: unknown) => {
    if (typeof header !== "string" || header.length > 8192) {
      return null;
    }
    const cookies = header
      .split(/;\s*/)
      .filter((value) => value.startsWith(`${COOKIE}=`));
    if (cookies.length !== 1) {
      return null;
    }
    const match = /^(\d{1,12})\.([\w-]{22})\.([\w-]{43})$/.exec(
      cookies[0].slice(COOKIE.length + 1),
    );
    if (!match) {
      return null;
    }
    const [, expires, nonce, signature] = match;
    const remaining = Number(expires) - Math.floor(Date.now() / 1000);
    if (
      remaining <= 0 ||
      remaining > SESSION_SECONDS ||
      !equal(signature, sign(`${expires}.${nonce}`))
    )
      return null;
    return {
      binding: sign(`editor-launch\n${expires}.${nonce}`),
      expiresAtMs: Number(expires) * 1000,
    };
  };

  return {
    permitsHost: (host: unknown) => host === new URL(origin).host,
    permitsOrigin: (requestOrigin: unknown) => requestOrigin === origin,
    authenticate(body: unknown): string | null {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return null;
      }
      const input = Object.entries(body);
      if (
        input.length !== 1 ||
        input[0][0] !== "accessKey" ||
        typeof input[0][1] !== "string" ||
        !/^[a-f0-9]{64}$/.test(input[0][1]) ||
        !equal(input[0][1], key)
      ) {
        return null;
      }
      const payload = `${
        Math.floor(Date.now() / 1000) + SESSION_SECONDS
      }.${randomBytes(16).toString("base64url")}`;
      return `${COOKIE}=${payload}.${sign(
        payload,
      )}; Path=/; Max-Age=${SESSION_SECONDS}; Secure; HttpOnly; SameSite=Strict`;
    },
    sessionIdentity,
    hasSession: (header: unknown) => sessionIdentity(header) !== null,
  };
};
