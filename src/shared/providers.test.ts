import { describe, expect, it } from "vitest";
import { allModels, capabilities, DEFAULT_PROVIDER, enabledModel, enabledProviders, modelFits, modelGroups, modelLabel, modelOptions, PROVIDERS, providerOfModel } from "./providers";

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
    expect(allModels()).toEqual([...PROVIDERS.claude.models, ...PROVIDERS.codex.models]);
    const options = modelOptions("claude-old-1", ["claude"]);
    expect(options.at(-1)).toEqual({ value: "claude-old-1", label: "claude-old-1" });
    expect(modelGroups("claude-old-1", ["claude"])).toEqual([{ provider: "claude", models: [...PROVIDERS.claude.models, { value: "claude-old-1", label: "claude-old-1" }] }]);
    expect(modelGroups("claude-haiku-5-5", ["claude"])[0].models).toEqual(PROVIDERS.claude.models);
    // With only one provider, labels don't name it.
    expect(options[0].label).toBe(modelLabel(options[0].value));
  });

  it("knows a model nobody lists yet by how its id starts", () => {
    expect(providerOfModel("gpt-6.3-astra")).toBe("codex");
    expect(providerOfModel("gpt-7-nova")).toBe("codex");
    expect(providerOfModel("claude-next-1")).toBe("claude");
    expect(modelFits("gpt-7-nova", "claude")).toBe(false);
    expect(modelFits("gpt-7-nova", "codex")).toBe(true);
    expect(modelFits("claude-next-1", "codex")).toBe(false);
  });

  it("files an unlisted model under its own provider, or the first shown when that one isn't", () => {
    expect(modelGroups("gpt-7-nova").find((g) => g.provider === "codex")?.models.at(-1)).toEqual({ value: "gpt-7-nova", label: "gpt-7-nova" });
    expect(modelGroups("gpt-7-nova", ["claude"])[0].models.at(-1)).toEqual({ value: "gpt-7-nova", label: "gpt-7-nova" });
    // With more than one provider, labels name the agent.
    expect(modelOptions("claude-opus-5-5").find((o) => o.value === "gpt-6.3-astra")?.label).toBe("Codex · GPT-6.3-Astra");
  });

  it("reads the providers turned on, keeping one on whatever is stored", () => {
    expect(enabledProviders(["codex", "claude"])).toEqual(["claude", "codex"]);
    expect(enabledProviders(["codex", "nope"])).toEqual(["codex"]);
    expect(enabledProviders([])).toEqual([DEFAULT_PROVIDER]);
    expect(enabledProviders(undefined)).toEqual([DEFAULT_PROVIDER]);
  });

  it("moves a model of a provider that's off to one that's on", () => {
    expect(enabledModel("claude-opus-5-5", ["codex"], "defaultModel")).toBe(PROVIDERS.codex.defaultModel);
    expect(enabledModel("claude-opus-5-5", ["codex"], "utilityModel")).toBe(PROVIDERS.codex.utilityModel);
    expect(enabledModel("gpt-6-sol", ["claude", "codex"], "defaultModel")).toBe("gpt-6-sol");
  });

  it("knows what Codex can do: compact and fork at completed turns", () => {
    expect(capabilities("codex")).toEqual({ fork: true, compact: true });
    expect(PROVIDERS.codex.models.map((m) => m.value)).toContain(PROVIDERS.codex.defaultModel);
    expect(PROVIDERS.codex.models.map((m) => m.value)).toContain(PROVIDERS.codex.utilityModel);
  });

  it("knows what Claude Code can do", () => {
    expect(capabilities("claude")).toEqual({ fork: true, compact: true });
    expect(PROVIDERS.claude.models.map((m) => m.value)).toContain(PROVIDERS.claude.defaultModel);
    expect(PROVIDERS.claude.models.map((m) => m.value)).toContain(PROVIDERS.claude.utilityModel);
  });
});

it("uses discovered Codex choices without losing saved models or changing the static fallback", () => {
  const models = [{ value: "gpt-7-nova", label: "Nova" }];
  const saved = PROVIDERS.codex.defaultModel;
  expect(modelOptions(saved, ["codex"], models)).toEqual([...models, { value: saved, label: saved }]);
  expect(modelOptions("gpt-7-nova", ["codex"], models)).toEqual(models);
  expect(modelOptions("gpt-7-nova", ["codex"], [])).toEqual([...PROVIDERS.codex.models, { value: "gpt-7-nova", label: "gpt-7-nova" }]);
  expect(modelOptions(null, ["claude"], models)).toEqual(PROVIDERS.claude.models);
  expect(modelLabel("gpt-7-nova", models)).toBe("Nova");
});
