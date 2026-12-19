import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TurnSettings } from "./TurnSettings";

it("explains only pending settings and clears the warning after the turn", () => {
  const selected = { id: "t", status: "running", provider: "codex", model: "new-model", effort: "low", permissionMode: "plan" } as const;
  const activeSettings = { model: "old-model", effort: "high", permissionMode: "auto" } as const;
  const render = (active?: typeof activeSettings | typeof selected) =>
    renderToStaticMarkup(createElement(TurnSettings, { thread: { ...selected, activeSettings: active } }));
  const notice = render(activeSettings);
  expect(notice).toContain("old-model → new-model");
  expect(notice).toContain("Nimis approval rules can change immediately. Codex applies the selected policy next turn.");
  expect(notice).toContain("High → Low");
  expect(notice).toMatch(/Auto .* → Plan .*Stop this turn/);
  expect(notice).toMatch(/<button[^>]*type="button"[^>]*>Stop this turn<\/button>/);
  expect(render(selected)).toBe("");
  expect(render()).toBe("");
  const claude = { ...selected, provider: "claude" } as const;
  const pending = { ...claude, permissionChange: { from: "bypassPermissions", to: "plan" } } as const;
  expect(renderToStaticMarkup(createElement(TurnSettings, { thread: pending }))).toMatch(/Waiting for Claude.*Bypass permissions.*Plan/);
  expect(renderToStaticMarkup(createElement(TurnSettings, { thread: claude }))).toContain("subsequent Claude requests");
  expect(renderToStaticMarkup(createElement(TurnSettings, { thread: { ...claude, status: "idle" } }))).toBe("");
});

it("explains paired permission changes without offering a local interrupt", () => {
  const selected = { id: "t", status: "running", model: "new", effort: "low", permissionMode: "plan" } as const;
  const activeSettings = { model: "old", effort: "high", permissionMode: "auto" } as const;
  const codex = renderToStaticMarkup(createElement(TurnSettings, { paired: true, thread: { ...selected, provider: "codex", activeSettings } }));
  expect(codex).toMatch(/Current turn → Next turn.*Auto .* → Plan /);
  expect(codex).not.toContain("<button");
  const claude = renderToStaticMarkup(createElement(TurnSettings, { paired: true, thread: {
    ...selected, provider: "claude", permissionChange: { from: "bypassPermissions", to: "plan" },
  } }));
  expect(claude).toMatch(/Waiting for Claude.*Bypass permissions.*Plan/);
  const legacy = renderToStaticMarkup(createElement(TurnSettings, { paired: true, thread: {
    ...selected, provider: "claude", permissionChange: { from: "auto", to: "auto" },
  } }));
  expect(legacy).toContain("confirm a permission change");
  expect(legacy).not.toContain("→");
});
