import { StrictMode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { VscodeEmbed, requestVscodeSessionOnce } from "./VscodeEmbed";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const pendingSession = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  const fetch = vi.spyOn(window, "fetch").mockReturnValue(promise);
  const payload = {
    status: "ready",
    provider: "same-site-gateway",
    previewUrl: "https://editor.example.test/",
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  };
  const response = new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  const json = vi.spyOn(response, "json");
  return { fetch, json, resolve: () => resolve(response) };
};

describe("VscodeEmbed session requests", () => {
  it("reuses the explicit toolbar open across StrictMode and restores with refresh", async () => {
    const session = pendingSession();
    const initialRequest = requestVscodeSessionOnce(
      window,
      "/api/vscode/session",
      "toolbar-open",
      "open",
      "user_open",
    );
    const view = render(
      <StrictMode>
        <VscodeEmbed
          elementId="toolbar-open"
          sessionEndpoint="/api/vscode/session"
          initialRequest={initialRequest}
        />
      </StrictMode>,
    );
    await act(async () => session.resolve());
    await waitFor(() =>
      expect(view.queryAllByTestId("vscode-preview-iframe")).toHaveLength(1),
    );
    expect(session.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(session.fetch.mock.calls[0][1]!.body as string)).toEqual({
      action: "open",
    });
    view.unmount();
    session.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: "ready",
          provider: "same-site-gateway",
          previewUrl: "https://editor.example.test/",
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        }),
        { status: 200 },
      ),
    );
    const restored = render(
      <VscodeEmbed
        elementId="toolbar-open"
        sessionEndpoint="/api/vscode/session"
      />,
    );
    await waitFor(() => expect(session.fetch).toHaveBeenCalledTimes(2));
    expect(JSON.parse(session.fetch.mock.calls[1][1]!.body as string)).toEqual({
      action: "refresh",
    });
    await waitFor(() =>
      expect(restored.queryAllByTestId("vscode-preview-iframe")).toHaveLength(
        1,
      ),
    );
  });

  it("renders both subscribers sharing one successful response with one body read", async () => {
    const session = pendingSession();
    const view = render(
      <>
        <VscodeEmbed
          elementId="shared-read"
          sessionEndpoint="/api/vscode/session"
        />
        <VscodeEmbed
          elementId="shared-read"
          sessionEndpoint="/api/vscode/session"
        />
      </>,
    );
    await act(async () => session.resolve());
    await waitFor(() =>
      expect(view.queryAllByTestId("vscode-preview-iframe")).toHaveLength(2),
    );
    expect(session.fetch).toHaveBeenCalledOnce();
    expect(session.json).toHaveBeenCalledOnce();
  });

  it("survives StrictMode cleanup and remount while the request is pending", async () => {
    const session = pendingSession();
    const view = render(
      <StrictMode>
        <VscodeEmbed
          elementId="strict-remount"
          sessionEndpoint="/api/vscode/session"
        />
      </StrictMode>,
    );
    await act(async () => session.resolve());
    await waitFor(() =>
      expect(view.queryAllByTestId("vscode-preview-iframe")).toHaveLength(1),
    );
    expect(session.fetch).toHaveBeenCalledOnce();
    expect(session.json).toHaveBeenCalledOnce();
  });

  it("keeps the remaining subscriber working after one component unmounts", async () => {
    const session = pendingSession();
    const first = render(
      <VscodeEmbed
        elementId="cancel-one"
        sessionEndpoint="/api/vscode/session"
      />,
    );
    const second = render(
      <VscodeEmbed
        elementId="cancel-one"
        sessionEndpoint="/api/vscode/session"
      />,
    );
    first.unmount();
    await act(async () => session.resolve());
    await waitFor(() =>
      expect(second.container.querySelector("iframe")).not.toBeNull(),
    );
    expect(session.fetch).toHaveBeenCalledOnce();
    expect(session.json).toHaveBeenCalledOnce();
  });
  it("deduplicates concurrent component remount requests and labels the trigger", async () => {
    let resolveResponse!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const fetch = vi.fn().mockReturnValue(pending);
    const randomUUID = vi.fn(() => "12345678-1234-1234-1234-123456789abc");
    const ownerWindow = {
      crypto: { randomUUID },
      fetch,
    } as unknown as Window;

    const first = requestVscodeSessionOnce(
      ownerWindow,
      "https://board.example.test/api/vscode/session",
      "fixture-element-1",
      "refresh",
      "component_mount",
    );
    const second = requestVscodeSessionOnce(
      ownerWindow,
      "https://board.example.test/api/vscode/session",
      "fixture-element-1",
      "refresh",
      "component_mount",
    );

    expect(second).toBe(first);
    expect(first.requestId).toBe("12345678123412341234123456789abc");
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Vscode-Session-Request-Id": "12345678123412341234123456789abc",
        "X-Vscode-Session-Trigger": "component_mount",
      },
      body: JSON.stringify({ action: "refresh" }),
    });

    resolveResponse(new Response(null, { status: 503 }));
    await first.result;
  });
});
