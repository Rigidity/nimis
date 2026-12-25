import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Settings, Thread } from "@shared/types";
import { TooltipProvider } from "./components/ui/tooltip";
import { QuestionDefaults } from "./QuestionMode";
import { ThreadMenu } from "./ThreadView";

const radio = vi.hoisted(() => ({ choose: undefined as ((value: string) => void) | undefined }));

// Render the closed portal inline and expose top-level items to the server renderer.
vi.mock("@/components/ui/dropdown-menu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./components/ui/dropdown-menu")>(),
  DropdownMenuContent: ({ children }: { children: ReactNode }) => createElement("menu", null, children),
  DropdownMenuItem: ({ children }: { children: ReactNode }) => createElement("li", null, children),
  DropdownMenuSeparator: () => createElement("hr"),
  DropdownMenuSub: ({ children }: { children: ReactNode }) => createElement("section", null, children),
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
  DropdownMenuSubContent: ({ children }: { children: ReactNode }) => children,
  DropdownMenuRadioGroup: ({ value, onValueChange, children }: { value: string; onValueChange: (value: string) => void; children: ReactNode }) => (radio.choose = onValueChange, createElement("fieldset", { name: value }, children)),
  DropdownMenuRadioItem: ({ value, children }: { value: string; children: ReactNode }) => createElement("label", { htmlFor: value }, children),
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

const menu = (over: Partial<Thread>) => renderToStaticMarkup(createElement(QuestionDefaults.Provider, { value: { agents: "dashboard", own: "ask" } }, createElement(TooltipProvider, null, createElement(ThreadMenu, {
  thread: { id: "t", provider: "claude", assistant: false, settledAt: null, snoozedUntil: 1, permissionMode: "auto", ...over } as Thread,
  settings: null, titling: false, removing: false, fork: undefined, triggerRef: { current: null },
  onRename: vi.fn(), onSwitch: vi.fn(), onStorage: vi.fn(), onDelete: vi.fn(),
}))));

it("shows how a thread asks, and what the setting would have it do", () => {
  const own = menu({ questionMode: null });
  expect(own).toContain('<fieldset name="default">');
  expect(own).toMatch(/Use the setting<span[^>]*>Stop and ask</);
  expect(own).not.toContain("In Plan mode");
  const worker = menu({ questionMode: "decide", startedByAgent: true });
  expect(worker).toContain('<fieldset name="decide">');
  expect(worker).toMatch(/Use the setting<span[^>]*>Ask on the dashboard</);
  expect(menu({ permissionMode: "plan" })).toContain("In Plan mode it always stops and asks.");
  expect(menu({ settledAt: 1 })).not.toContain("When it has a question");
});

it("saves a thread's own choice, or goes back to the setting", () => {
  const setQuestionMode = vi.fn(async () => {});
  vi.stubGlobal("window", { nimis: { setQuestionMode } });
  menu({});
  radio.choose!("dashboard");
  radio.choose!("default");
  expect(setQuestionMode.mock.calls).toEqual([["t", "dashboard"], ["t", null]]);
  vi.unstubAllGlobals();
});
