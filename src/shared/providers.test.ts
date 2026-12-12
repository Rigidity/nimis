import { describe, expect, it } from "vitest";
import { allModels, capabilities, DEFAULT_PROVIDER, modelFits, modelGroups, modelLabel, modelOptions, PROVIDERS, providerOfModel } from "./providers";

describe("providers", () => {
  it("finds a model's provider by its listing, and takes the default's for one nobody lists", () => {
    expect(providerOfModel("claude-sonnet-5-5")).toBe("claude");
    expect(providerOfModel("some-future-model")).toBe(DEFAULT_PROVIDER);
    expect(providerOfModel(null)).toBe(DEFAULT_PROVIDER);
  });

  it("lets a thread use its own provider's models and ones nobody lists", () => {
    expect(modelFits("claude-haiku-5-5", "claude")).toBe(true);
    expect(modelFits("some-future-model", "claude")).toBe(true);
  });

  it("offers the providers' models, keeping a current one that isn't listed", () => {
    expect(allModels(["claude"]).map((m) => m.value)).toEqual(PROVIDERS.claude.models.map((m) => m.value));
    const options = modelOptions("claude-old-1", ["claude"]);
    expect(options.at(-1)).toEqual({ value: "claude-old-1", label: "claude-old-1" });
    expect(modelGroups("claude-old-1", ["claude"])).toEqual([{ provider: "claude", models: [...PROVIDERS.claude.models, { value: "claude-old-1", label: "claude-old-1" }] }]);
    expect(modelGroups("claude-haiku-5-5", ["claude"])[0].models).toEqual(PROVIDERS.claude.models);
    // With only one provider, labels don't name it.
    expect(options[0].label).toBe(modelLabel(options[0].value));
  });

  it("knows what Claude Code can do", () => {
    expect(capabilities("claude")).toEqual({ fork: true, compact: true });
    expect(PROVIDERS.claude.models.map((m) => m.value)).toContain(PROVIDERS.claude.defaultModel);
    expect(PROVIDERS.claude.models.map((m) => m.value)).toContain(PROVIDERS.claude.utilityModel);
  });
});
