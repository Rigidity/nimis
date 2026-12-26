import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Settings } from "@shared/types";
import { drafts, openDraftKey, scheduleDraftKey } from "./drafts";
import { readForm, writeForm } from "./keptForm";
import { newSlot, SchedulesView } from "./Schedules";
import { NEW_THREAD, newDraft, withoutBriefing } from "./scheduleDraft";

const settings = { defaultModel: "claude-opus-5-5", defaultPermissionMode: "auto", defaultEffort: "medium", providers: ["claude"] } as Settings;

beforeEach(() => {
  for (const slot of ["new", "new:Evening briefing"]) drafts.set(scheduleDraftKey(slot), "");
  drafts.set(openDraftKey("schedules"), "");
});

it("opens what was typed after an older version's briefing button from New schedule, once a new one isn't begun", () => {
  expect(newSlot()).toBe("new");
  drafts.set(scheduleDraftKey("new:Evening briefing"), "typed");
  expect(newSlot()).toBe("new:Evening briefing");
  drafts.set(scheduleDraftKey("new"), "typed");
  expect(newSlot()).toBe("new");
});

it("shows a briefing form that was open as an ordinary new schedule", () => {
  vi.stubGlobal("window", { nimis: {} });
  const initial = newDraft("p", settings);
  drafts.set(scheduleDraftKey("new:Evening briefing"), writeForm({ ...initial, briefing: true }, { ...initial, briefing: true, name: "Evening briefing", prompt: "Only what changed in the docs" }, true));
  drafts.set(openDraftKey("schedules"), "new:Evening briefing");
  const html = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(SchedulesView, {
    templates: [], templatesLoaded: true, projects: [], threads: [], settings, defaultProjectId: "p", openThread: () => {},
  }) }));
  vi.unstubAllGlobals();
  expect(html).toContain("Only what changed in the docs");
  expect(html).toContain('value="Evening briefing"');
});

it("starts a new thread from a kept form that was a briefing, whatever thread was picked before", () => {
  const initial = newDraft("p", settings);
  const kept = (briefing: boolean) => writeForm(initial, { ...initial, target: "t", prompt: "typed", briefing } as typeof initial, true);
  const form = readForm(initial, withoutBriefing(kept(true)));
  expect(form).toEqual({ ...initial, prompt: "typed", target: NEW_THREAD });
  expect(readForm(initial, withoutBriefing(kept(false))).target).toBe("t");
  expect(withoutBriefing("")).toBe("");
});
