import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Settings, Thread } from "@shared/types";

vi.mock("./httpBridge", () => ({ viaHttp: vi.fn(() => false) }));

it("shows the browser profile only for the selected home, on the Mac and a paired phone", async () => {
  const { AssistantCard } = await import("./Assistant");
  const { viaHttp } = await import("./httpBridge");
  const render = (homeId?: string) => renderToStaticMarkup(createElement(AssistantCard, {
    homeId, additional: false, home: "/synthetic", onOpenThread: vi.fn(),
    assistant: { id: "primary", assistantId: "home", provider: "codex", model: "gpt-5", permissionMode: "auto" } as Thread,
    settings: { assistantProfiles: true, providers: ["codex"] } as Settings,
  }));
  expect(render("home")).toMatch(/Embedded browser.*Reset or delete/s);
  expect(render("other")).not.toContain("Embedded browser");
  expect(render()).not.toContain("Embedded browser");
  vi.mocked(viaHttp).mockReturnValue(true);
  expect(render("home")).toContain("Embedded browser");
});
