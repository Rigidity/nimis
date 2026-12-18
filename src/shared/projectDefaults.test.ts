import { describe, expect, it } from "vitest";
import type { Settings } from "./types";
import { cleanProjectDefaults, newThreadDefaults } from "./projectDefaults";

const settings = { defaultModel: "claude-opus-5-5", defaultEffort: "medium", defaultPermissionMode: "default", providers: ["claude", "codex"] } as Settings;

describe("newThreadDefaults", () => {
  it("uses the global defaults for a project without its own", () => {
    expect(newThreadDefaults(settings, {})).toEqual({ defaultModel: "claude-opus-5-5", defaultEffort: "medium", defaultPermissionMode: "default", workspace: "worktree" });
    expect(newThreadDefaults(settings, null)).toEqual(newThreadDefaults(settings, {}));
  });

  it("puts each set project default in the global one's place", () => {
    expect(newThreadDefaults(settings, { defaults: { model: "gpt-6.3-astra", permissionMode: "bypassPermissions", workspace: "local" } }))
      .toEqual({ defaultModel: "gpt-6.3-astra", defaultEffort: "medium", defaultPermissionMode: "bypassPermissions", workspace: "local" });
  });

  it("falls back to the global model when the project's provider is turned off", () => {
    expect(newThreadDefaults({ ...settings, providers: ["claude"] }, { defaults: { model: "gpt-6.3-astra" } }).defaultModel).toBe("claude-opus-5-5");
  });

  it("keeps only known values", () => {
    expect(cleanProjectDefaults({ model: "", effort: "max", permissionMode: "yolo", workspace: "cloud" })).toEqual({ effort: "max" });
    expect(cleanProjectDefaults("nope")).toEqual({});
  });
});
