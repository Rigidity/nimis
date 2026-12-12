import { describe, expect, it } from "vitest";
import type { Settings } from "@shared/types";
import { changedSettings, hasUnsavedSettings } from "./settingsDraft";

// Only the fields these tests touch; the functions look at whatever keys the draft has.
const base = { autoTitle: true, jiraSite: "", snoozeMinutes: [60, 180], usageStopPercent: null } as unknown as Settings;

describe("changedSettings", () => {
  it("is empty when nothing changed, even with a list rebuilt with the same values", () => {
    expect(changedSettings({ ...base, snoozeMinutes: [60, 180] }, base)).toEqual({});
  });

  it("has only the settings that changed", () => {
    expect(changedSettings({ ...base, autoTitle: false, snoozeMinutes: [60] }, base)).toEqual({ autoTitle: false, snoozeMinutes: [60] });
    expect(changedSettings({ ...base, usageStopPercent: 90 } as Settings, base)).toEqual({ usageStopPercent: 90 });
  });

  it("leaves out a setting nimis changed since the draft was taken", () => {
    // The draft was taken from `base`; nimis has since filled in the Jira site, and the user turned naming off.
    const latest = { ...base, jiraSite: "https://acme.atlassian.net" };
    const draft = { ...base, autoTitle: false };
    expect(changedSettings(draft, base)).toEqual({ autoTitle: false });
    // Against the latest settings, the draft's empty Jira site would look like a change, and Save would clear it.
    expect(changedSettings(draft, latest)).toEqual({ autoTitle: false, jiraSite: "" });
  });
});

describe("hasUnsavedSettings", () => {
  it("is false with nothing changed and nothing typed", () => {
    expect(hasUnsavedSettings({ ...base }, base, "")).toBe(false);
    expect(hasUnsavedSettings({ ...base }, base, "   ")).toBe(false);
  });

  it("is true with a changed setting", () => {
    expect(hasUnsavedSettings({ ...base, autoTitle: false }, base, "")).toBe(true);
  });

  it("is true with a snooze length typed and not added", () => {
    expect(hasUnsavedSettings({ ...base }, base, "45m")).toBe(true);
  });
});
