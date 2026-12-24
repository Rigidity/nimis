import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Settings, Thread } from "@shared/types";
import { TooltipProvider } from "./components/ui/tooltip";
import { ThreadMenu } from "./ThreadView";

// Render the closed portal inline and expose top-level items to the server renderer.
vi.mock("@/components/ui/dropdown-menu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./components/ui/dropdown-menu")>(),
  DropdownMenuContent: ({ children }: { children: ReactNode }) => createElement("menu", null, children),
  DropdownMenuItem: ({ children }: { children: ReactNode }) => createElement("li", null, children),
  DropdownMenuSeparator: () => createElement("hr"),
}));

it.each([true, false])("keeps every More actions section populated (assistant=%s)", (assistant) => {
  const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ThreadMenu, {
    thread: { assistant, settledAt: null, snoozedUntil: 1 } as Thread,
    settings: null, titling: false, removing: false, fork: undefined, triggerRef: { current: null },
    onRename: vi.fn(), onSwitch: vi.fn(), onStorage: vi.fn(), onDelete: vi.fn(),
  })));
  const groups = html.split("<menu>")[1].split("</menu>")[0].split("<hr/>");
  expect(groups).toHaveLength(assistant ? 2 : 3);
  for (const group of groups) expect(group).toContain("<li>");
  expect(groups[0]).toContain("Rename");
  if (assistant) expect(html).not.toContain("Delete thread");
  else expect(groups.at(-1)).toContain("Delete thread");
});

it.each([
  [["claude", "codex"], {}, "Continue in Codex…"],
  [["claude", "codex"], { provider: "codex" }, "Continue in Claude Code…"],
  [["claude"], {}, null],
  [["claude", "codex"], { settledAt: 1 }, null],
  [["claude", "codex"], { assistant: true }, null],
] as const)("offers the other provider with %j on for %j: %s", (providers, over, label) => {
  const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ThreadMenu, {
    thread: { provider: "claude", assistant: false, settledAt: null, snoozedUntil: 1, ...over } as Thread,
    settings: { providers } as unknown as Settings, titling: false, removing: false, fork: undefined, triggerRef: { current: null },
    onRename: vi.fn(), onSwitch: vi.fn(), onStorage: vi.fn(), onDelete: vi.fn(),
  })));
  if (label) expect(html).toContain(label);
  else expect(html).not.toContain("Continue in");
});
