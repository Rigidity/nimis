import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ComposerOptions, PairedSettings, type ComposerSettings } from "./PendingSettings";

const selected = { provider: "codex", model: "new-model", effort: "low", permissionMode: "plan" } as const;
const activeSettings = { model: "old-model", effort: "high", permissionMode: "auto" } as const;
const local = (thread: ComposerSettings) => renderToStaticMarkup(createElement(ComposerOptions, { ...thread, threadId: "t" }));
const paired = (thread: ComposerSettings, legacyPolicyChange = false) =>
  renderToStaticMarkup(createElement(PairedSettings, { thread, control: false, legacyPolicyChange }));

it("only announces Claude changes awaiting confirmation", () => {
  const claude = { ...selected, provider: "claude" } as const;
  expect(local(claude)).not.toMatch(/subsequent Claude|Waiting for Claude/);
  const pending = { ...claude, permissionChange: { from: "auto", to: "plan" } } as const;
  for (const html of [local(pending), paired(pending)]) {
    expect(html).toContain("Auto → Plan…");
    expect(html).toMatch(/title="Waiting for Claude.*Previous access may still apply\."/);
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
    expect(html).toMatch(/role="status"[^>]*>Sandbox this turn: Auto .*Next turn: Plan .*Nimis approval rules can change immediately.*Codex keeps its current access.*Stop/);
    expect(html).toContain('title="Model this turn: old-model. Next turn: new-model."');
    expect(html).toContain('title="Effort this turn: High. Next turn: Low."');
    expect(html).not.toContain("Stop this turn");
  }
  expect(paired(thread)).toContain("controlling desktop");
  expect(local(thread)).toContain("composer’s Stop button");
  expect(local({ ...thread, effort: "high" })).not.toContain("Effort this turn");
  expect(local({ ...selected, activeSettings: selected })).not.toContain("Next turn");
  expect(local(selected)).not.toContain("Next turn");
  expect(paired({ ...selected, activeSettings: selected }, true)).toContain("permission change applies next turn");
});
