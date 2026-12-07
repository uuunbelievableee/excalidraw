import { useEffect, useRef, useState } from "react";

type SessionResponse = {
  status: "ready";
  provider: "mock" | "openlabs";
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
    (session.provider === "mock" || session.provider === "openlabs") &&
    typeof session.previewUrl === "string" &&
    typeof session.expiresAt === "string"
  );
};

const resolvePreviewUrl = (
  ownerWindow: Window,
  previewUrl: string,
): string | null => {
  try {
    const url = ownerWindow.document.createElement("a");
    url.href = previewUrl;
    const isSameOriginLocalPreview =
      ownerWindow.location.protocol === "http:" &&
      url.origin === ownerWindow.location.origin;

    if (
      (url.protocol !== "https:" && !isSameOriginLocalPreview) ||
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
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [message, setMessage] = useState("正在连接模拟服务…");

  useEffect(() => {
    const ownerWindow = rootRef.current?.ownerDocument.defaultView;
    if (!ownerWindow) {
      setMessage("无法连接模拟服务");
      return;
    }

    let cancelled = false;
    let refreshTimer: number | undefined;

    const requestSession = async (action: "open" | "refresh") => {
      try {
        const endpoint = ownerWindow.document.createElement("a");
        endpoint.href = sessionEndpoint;
        if (endpoint.origin !== ownerWindow.location.origin) {
          throw new Error("invalid_endpoint");
        }

        const response = await ownerWindow.fetch(endpoint.href, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        });
        const data: unknown = await response.json();

        if (!response.ok || !isSessionResponse(data)) {
          throw new Error("session_unavailable");
        }

        const resolvedUrl = resolvePreviewUrl(ownerWindow, data.previewUrl);
        const expiresAt = Date.parse(data.expiresAt);
        if (!resolvedUrl || !Number.isFinite(expiresAt)) {
          throw new Error("invalid_session");
        }

        if (cancelled) {
          return;
        }

        setPreviewUrl(resolvedUrl);
        setMessage(
          data.provider === "mock"
            ? "模拟服务已连接；未启动云端编辑器。"
            : "VS Code 已连接。",
        );

        if (refreshTimer !== undefined) {
          ownerWindow.clearTimeout(refreshTimer);
        }
        const refreshIn = Math.max(0, expiresAt - Date.now() - 30_000);
        refreshTimer = ownerWindow.setTimeout(
          () => void requestSession("refresh"),
          refreshIn,
        );
      } catch {
        if (!cancelled) {
          setPreviewUrl(null);
          setMessage("模拟服务暂不可用，请稍后重新打开此元素。");
        }
      }
    };

    void requestSession("open");

    return () => {
      cancelled = true;
      if (refreshTimer !== undefined) {
        ownerWindow.clearTimeout(refreshTimer);
      }
    };
  }, [elementId, sessionEndpoint]);

  return (
    <div
      ref={rootRef}
      data-testid="vscode-embed"
      style={{ width: "100%", height: "100%", position: "relative" }}
    >
      {previewUrl ? (
        <iframe
          data-testid="vscode-preview-iframe"
          title="VS Code 模拟预览"
          src={previewUrl}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-presentation allow-downloads"
          allow="clipboard-read; clipboard-write"
          style={{ width: "100%", height: "100%", border: 0 }}
        />
      ) : (
        <div role="status" style={{ padding: 16, font: "14px sans-serif" }}>
          {message}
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
