import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Settings, Thread, ThreadEvent } from "@shared/types";
import { autoReadAllowed, rulesNow } from "@shared/attention";
import { sleepAlertsSetter, SleepBanner, SleepButton, SleepSetting, sleepSetter } from "./SleepMode";
import { Timeline } from "./Timeline";

const settings = (patch: Partial<Settings> = {}) =>
  ({ sleepingSince: null, sleepAlerts: false, bypassAsks: "ask", wakeAlarms: true, readAloud: true, attentionMode: "normal", routineUpdates: {}, ...patch }) as Settings;
const setSleep = vi.fn();
const shown = (part: typeof SleepButton | typeof SleepBanner, patch?: Partial<Settings>) => renderToStaticMarkup(createElement(part, { settings: settings(patch), setSleep, setAlerts: setSleep }));

it("shows when sleep mode is on, and warns when no alarm can get through", () => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  onTestFinished(() => void vi.unstubAllGlobals());
  expect(shown(SleepButton)).not.toContain("Sleep mode is on");
  expect(shown(SleepButton, { sleepingSince: 1 })).toMatch(/aria-label="Sleep mode is on"[\s\S]*Sleep mode<\/button>/);
  expect(shown(SleepBanner)).toBe("");
  const banner = shown(SleepBanner, { sleepingSince: 1 });
  expect(banner).toMatch(/Sleep mode has been on since[\s\S]*Notifications wait until you turn it off/);
  expect(shown(SleepBanner, { sleepingSince: 1, sleepAlerts: true })).not.toContain("Notifications wait");
  expect(banner).not.toContain("nothing will wake you");
  expect(shown(SleepBanner, { sleepingSince: 1, wakeAlarms: false })).toContain("nothing will wake you");
  expect(shown(SleepSetting)).toContain("Wake-up alarms still ring.");
  expect(shown(SleepSetting)).toContain('aria-checked="false"');
  expect(shown(SleepSetting, { sleepingSince: 1 })).toContain('aria-checked="true"');
});

it("saves sleep mode on and off", async () => {
  const save = vi.fn(async (_patch: Partial<Settings>) => {});
  await sleepSetter(save)(true);
  await sleepSetter(save)(false);
  expect(save.mock.calls).toEqual([[{ sleepingSince: expect.any(Number) }], [{ sleepingSince: null }]]);
  await sleepAlertsSetter(save)(true);
  expect(save).toHaveBeenLastCalledWith({ sleepAlerts: true });
});

it("marks a call sleep mode allowed, and says that's why", () => {
  const noop = () => {};
  const events: ThreadEvent[] = [
    { kind: "reply", blocks: [{ type: "tool", id: "a", name: "Bash", input: { command: "ls" } }] },
    { kind: "auto-answered", toolUseId: "a", allowed: true, asleep: true },
    { kind: "tool-results", results: [{ toolId: "a", text: "files", isError: false }] },
  ];
  const html = renderToStaticMarkup(createElement(Timeline, {
    threadId: "t", title: "Work", agent: "Claude", loaded: true, running: false, settingUp: false, compacting: false, readAloud: false, collapseToolCalls: "none", loadOutput: async () => {},
    events: events.map((event, i) => ({ threadId: "t", seq: i + 1, at: 1, event })), approvals: [], forks: [], forkSeqs: new Set<number>(),
    onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop, openAgent: null, onOpenAgent: noop, agentPanel: null, onReply: noop,
  }));
  expect(html).toMatch(/sleep mode allowed it while you were away[\s\S]*Auto-approved/);
});

it("holds every alert while asleep, keeps quieter assistants quiet and reads nothing aloud", () => {
  const thread = { assistant: true, assistantId: "a", snoozedUntil: null } as Thread;
  const asleep = (routine?: "highlight" | "silent") => settings({ sleepingSince: 1, routineUpdates: routine ? { a: routine } : {} });
  expect(rulesNow(asleep(), thread)).toEqual({ routine: "digest", decision: "digest" });
  expect(rulesNow(asleep("highlight"), thread)).toEqual({ routine: "inbox", decision: "digest" });
  expect(rulesNow(asleep("silent"), thread)).toEqual({ routine: "silent", decision: "digest" });
  expect(autoReadAllowed(settings(), thread)).toBe(true);
  expect(autoReadAllowed(asleep(), thread)).toBe(false);
  // Unless they're let through, by the mode chosen for the day, which is also back afterwards.
  expect(autoReadAllowed(settings({ sleepingSince: 1, sleepAlerts: true }), thread)).toBe(true);
  expect(rulesNow(settings({ sleepingSince: 1, sleepAlerts: true, attentionMode: "focus" }), thread)).toEqual({ routine: "digest", decision: "immediate" });
  expect(rulesNow(settings({ attentionMode: "focus" }), thread)).toEqual({ routine: "digest", decision: "immediate" });
});
