import {
  CaptureUpdateAction,
  newEmbeddableElement,
  syncInvalidIndices,
} from "@excalidraw/element";
import { viewportCoordsToSceneCoords } from "@excalidraw/common";
import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import Spinner from "@excalidraw/excalidraw/components/Spinner";
import { codeIcon, resizeIcon } from "@excalidraw/excalidraw/components/icons";
import { useEffect, useRef, useState } from "react";

import type {
  ExcalidrawElement,
  ExcalidrawEmbeddableElement,
  NonDeleted,
} from "@excalidraw/element/types";
import type {
  ExcalidrawImperativeAPI,
  ExcalidrawProps,
} from "@excalidraw/excalidraw/types";

import "./VSCode.scss";

// Scene data, undo history and exported drawings only carry this marker.
const marker = "#vscode";

export const isVSCodeElement = (
  element: ExcalidrawElement | undefined,
): element is NonDeleted<ExcalidrawEmbeddableElement> =>
  !!element &&
  !element.isDeleted &&
  element.type === "embeddable" &&
  element.link === marker &&
  element.customData?.kind === "vscode";

const createEditor = (api: ExcalidrawImperativeAPI) => {
  const state = api.getAppState();
  const center = viewportCoordsToSceneCoords(
    {
      clientX: state.offsetLeft + state.width / 2,
      clientY: state.offsetTop + state.height / 2,
    },
    state,
  );
  const width = Math.max(360, Math.min(1040, state.width - 96));
  const height = Math.max(360, Math.min(680, state.height - 180));
  return newEmbeddableElement({
    type: "embeddable",
    link: marker,
    customData: { kind: "vscode" },
    x: center.x - width / 2,
    y: center.y - height / 2,
    width,
    height,
    strokeColor: "transparent",
    backgroundColor: "transparent",
  });
};

const errors = {
  quota: [
    "Daily limit reached. Resets at 00:00 UTC.",
    "今日额度已用完，北京时间 08:00 重置。",
  ],
  capacity: [
    "All machines are busy. Try again in a few minutes.",
    "暂时没有空闲机器，请稍后重试。",
  ],
  timeout: ["The editor took too long to start.", "编辑器启动超时。"],
  unavailable: ["Could not connect to the editor.", "无法连接到编辑器。"],
  disabled: [
    "Cloud VS Code is disabled on this site. You can still use the whiteboard.",
    "本站尚未启用云端 VS Code，白板仍可使用。",
  ],
  forbidden: ["Access denied. Check your permissions.", "没有访问权限。"],
  rate_limit: [
    "Too many attempts. Please wait before retrying.",
    "尝试次数过多，请稍后重试。",
  ],
};

type Connection =
  | { status: "loading" }
  | { status: "authorize"; rejected: boolean }
  | { status: "error"; reason: keyof typeof errors }
  | { status: "ready"; url: string; reuseUntil: number };

const requestEditor = async (
  view: Window & typeof globalThis,
  signal: AbortSignal,
  accessCode?: string,
): Promise<Connection> => {
  try {
    const response = await view.fetch("/api/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessCode }),
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (response.status === 401) {
      return { status: "authorize", rejected: !!accessCode };
    }
    const data = await response.json();
    if (!response.ok) {
      return {
        status: "error",
        reason: Object.hasOwn(errors, data?.error) ? data.error : "unavailable",
      };
    }
    const url = new view.URL(data.url);
    const expiresAt = Date.parse(data.expiresAt);
    if (
      url.protocol === "https:" &&
      /^[a-z0-9-]+\.daytonaproxy01\.net$/.test(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.port &&
      expiresAt > Date.now()
    ) {
      // Idle shutdown can precede preview expiry. Recheck on the next user
      // action without interrupting a live terminal or keeping a machine awake.
      const reuseUntil = Math.min(expiresAt, Date.now() + 30 * 60_000);
      return { status: "ready", url: url.href, reuseUntil };
    }
  } catch {
    // Never put provider errors or signed preview addresses in the UI or logs.
  }
  return {
    status: "error",
    reason: signal.aborted ? "timeout" : "unavailable",
  };
};

const useEditorConnection = (api: ExcalidrawImperativeAPI | null) => {
  const [session, setSession] = useState<{
    id: string;
    connection: Connection;
  }>();
  const pending = useRef<AbortController | null>(null);
  const id = session?.id;

  useEffect(() => {
    if (!api || !id) {
      return;
    }
    return api.onChange(() => {
      if (!isVSCodeElement(api.getSceneElementsMapIncludingDeleted().get(id))) {
        pending.current?.abort();
        pending.current = null;
        setSession(undefined);
      }
    });
  }, [api, id]);

  useEffect(() => () => pending.current?.abort(), []);

  const connect = async (
    id: string,
    source: HTMLElement,
    accessCode?: string,
  ) => {
    const view = source.ownerDocument.defaultView;
    if (!view || !api || pending.current) {
      return;
    }
    const controller = new view.AbortController();
    pending.current = controller;
    const timer = view.setTimeout(() => controller.abort(), 55_000);
    setSession({ id, connection: { status: "loading" } });
    const connection = await requestEditor(view, controller.signal, accessCode);
    view.clearTimeout(timer);
    // A deleted editor may already have been replaced while the fetch settled.
    if (pending.current !== controller) {
      return;
    }
    pending.current = null;
    if (
      !api.isDestroyed &&
      isVSCodeElement(api.getSceneElementsMapIncludingDeleted().get(id))
    ) {
      setSession({ id, connection });
    }
  };

  return { session, connect, dismiss: () => setSession(undefined) };
};

const AccessDialog = ({
  zh,
  rejected,
  onClose,
  onSubmit,
}: {
  zh: boolean;
  rejected: boolean;
  onClose: () => void;
  onSubmit: (source: HTMLElement, code: string) => void;
}) => {
  const input = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      title="VS Code"
      size={400}
      onCloseRequest={onClose}
      autofocus={false}
    >
      <form
        className="vscode-access"
        method="post"
        onKeyDown={(event) => {
          if (event.key !== "Escape") {
            event.stopPropagation();
          }
        }}
        onKeyUp={(event) => event.stopPropagation()}
        onCopy={(event) => event.stopPropagation()}
        onCut={(event) => event.stopPropagation()}
        onPaste={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          if (input.current) {
            onSubmit(event.currentTarget, input.current.value);
            input.current.value = "";
          }
        }}
      >
        <label>
          {zh ? "访问口令" : "Access code"}
          <input
            ref={input}
            type="password"
            autoFocus
            required
            autoComplete="current-password"
            data-testid="vscode-access-code"
          />
        </label>
        {rejected && (
          <span role="alert">
            {zh ? "口令无效，请重试。" : "Invalid access code. Try again."}
          </span>
        )}
        <div>
          <button type="button" onClick={onClose}>
            {zh ? "取消" : "Cancel"}
          </button>
          <button type="submit">{zh ? "打开 VS Code" : "Open VS Code"}</button>
        </div>
      </form>
    </Dialog>
  );
};

export const useVSCode = (
  api: ExcalidrawImperativeAPI | null,
  langCode: string,
): Pick<
  ExcalidrawProps,
  "renderTopLeftUI" | "renderEmbeddable" | "validateEmbeddable"
> => {
  const zh = langCode.startsWith("zh");
  const { session, connect, dismiss } = useEditorConnection(api);
  const iframe = useRef<HTMLIFrameElement>(null);

  const open = (source: HTMLElement) => {
    if (!api || session?.connection.status === "loading") {
      return;
    }
    const current =
      session && api.getSceneElementsMapIncludingDeleted().get(session.id);
    const existing = isVSCodeElement(current)
      ? current
      : api.getSceneElements().find(isVSCodeElement);
    const editor = existing ?? createEditor(api);
    api.setActiveTool({ type: "selection" });
    api.updateScene({
      elements: existing
        ? undefined
        : syncInvalidIndices([
            ...api.getSceneElementsIncludingDeleted(),
            editor,
          ]),
      captureUpdate: existing
        ? CaptureUpdateAction.NEVER
        : CaptureUpdateAction.IMMEDIATELY,
      appState: {
        selectedElementIds: {},
        activeEmbeddable: { element: editor, state: "active" },
        showHyperlinkPopup: false,
      },
    });
    api.setViewport({
      target: editor,
      fit: "scale-down",
      // A fast reconnect can make the iframe interactive mid-animation.
      animation: false,
      offsets: { ui: true },
    });
    // Refocusing a live editor must not reload its terminal.
    if (
      session?.id === editor.id &&
      session.connection.status === "ready" &&
      session.connection.reuseUntil > Date.now()
    ) {
      iframe.current?.focus({ preventScroll: true });
      return;
    }
    void connect(editor.id, source);
  };

  return {
    renderTopLeftUI: (mobile, state) =>
      state.viewModeEnabled ? null : (
        <>
          <button
            type="button"
            className="vscode-launch"
            title="VS Code"
            aria-label="VS Code"
            data-testid="toolbar-vscode"
            disabled={
              !api ||
              state.isLoading ||
              session?.connection.status === "loading"
            }
            onClick={(event) => open(event.currentTarget)}
          >
            {codeIcon}
            {mobile || state.width < 1040 ? "Vs" : "VS Code"}
          </button>
          {session?.connection.status === "authorize" && (
            <AccessDialog
              zh={zh}
              rejected={session.connection.rejected}
              onClose={dismiss}
              onSubmit={(source, code) =>
                void connect(session.id, source, code)
              }
            />
          )}
        </>
      ),
    validateEmbeddable: (link) => (link === marker ? true : undefined),
    renderEmbeddable: (element) => {
      if (!api || !isVSCodeElement(element)) {
        return null;
      }
      const connection =
        session?.id === element.id ? session.connection : undefined;
      const retry = (source: HTMLElement) => void connect(element.id, source);
      return (
        <div className="vscode-embed">
          <div className="vscode-embed__bar">
            {codeIcon}
            <strong>VS Code</strong>
            {connection?.status === "ready" && (
              <button
                type="button"
                data-testid="vscode-reconnect"
                onClick={(event) => retry(event.currentTarget)}
              >
                {zh ? "重新连接" : "Reconnect"}
              </button>
            )}
            <button
              type="button"
              data-testid="vscode-select"
              title={zh ? "移动或调整大小" : "Move or resize"}
              aria-label={zh ? "移动或调整大小" : "Move or resize"}
              onClick={() =>
                api.updateScene({
                  appState: {
                    activeEmbeddable: null,
                    selectedElementIds: { [element.id]: true },
                  },
                })
              }
            >
              {resizeIcon}
            </button>
          </div>
          {connection?.status === "ready" ? (
            <div className="vscode-embed__frame">
              <iframe
                ref={iframe}
                title="VS Code"
                src={connection.url}
                onLoad={(event) => {
                  // This only hides the navigation indicator. Cross-origin load
                  // does not tell us whether the editor or its terminal is ready.
                  event.currentTarget.dataset.loaded = "true";
                  const state = api.getAppState();
                  if (
                    state.activeEmbeddable?.element === element &&
                    state.activeEmbeddable.state === "active" &&
                    !state.openDialog
                  ) {
                    event.currentTarget.focus({ preventScroll: true });
                  }
                }}
                referrerPolicy="no-referrer"
                allow="clipboard-read; clipboard-write"
                sandbox="allow-same-origin allow-scripts allow-forms allow-downloads"
              />
              <div className="vscode-embed__status" role="status">
                <Spinner size={24} />
                {zh ? "正在加载编辑器…" : "Loading the editor…"}
              </div>
            </div>
          ) : (
            <div className="vscode-embed__status" role="status">
              {connection?.status === "loading" ? (
                <>
                  <Spinner size={24} />
                  {zh
                    ? "正在连接云端工作区…"
                    : "Connecting to the cloud workspace…"}
                </>
              ) : (
                <>
                  {connection?.status === "error" &&
                    errors[connection.reason][zh ? 1 : 0]}
                  <button
                    type="button"
                    data-testid="vscode-open"
                    onClick={(event) => retry(event.currentTarget)}
                  >
                    {zh ? "打开 VS Code" : "Open VS Code"}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      );
    },
  };
};
