import { useEffect, useRef, useState } from "react";

type SessionAction = "open" | "refresh";
type SessionTrigger =
  | "component_mount"
  | "user_open"
  | "user_refresh"
  | "lease_timer";

type SessionResult = Readonly<{
  status: number;
  ok: boolean;
  data: unknown;
  parseFailed: boolean;
}>;
type SessionRequest = { requestId: string; result: Promise<SessionResult> };
type VscodeEmbedEvent =
  | "session_rejected"
  | "request_failed"
  | "request_cancelled"
  | "component_remounted"
  | "iframe_rendered"
  | "render_failed";
type VscodeEmbedReason =
  | "access_required"
  | "response_parse_failed"
  | "http_failure"
  | "response_structure_invalid"
  | "preview_url_rejected"
  | "preview_url_origin_mismatch"
  | "preview_url_invalid"
  | "expiration_invalid"
  | "preview_expired"
  | "invalid_endpoint"
  | "request_failed"
  | "iframe_render_failed";
const inFlightRequests = new Map<string, SessionRequest>();
const failedMountRefreshes = new Map<
  string,
  { at: number; accessRequired: boolean; requestId: string }
>();

const logVscodeEmbedDiagnostic = (
  requestId: string,
  event: VscodeEmbedEvent,
  reason?: VscodeEmbedReason,
  httpStatus?: number,
) => {
  console.warn(
    "VSCODE_EMBED_DIAGNOSTIC " +
      JSON.stringify({
        service: "vscode_embed",
        requestId,
        event,
        ...(reason ? { reason } : {}),
        ...(httpStatus ? { httpStatus } : {}),
      }),
  );
};

export const requestVscodeSessionOnce = (
  ownerWindow: Window,
  endpoint: string,
  elementId: string,
  action: SessionAction,
  trigger: SessionTrigger,
  requestId = ownerWindow.crypto.randomUUID().replaceAll("-", ""),
) => {
  const key = JSON.stringify([endpoint, elementId, action, trigger]);
  const existing = inFlightRequests.get(key);
  if (existing) return existing;

  const result = ownerWindow
    .fetch(endpoint, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Vscode-Session-Request-Id": requestId,
        "X-Vscode-Session-Trigger": trigger,
      },
      body: JSON.stringify({ action }),
    })
    .then(async (response): Promise<SessionResult> => {
      // The body is a single-use stream. Parse once before sharing with effects
      // that can be cleaned up and mounted again while this request is pending.
      let data: unknown;
      let parseFailed = false;
      if (response.status !== 401) {
        try {
          data = await response.json();
        } catch {
          parseFailed = true;
        }
      }
      return { status: response.status, ok: response.ok, data, parseFailed };
    });
  const request = { requestId, result };
  inFlightRequests.set(key, request);
  void result.then(
    () => {
      if (inFlightRequests.get(key) === request) inFlightRequests.delete(key);
    },
    () => {
      if (inFlightRequests.get(key) === request) inFlightRequests.delete(key);
    },
  );
  return request;
};

type SessionResponse = {
  status: "ready";
  provider:
    | "mock"
    | "openlabs"
    | "local-code-server"
    | "same-site-gateway"
    | "openlabs-ticket";
  previewUrl: string;
  expiresAt: string;
};

const isSessionResponse = (value: unknown): value is SessionResponse => {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const session = value as Partial<SessionResponse>;
  return (
    session.status === "ready" &&
    (session.provider === "mock" ||
      session.provider === "openlabs" ||
      session.provider === "local-code-server" ||
      session.provider === "same-site-gateway" ||
      session.provider === "openlabs-ticket") &&
    typeof session.previewUrl === "string" &&
    typeof session.expiresAt === "string"
  );
};

const resolvePreviewUrl = (
  ownerWindow: Window,
  previewUrl: string,
  provider: SessionResponse["provider"],
): { url: string | null; reason?: VscodeEmbedReason } => {
  try {
    const url = ownerWindow.document.createElement("a");
    url.href = previewUrl;
    if (provider === "openlabs-ticket") {
      const parsed = new URL(url.href);
      return parsed.origin === ownerWindow.location.origin &&
        parsed.protocol === "https:" &&
        parsed.pathname === "/api/vscode/session" &&
        /^\?launch=[a-f0-9]{64}$/.test(parsed.search) &&
        !parsed.hash &&
        !parsed.username &&
        !parsed.password
        ? { url: parsed.href }
        : { url: null, reason: "preview_url_rejected" };
    }
    const isSameOriginLocalPreview =
      ownerWindow.location.protocol === "http:" &&
      url.origin === ownerWindow.location.origin;
    const isLocalCodeServer =
      provider === "local-code-server" &&
      ownerWindow.location.protocol === "http:" &&
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      (url.port === "8080" || url.port === "3001");

    if (
      (url.protocol !== "https:" &&
        !isSameOriginLocalPreview &&
        !isLocalCodeServer) ||
      (provider === "openlabs" && url.origin === ownerWindow.location.origin) ||
      url.username ||
      url.password
    ) {
      return {
        url: null,
        reason:
          url.username || url.password
            ? "preview_url_rejected"
            : "preview_url_origin_mismatch",
      };
    }

    return { url: url.href };
  } catch {
    return { url: null, reason: "preview_url_invalid" };
  }
};

export const VscodeEmbed = ({
  elementId,
  sessionEndpoint,
  initialRequest,
}: {
  elementId: string;
  sessionEndpoint: string;
  initialRequest?: SessionRequest;
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const initialRequestRef = useRef(initialRequest);
  const lastRequestId = useRef<string | null>(null);
  // Keep the preview capability in runtime state; the scene stores sessionEndpoint.
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [message, setMessage] = useState("正在连接 VS Code 服务…");

  const [accessRequired, setAccessRequired] = useState(false);
  const [canOpen, setCanOpen] = useState(false);
  const [attempt, setAttempt] = useState<{
    action: SessionAction;
    trigger: SessionTrigger;
  } | null>(null);

  useEffect(() => {
    const ownerWindow = rootRef.current?.ownerDocument.defaultView;
    if (!ownerWindow) {
      setMessage("无法连接 VS Code 服务");
      return;
    }

    let cancelled = false;
    let refreshTimer: number | undefined;
    let activeRequestId = ownerWindow.crypto.randomUUID().replaceAll("-", "");
    let activeRequestPending = false;
    let activeHttpStatus: number | undefined;

    const requestSession = async (
      action: SessionAction,
      trigger: SessionTrigger,
    ) => {
      setAccessRequired(false);
      setCanOpen(false);
      const mountFailureAt = failedMountRefreshes.get(elementId);
      if (
        action === "refresh" &&
        trigger === "component_mount" &&
        mountFailureAt !== undefined &&
        Date.now() - mountFailureAt.at < 10_000
      ) {
        logVscodeEmbedDiagnostic(
          mountFailureAt.requestId,
          "component_remounted",
        );
        if (mountFailureAt.accessRequired) {
          setAccessRequired(true);
          setMessage("请先授权编辑器访问。");
        } else {
          setCanOpen(true);
          setMessage("VS Code 服务暂不可用；可手动重新连接。");
        }
        return;
      }
      try {
        const endpoint = ownerWindow.document.createElement("a");
        endpoint.href = sessionEndpoint;
        if (endpoint.origin !== ownerWindow.location.origin) {
          throw new Error("invalid_endpoint");
        }

        const request =
          (action === "open" &&
            trigger === "user_open" &&
            initialRequestRef.current) ||
          requestVscodeSessionOnce(
            ownerWindow,
            endpoint.href,
            elementId,
            action,
            trigger,
            activeRequestId,
          );
        activeRequestId = request.requestId;
        lastRequestId.current = request.requestId;
        activeRequestPending = true;
        const response = await request.result;
        if (initialRequestRef.current === request)
          initialRequestRef.current = undefined;
        activeHttpStatus = response.status;
        activeRequestPending = false;
        if (cancelled) {
          logVscodeEmbedDiagnostic(request.requestId, "request_cancelled");
          return;
        }
        if (response.status === 401 && !cancelled) {
          if (action === "refresh" && trigger === "component_mount") {
            failedMountRefreshes.set(elementId, {
              at: Date.now(),
              accessRequired: true,
              requestId: request.requestId,
            });
          }
          logVscodeEmbedDiagnostic(
            request.requestId,
            "session_rejected",
            "access_required",
            response.status,
          );
          setPreviewUrl(null);
          setAccessRequired(true);
          setMessage("请先授权编辑器访问。");
          return;
        }
        const data = response.data;
        if (response.parseFailed) {
          throw new Error("response_parse_failed");
        }

        if (!response.ok) {
          if (response.status === 503 && action === "refresh" && !cancelled) {
            setCanOpen(true);
          }
          throw new Error("http_failure");
        }
        if (!isSessionResponse(data)) {
          throw new Error("response_structure_invalid");
        }

        failedMountRefreshes.delete(elementId);

        const resolvedPreview = resolvePreviewUrl(
          ownerWindow,
          data.previewUrl,
          data.provider,
        );
        const expiresAt = Date.parse(data.expiresAt);
        if (!resolvedPreview.url) {
          throw new Error(resolvedPreview.reason || "preview_url_invalid");
        }
        if (!Number.isFinite(expiresAt)) {
          throw new Error("expiration_invalid");
        }
        if (expiresAt <= Date.now()) {
          throw new Error("preview_expired");
        }

        if (cancelled) {
          logVscodeEmbedDiagnostic(request.requestId, "request_cancelled");
          return;
        }

        setPreviewUrl(resolvedPreview.url);
        setMessage(
          data.provider === "mock"
            ? "模拟服务已连接；未启动云端编辑器。"
            : data.provider === "local-code-server"
            ? "本地认证网关已连接；请依次完成网关与 code-server 的密码验证。"
            : data.provider === "openlabs-ticket"
            ? "已授权，正在加载云端编辑器。"
            : data.provider === "same-site-gateway"
            ? "受保护网关已连接；请先完成网关访问验证，再使用 code-server 密码登录。"
            : "OpenLabs 预览已返回；正在加载云端编辑器。",
        );

        if (refreshTimer !== undefined) {
          ownerWindow.clearTimeout(refreshTimer);
        }
        const remaining = expiresAt - Date.now();
        const refreshIn = Math.max(remaining / 2, remaining - 30_000);
        refreshTimer = ownerWindow.setTimeout(
          () => void requestSession("refresh", "lease_timer"),
          refreshIn,
        );
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "request_failed";
        const diagnosticReason: VscodeEmbedReason =
          reason === "response_parse_failed" ||
          reason === "http_failure" ||
          reason === "response_structure_invalid" ||
          reason === "preview_url_rejected" ||
          reason === "preview_url_origin_mismatch" ||
          reason === "preview_url_invalid" ||
          reason === "expiration_invalid" ||
          reason === "preview_expired" ||
          reason === "invalid_endpoint"
            ? reason
            : "request_failed";
        if (activeRequestId) {
          logVscodeEmbedDiagnostic(
            activeRequestId,
            cancelled ? "request_cancelled" : "request_failed",
            diagnosticReason,
            activeHttpStatus,
          );
        }
        if (
          !cancelled &&
          action === "refresh" &&
          trigger === "component_mount"
        ) {
          failedMountRefreshes.set(elementId, {
            at: Date.now(),
            accessRequired: false,
            requestId: activeRequestId,
          });
        }
        if (!cancelled) {
          setPreviewUrl(null);
          setMessage("VS Code 服务暂不可用，请稍后重新打开此元素。");
        }
      }
    };

    void requestSession(
      attempt?.action ?? (initialRequestRef.current ? "open" : "refresh"),
      attempt?.trigger ??
        (initialRequestRef.current ? "user_open" : "component_mount"),
    );

    return () => {
      cancelled = true;
      if (activeRequestId && activeRequestPending) {
        logVscodeEmbedDiagnostic(activeRequestId, "request_cancelled");
      }
      if (refreshTimer !== undefined) {
        ownerWindow.clearTimeout(refreshTimer);
      }
    };
  }, [attempt, elementId, sessionEndpoint]);

  useEffect(() => {
    if (!previewUrl) return;
    const requestId = lastRequestId.current;
    if (!requestId) return;
    if (
      !rootRef.current?.querySelector(
        "iframe[data-testid='vscode-preview-iframe']",
      )
    ) {
      logVscodeEmbedDiagnostic(
        requestId,
        "render_failed",
        "iframe_render_failed",
      );
      return;
    }
    logVscodeEmbedDiagnostic(requestId, "iframe_rendered");
  }, [previewUrl]);

  return (
    <div
      ref={rootRef}
      data-testid="vscode-embed"
      style={{ width: "100%", height: "100%", position: "relative" }}
    >
      {previewUrl ? (
        <iframe
          data-testid="vscode-preview-iframe"
          title={
            previewUrl.includes("127.0.0.1:8080") ||
            previewUrl.includes("localhost:8080") ||
            previewUrl.includes("127.0.0.1:3001") ||
            previewUrl.includes("localhost:3001")
              ? "本地 VS Code"
              : "VS Code 预览"
          }
          src={previewUrl}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-presentation allow-downloads"
          allow="clipboard-read; clipboard-write"
          onError={() => {
            if (lastRequestId.current) {
              logVscodeEmbedDiagnostic(
                lastRequestId.current,
                "render_failed",
                "iframe_render_failed",
              );
            }
          }}
          style={{ width: "100%", height: "100%", border: 0 }}
        />
      ) : (
        <div role="status" style={{ padding: 16, font: "14px sans-serif" }}>
          {message}
          {accessRequired && (
            <div>
              <a
                href="/api/vscode/session?access=1"
                target="_blank"
                rel="noopener noreferrer"
              >
                打开访问授权
              </a>{" "}
              <button
                type="button"
                onClick={() =>
                  setAttempt({ action: "refresh", trigger: "user_refresh" })
                }
              >
                重新连接
              </button>
            </div>
          )}
          {canOpen && (
            <button
              type="button"
              onClick={() =>
                setAttempt({ action: "open", trigger: "user_open" })
              }
            >
              启动并连接编辑器
            </button>
          )}
        </div>
      )}
      <span
        aria-live="polite"
        style={{
          position: "absolute",
          right: 8,
          bottom: 8,
          padding: "4px 8px",
          borderRadius: 4,
          color: "#fff",
          background: "rgba(0, 0, 0, 0.72)",
          font: "12px sans-serif",
          pointerEvents: "none",
        }}
      >
        {message}
      </span>
    </div>
  );
};
