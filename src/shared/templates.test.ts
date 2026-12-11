import { describe, expect, it } from "vitest";
import { fillTemplate, type PromptTemplate, templateFields, templatesFor } from "./templates";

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

  it("offers the global ones and the project's own, of the kind asked for, by name", () => {
    const all = [t("b", {}), t("A", { projectId: "p1" }), t("c", { projectId: "p2" }), t("snip", { kind: "snippet" })];
    expect(templatesFor(all, "template", "p1").map((x) => x.id)).toEqual(["A", "b"]);
    expect(templatesFor(all, "snippet", "p1").map((x) => x.id)).toEqual(["snip"]);
  });
});
