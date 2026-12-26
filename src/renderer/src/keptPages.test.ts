import type { Project, Settings } from "@shared/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { drafts, openDraftKey, scheduleDraftKey } from "./drafts";
import { writeForm } from "./keptForm";
import { SchedulesView } from "./Schedules";

const project = { id: "p", name: "Demo", path: "/demo" } as Project;
const settings = { defaultModel: "claude-opus-5-5", defaultPermissionMode: "auto", defaultEffort: "medium", providers: ["claude"] } as Settings;

const schedules = () => renderToStaticMarkup(createElement(SchedulesView, {
  templates: [], templatesLoaded: true, projects: [project], threads: [], settings, defaultProjectId: "p", openThread: vi.fn(),
}));

beforeEach(() => {
  for (const k of [scheduleDraftKey("new"), openDraftKey(scheduleDraftKey("new"))]) drafts.save(k, { text: "" });
  drafts.save(openDraftKey("schedules"), { text: "" });
});

it("opens a new schedule left half typed again, with what was typed", () => {
  expect(schedules()).not.toContain("Create schedule");
  drafts.save(openDraftKey("schedules"), { text: "new" });
  drafts.save(scheduleDraftKey("new"), { text: writeForm({ name: "", prompt: "" }, { name: "Release check", prompt: "" }) });
  const html = schedules();
  expect(html).toContain("Create schedule");
  expect(html).toContain('value="Release check"');
});
