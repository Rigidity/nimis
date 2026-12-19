import { describe, expect, it } from "vitest";
import { presetPatch, applyPresets, fillTemplate, insertAt, presetSummary, roleSummary, type PromptTemplate, templateFields, templatesFor } from "./templates";

it("does not turn unspecified template settings into role overrides", () => {
  expect(presetPatch({ workspace: "local", model: null, effort: null, permissionMode: null })).toEqual({ workspace: "local" });
});

it("distinguishes unset role presets from resolved composer choices", () => {
  const role = { workspace: null, model: null, effort: "high", permissionMode: null } as const;
  expect(roleSummary(role)).toBe("Model at launch · High effort · Workspace at launch");
  expect(roleSummary({ ...role, model: "custom", workspace: "local" })).toBe("custom · High effort · Local");
});

describe("templateFields", () => {
  it("lists each placeholder once, in order, ignoring spaces around the name", () => {
    expect(templateFields("Review {{pr}} in {{ repo }}, then {{pr}} again")).toEqual(["pr", "repo"]);
  });

  it("ignores braces that aren't a placeholder", () => {
    expect(templateFields("const x = { a: {} }; {{}} {{  }} {{a\nb}}")).toEqual([]);
  });
});

describe("fillTemplate", () => {
  it("replaces every use of a placeholder", () => {
    expect(fillTemplate("Review #{{pr}} and merge #{{ pr }}", { pr: "12" })).toBe("Review #12 and merge #12");
  });

  it("leaves a placeholder left empty as it was", () => {
    expect(fillTemplate("Fix {{test}} in {{file}}", { test: "  ", file: "a.ts" })).toBe("Fix {{test}} in a.ts");
  });

  it("doesn't treat a value as another placeholder or a replacement pattern", () => {
    expect(fillTemplate("{{a}} {{b}}", { a: "{{b}} $&", b: "x" })).toBe("{{b}} $& x");
  });
});

describe("templatesFor", () => {
  const t = (id: string, patch: Partial<PromptTemplate>): PromptTemplate => ({
    id, kind: "template", projectId: null, name: id, text: "x", workspace: null, permissionMode: null, model: null, effort: null, createdAt: 0, updatedAt: 0, ...patch,
  });

  it("offers the global ones and the project's own, of the kind asked for, in the order given", () => {
    const all = [t("b", {}), t("A", { projectId: "p1" }), t("c", { projectId: "p2" }), t("snip", { kind: "snippet" })];
    expect(templatesFor(all, "template", "p1").map((x) => x.id)).toEqual(["b", "A"]);
    expect(templatesFor(all, "snippet", "p1").map((x) => x.id)).toEqual(["snip"]);
  });
});

describe("applyPresets", () => {
  const current = { workspace: "local", permissionMode: "auto", model: "claude-opus-5-5", effort: "low" } as const;
  const none = { workspace: null, permissionMode: null, model: null, effort: null };

  it("keeps every choice the page has when the template sets none", () => {
    expect(applyPresets(current, none)).toEqual(current);
  });

  it("replaces only the choices the template sets", () => {
    expect(applyPresets(current, { ...none, workspace: "worktree" })).toEqual({ ...current, workspace: "worktree" });
    expect(applyPresets(current, { ...none, permissionMode: "plan" })).toEqual({ ...current, permissionMode: "plan" });
    expect(applyPresets(current, { ...none, model: "claude-haiku-5-5" })).toEqual({ ...current, model: "claude-haiku-5-5" });
    expect(applyPresets(current, { ...none, effort: "max" })).toEqual({ ...current, effort: "max" });
  });
});

describe("insertAt", () => {
  it("puts the text at the cursor, with the cursor after it", () => {
    expect(insertAt("Before. After", 8, 8, "X ")).toEqual({ draft: "Before. X After", cursor: 10 });
    expect(insertAt("", 0, 0, "hi")).toEqual({ draft: "hi", cursor: 2 });
  });

  it("replaces a selection, whichever way it was made", () => {
    expect(insertAt("Before. After", 8, 13, "Done")).toEqual({ draft: "Before. Done", cursor: 12 });
    expect(insertAt("Before. After", 13, 8, "Done")).toEqual({ draft: "Before. Done", cursor: 12 });
  });

  it("keeps a cursor past the end of the draft at its end", () => {
    expect(insertAt("abc", 10, 10, "!")).toEqual({ draft: "abc!", cursor: 4 });
  });
});

describe("presetSummary", () => {
  it("names what the template sets, in order, and nothing for presets left at Default", () => {
    expect(presetSummary({ workspace: null, permissionMode: null, model: null, effort: null })).toBe("");
    expect(presetSummary({ workspace: "local", permissionMode: "plan", model: "claude-haiku-5-5", effort: "high" })).toBe("Local · Plan (read-only exploration) · Haiku 5.5 · High");
    expect(presetSummary({ workspace: null, permissionMode: "auto", model: "gpt-6-sol", effort: null })).toContain("workspace writes + network");
    expect(presetSummary({ workspace: null, permissionMode: "plan", model: "gpt-6-sol", effort: null })).toContain("read-only + network");
    expect(presetSummary({ workspace: null, permissionMode: "plan", model: null, effort: null })).toContain("Codex has network");
    expect(presetSummary({ workspace: null, permissionMode: "auto", model: null, effort: null })).toContain("Claude classifier or Codex");
    expect(presetSummary({ workspace: null, permissionMode: "auto", model: null, effort: "max" })).toBe("Auto (Claude classifier or Codex workspace writes + network) · Max");
  });
});
