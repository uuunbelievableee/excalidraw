import { useEffect, useRef, useState } from "react";

type SessionAction = "open" | "refresh";
type SessionTrigger =
  | "component_mount"
  | "user_open"
  | "user_refresh"
  | "lease_timer";

const inFlightRequests = new Map<string, Promise<Response>>();
const failedMountRefreshes = new Map<
  string,
  { at: number; accessRequired: boolean }
>();

export const requestVscodeSessionOnce = (
  ownerWindow: Window,
  endpoint: string,
  elementId: string,
  action: SessionAction,
  trigger: SessionTrigger,
) => {
  const key = JSON.stringify([endpoint, elementId, action, trigger]);
  const existing = inFlightRequests.get(key);
  if (existing) return existing;

  const requestId = ownerWindow.crypto.randomUUID().replaceAll("-", "");
  const request = ownerWindow.fetch(endpoint, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-Vscode-Session-Request-Id": requestId,
      "X-Vscode-Session-Trigger": trigger,
    },
    body: JSON.stringify({ action }),
  });
  inFlightRequests.set(key, request);
  void request.then(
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
  provider: "mock" | "openlabs" | "local-code-server" | "same-site-gateway";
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
      session.provider === "same-site-gateway") &&
    typeof session.previewUrl === "string" &&
    typeof session.expiresAt === "string"
  );
};

const resolvePreviewUrl = (
  ownerWindow: Window,
  previewUrl: string,
  provider: SessionResponse["provider"],
): string | null => {
  try {
    const url = ownerWindow.document.createElement("a");
    url.href = previewUrl;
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
      return null;
    }

    return url.href;
  } catch {
    return null;
  }
};

export const VscodeEmbed = ({
  elementId,
  sessionEndpoint,
}: {
  elementId: string;
  sessionEndpoint: string;
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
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

        const response = await requestVscodeSessionOnce(
          ownerWindow,
          endpoint.href,
          elementId,
          action,
          trigger,
        );
        if (response.status === 401 && !cancelled) {
          if (action === "refresh" && trigger === "component_mount") {
            failedMountRefreshes.set(elementId, {
              at: Date.now(),
              accessRequired: true,
            });
          }
          setPreviewUrl(null);
          setAccessRequired(true);
          setMessage("请先授权编辑器访问。");
          return;
        }
        const data: unknown = await response.json();

        if (!response.ok || !isSessionResponse(data)) {
          if (response.status === 503 && action === "refresh" && !cancelled) {
            setCanOpen(true);
          }
          throw new Error("session_unavailable");
        }

        failedMountRefreshes.delete(elementId);

        const resolvedUrl = resolvePreviewUrl(
          ownerWindow,
          data.previewUrl,
          data.provider,
        );
        const expiresAt = Date.parse(data.expiresAt);
        if (
          !resolvedUrl ||
          !Number.isFinite(expiresAt) ||
          expiresAt <= Date.now()
        ) {
          throw new Error("invalid_session");
        }

        if (cancelled) {
          return;
        }

        setPreviewUrl(resolvedUrl);
        setMessage(
          data.provider === "mock"
            ? "模拟服务已连接；未启动云端编辑器。"
            : data.provider === "local-code-server"
            ? "本地认证网关已连接；请依次完成网关与 code-server 的密码验证。"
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
      } catch {
        if (action === "refresh" && trigger === "component_mount") {
          failedMountRefreshes.set(elementId, {
            at: Date.now(),
            accessRequired: false,
          });
        }
        if (!cancelled) {
          setPreviewUrl(null);
          setMessage("VS Code 服务暂不可用，请稍后重新打开此元素。");
        }
      }
    };

    void requestSession(
      attempt?.action ?? "refresh",
      attempt?.trigger ?? "component_mount",
    );

    return () => {
      cancelled = true;
      if (refreshTimer !== undefined) {
        ownerWindow.clearTimeout(refreshTimer);
      }
    };
  }, [attempt, elementId, sessionEndpoint]);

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
