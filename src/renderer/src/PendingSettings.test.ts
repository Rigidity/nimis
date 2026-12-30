import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PromptInputProvider } from "@/components/ai-elements/prompt-input";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerSend } from "./ComposerSend";
import { ComposerOptions, PairedSettings, type ComposerSettings } from "./PendingSettings";

const selected = { provider: "codex", model: "new-model", effort: "low", permissionMode: "plan" } as const;
const activeSettings = { model: "old-model", effort: "high", permissionMode: "auto" } as const;
const render = (child: React.ReactElement) => renderToStaticMarkup(createElement(TooltipProvider, { children: child }));
const local = (thread: ComposerSettings) => render(createElement(ComposerOptions, { ...thread, threadId: "t" }));
const paired = (thread: ComposerSettings, legacyPolicyChange = false) =>
  render(createElement(PairedSettings, { thread, control: false, legacyPolicyChange }));

it("only announces Claude changes awaiting confirmation", () => {
  const claude = { ...selected, provider: "claude" } as const;
  expect(local(claude)).not.toMatch(/subsequent Claude|Waiting for Claude/);
  const pending = { ...claude, permissionChange: { from: "auto", to: "plan" } } as const;
  for (const html of [local(pending), paired(pending)]) {
    expect(html).toContain("Auto → Plan…");
    expect(html).toMatch(/aria-label="[^"]*Waiting for Claude[^"]*Previous access may still apply\."/);
    expect(html).toMatch(/role="status"[^>]*>Waiting for Claude/);
  }
  const legacy = paired({ ...claude, permissionChange: { from: "auto", to: "auto" } });
  expect(legacy).toContain("confirm a permission change");
  expect(legacy).not.toContain("→");
});

it("shows each Codex difference on its pill until it clears", () => {
  const thread = { ...selected, activeSettings };
  for (const html of [local(thread), paired(thread)]) {
    expect(html).toContain("old-model → new-model");
    expect(html).toContain("High → Low");
    expect(html).toContain("Auto → Plan");
    expect(html).toMatch(/role="status"[^>]*>Sandbox this turn: Auto\. Next turn: Plan\. Nimis approval rules can change immediately.*Codex keeps its current access.*Stop/);
    expect(html).toContain('aria-label="Model this turn: old-model. Next turn: new-model."');
    expect(html).toMatch(/aria-label="[^"]*Effort this turn: High. Next turn: Low."/);
    expect(html).not.toContain("Stop this turn");
  }
  expect(paired(thread)).toContain("controlling desktop");
  expect(local(thread)).toContain("composer’s Stop button");
  expect(local({ ...thread, effort: "high" })).not.toContain("Effort this turn");
  expect(local({ ...selected, activeSettings: selected })).not.toContain("Next turn");
  expect(local(selected)).not.toContain("Next turn");
  expect(paired({ ...selected, activeSettings: selected }, true)).toContain("permission change applies next turn");
});

it("wraps the settings, and drops their arrows in a narrow composer, before cutting off a label", () => {
  const html = local({ ...selected, activeSettings: selected });
  expect(html).toMatch(/^<div class="[^"]*\bflex-wrap\b/);
  expect(html.match(/<button[^>]*@max-md\/composer:\[&amp;&gt;svg:last-child\]:hidden/g)).toHaveLength(2);
});

it("keeps one Stop alongside a draft while the current sandbox still applies", () => {
  const buttons = (hasText: boolean, keepStop: boolean) => render(createElement(PromptInputProvider, {
    children: createElement(ComposerSend, { threadId: "t", queue: null, actions: { primary: "queue" }, sending: false, canSend: true, hasText, keepStop }),
  }));
  for (const draft of [true, false]) expect(buttons(draft, false)).toContain('aria-label="Stop options"');
  expect(buttons(true, true)).toMatch(/aria-label="Stop".*aria-label="Queue for after this turn"/);
  expect(buttons(true, false)).not.toContain('aria-label="Stop"');
  expect(buttons(false, true).match(/aria-label="Stop"/g)).toHaveLength(1);
  expect(buttons(false, true)).toMatch(/aria-label="Queue for after this turn"[^>]*disabled=""/);
});
