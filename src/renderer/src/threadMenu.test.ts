import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import { TooltipProvider } from "./components/ui/tooltip";
import { ThreadMenu } from "./App";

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
    onRename: vi.fn(), onStorage: vi.fn(), onDelete: vi.fn(),
  })));
  const groups = html.split("<menu>")[1].split("</menu>")[0].split("<hr/>");
  expect(groups).toHaveLength(assistant ? 2 : 3);
  for (const group of groups) expect(group).toContain("<li>");
  expect(groups[0]).toContain("Rename");
  if (assistant) expect(html).not.toContain("Delete thread");
  else expect(groups.at(-1)).toContain("Delete thread");
});
