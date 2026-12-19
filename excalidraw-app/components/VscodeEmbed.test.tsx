import { describe, expect, it, vi } from "vitest";

import { requestVscodeSessionOnce } from "./VscodeEmbed";

describe("VscodeEmbed session requests", () => {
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
    await first;
  });
});
