// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://board.example.test/"}
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { VscodeEmbed } from "./VscodeEmbed";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const locator = `https://board.example.test/api/vscode/session?launch=${"a".repeat(
  64,
)}`;
const response = (previewUrl: string) =>
  new Response(
    JSON.stringify({
      status: "ready",
      provider: "openlabs-ticket",
      previewUrl,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    }),
    { status: 200 },
  );

it("renders only the same-origin launch locator and restores using refresh", async () => {
  const fetch = vi
    .spyOn(window, "fetch")
    .mockImplementation(async () => response(locator));
  const view = render(
    <VscodeEmbed
      elementId="ticket-restore"
      sessionEndpoint="/api/vscode/session"
    />,
  );
  await waitFor(() =>
    expect(view.getByTestId("vscode-preview-iframe").getAttribute("src")).toBe(
      locator,
    ),
  );
  view.unmount();
  const restored = render(
    <VscodeEmbed
      elementId="ticket-restore"
      sessionEndpoint="/api/vscode/session"
    />,
  );
  await waitFor(() =>
    expect(
      restored.getByTestId("vscode-preview-iframe").getAttribute("src"),
    ).toBe(locator),
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, request] of fetch.mock.calls) {
    expect(JSON.parse(request!.body as string)).toEqual({ action: "refresh" });
  }
});

it.each([
  locator.replace("board.example.test", "editor.example.test"),
  `${locator}&_l1_entry=${"b".repeat(64)}`,
])("refuses an unsafe launch location", async (url) => {
  vi.spyOn(window, "fetch").mockImplementation(async () => response(url));
  const view = render(
    <VscodeEmbed
      elementId="unsafe-ticket"
      sessionEndpoint="/api/vscode/session"
    />,
  );
  await waitFor(() =>
    expect(view.queryAllByText(/服务暂不可用/).length).toBeGreaterThan(0),
  );
  expect(view.queryByTestId("vscode-preview-iframe")).toBeNull();
});
