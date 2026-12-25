import type { Project, Settings } from "@shared/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { drafts, newBeadDraftKey, openDraftKey, scheduleDraftKey } from "./drafts";
import { writeForm } from "./keptForm";
import { ProjectBeads } from "./ProjectBeads";
import { SchedulesView } from "./Schedules";

const project = { id: "p", name: "Demo", path: "/demo", beads: "write" } as Project;
const settings = { defaultModel: "claude-opus-5-5", defaultPermissionMode: "auto", defaultEffort: "medium", providers: ["claude"] } as Settings;

const beads = () => renderToStaticMarkup(createElement(ProjectBeads, { project, settings: vi.fn(), start: vi.fn() }));
const schedules = () => renderToStaticMarkup(createElement(SchedulesView, {
  templates: [], templatesLoaded: true, projects: [project], threads: [], settings, defaultProjectId: "p", openThread: vi.fn(),
}));

beforeEach(() => {
  for (const key of [newBeadDraftKey("p"), scheduleDraftKey("new")]) for (const k of [key, openDraftKey(key)]) drafts.save(k, { text: "" });
  drafts.save(openDraftKey("schedules"), { text: "" });
});

it("opens a new task left half typed again, with what was typed", () => {
  expect(beads()).not.toContain("Create task");
  drafts.save(openDraftKey(newBeadDraftKey("p")), { text: "new" });
  drafts.save(newBeadDraftKey("p"), { text: writeForm({ title: "", priority: 2 }, { title: "Check the release", priority: 2 }) });
  const html = beads();
  expect(html).toContain("Create task");
  expect(html).toContain('value="Check the release"');
});

it("opens a new schedule left half typed again, with what was typed", () => {
  expect(schedules()).not.toContain("Create schedule");
  drafts.save(openDraftKey("schedules"), { text: "new" });
  drafts.save(scheduleDraftKey("new"), { text: writeForm({ name: "", prompt: "" }, { name: "Release check", prompt: "" }) });
  const html = schedules();
  expect(html).toContain("Create schedule");
  expect(html).toContain('value="Release check"');
});
