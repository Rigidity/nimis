import { NO_PROJECT } from "@shared/types";
import { describe, expect, it } from "vitest";
import type { Schedule, Settings } from "@shared/types";
import { draftFrom, draftInput, draftNextRun, draftRouteError, fromLocalInput, moveDraft, NEW_THREAD, newDraft, toLocalInput } from "./scheduleDraft";

const settings = { defaultModel: "claude-opus-5-5", defaultPermissionMode: "auto", defaultEffort: "medium", providers: ["claude", "codex"] } as Settings;
const now = new Date(2026, 11, 10, 8, 30).getTime();

const schedule = (when: Schedule["when"], threadId: string | null = null): Schedule => ({
  id: "s",
  projectId: "p",
  name: "n",
  prompt: "check PRs",
  when,
  threadId,
  workspace: "local",
  model: "claude-haiku-5-5",
  permissionMode: "auto",
  effort: "high",
  paused: false,
  nextRunAt: null,
  lastRunAt: null,
  lastThreadId: null,
  lastError: null,
  createdAt: 0,
  updatedAt: 0,
});

describe("schedule drafts", () => {
  it("keeps a picked account for its own provider's models, and only for new threads", () => {
    const saved = { ...schedule({ kind: "cron", cron: "0 9 * * *" }), account: "claude:work" as const };
    const draft = draftFrom(saved, now);
    expect(draftInput(draft)?.account).toBe("claude:work");
    expect(draftInput({ ...draft, model: "gpt-6-luna" })).not.toHaveProperty("account");
    expect(draftInput({ ...draft, target: "some-thread" })).not.toHaveProperty("account");
    expect(draftInput(draftFrom(schedule(saved.when), now))).not.toHaveProperty("account");
  });

  it("blocks saving changed assistant access and wider thread permissions within the owner limit", () => {
    const route = { assistantId: "home", primaryId: "primary", provider: "claude", delivery: "thread", condition: "ready", accessRevision: "0:0:home", targetMode: "plan" } as const;
    const current = { ...schedule({ kind: "idle" }, "worker"), route, permissionMode: "auto" } as const;
    const draft = draftFrom(current);
    const owner = { id: "primary", provider: "claude", permissionMode: "auto" } as const;
    const target = { id: "worker", permissionMode: "plan" } as const;
    expect(draftRouteError(draft, current, owner, target)).toBeNull();
    expect(draftRouteError(draft, current, undefined, target)).toMatch(/Choose an available assistant/);
    expect(draftRouteError(draft, { ...current, creatorId: "creator" }, undefined, target)).toMatch(/Restore the original assistant/);
    expect(draftRouteError(draft, current, { ...owner, provider: "codex" }, target)).toBeNull();
    expect(draftRouteError(draft, current, { ...owner, permissionMode: "plan" }, target)).toBeNull();
    expect(draftRouteError(draft, current, { ...owner, permissionMode: "bypassPermissions" }, target)).toMatch(/access changed/);
    expect(draftRouteError(draft, current, owner, { ...target, permissionMode: "auto" })).toMatch(/Thread permissions changed/);
  });

  it("previews the pending check for a renamed one-time task after its trigger", () => {
    const route = { assistantId: "home", primaryId: "primary", provider: "claude", delivery: "assistant", condition: "ready", accessRevision: "0:0:home", targetMode: null } as const;
    const current = { ...schedule({ kind: "once", at: now - 60_000 }), route, nextRunAt: now + 60_000 };
    const draft = draftFrom(current);
    expect(draftNextRun({ ...draft, name: "renamed" }, now, current)).toEqual({ at: current.nextRunAt });
    expect(draftNextRun({ ...draft, prompt: "changed" }, now, current)).toHaveProperty("error");
  });

  it("previews the pending retry only for the same cron task", () => {
    const route = { assistantId: "home", primaryId: "primary", provider: "claude", delivery: "assistant", condition: "ready", accessRevision: "0:0:home", targetMode: null } as const;
    const current = { ...schedule({ kind: "cron", cron: "00 09 * * *" }), route, nextRunAt: now + 60_000 };
    const d = draftFrom(current);
    expect(draftNextRun({ ...d, name: "renamed" }, now, current)).toEqual({ at: current.nextRunAt });
    expect(draftNextRun({ ...d, prompt: "new task" }, now, current)).toEqual({ at: now + 30 * 60_000 });
  });

  it("keeps the exact owner and delivery settings, without resubmitting a grant revision", () => {
    const route = { assistantId: "home", primaryId: "primary", provider: "claude", targetMode: "auto", delivery: "thread", condition: "attention" } as const;
    const draft = draftFrom({ ...schedule({ kind: "idle" }, "worker"), route: { ...route, accessRevision: "4:0:home", targetMode: "auto" } });
    expect(draftInput(draft)?.route).toEqual(route);
    expect(draftNextRun({ ...draft, target: NEW_THREAD })).toHaveProperty("error");
  });

  it("round trips an exact worker role without an active watched thread", () => {
    const route = { assistantId: "home", primaryId: "primary", provider: "codex", targetMode: null,
      delivery: "worker", roleId: "role", condition: "ready" } as const;
    const draft = draftFrom({ ...schedule({ kind: "cron", cron: "@daily" }), route: { ...route, accessRevision: "0:0:home" } });
    expect(draftInput(draft)?.route).toEqual(route);
    expect(draftNextRun({ ...draft, route: { ...route, condition: "attention" } }, now))
      .toMatchObject({ error: expect.stringContaining("Ready") });
    expect(draftNextRun(draft, now)).toHaveProperty("at");
  });

  it("round trips idle follow-ups and requires an existing destination", () => {
    const d = draftFrom(schedule({ kind: "idle" }, "target"));
    expect(draftInput(d)).toMatchObject({ threadId: "target", when: { kind: "idle" } });
    expect(draftNextRun(d, now)).toEqual({ at: now + 60_000 });
    expect(draftNextRun({ ...d, target: NEW_THREAD }, now)).toHaveProperty("error");
  });

  it("keeps the worktree default when switching a general task to a repository", () => {
    const saved = { ...schedule({ kind: "cron", cron: "@daily" }), projectId: NO_PROJECT };
    for (const draft of [draftFrom(saved), { ...newDraft(NO_PROJECT, settings), prompt: "report" }]) {
      expect(draftInput(draft)?.workspace).toBe("local");
      expect(draftInput({ ...draft, projectId: "repo" })?.workspace).toBe("worktree");
    }
  });

  it("starts a new schedule on weekdays at 9, as a new worktree thread with the defaults", () => {
    const d = newDraft("p", settings, now);
    expect(d).toMatchObject({ target: NEW_THREAD, workspace: "worktree", model: "claude-opus-5-5", repeat: "weekdays", time: "09:00" });
    expect(draftInput(d)).toBeNull(); // no prompt yet
    expect(draftInput({ ...d, prompt: "go" })).toMatchObject({ threadId: null, when: { kind: "cron", cron: "0 9 * * 1-5" } });
    expect(draftNextRun(d, now)).toEqual({ at: new Date(2026, 11, 10, 9).getTime() });
  });

  it("reads datetime-local values in local time, both ways", () => {
    const ms = new Date(2026, 11, 24, 15, 5).getTime();
    expect(toLocalInput(ms)).toBe("2026-12-24T15:05");
    expect(fromLocalInput("2026-12-24T15:05")).toBe(ms);
    expect(fromLocalInput("")).toBeNull();
  });

  it("opens each kind of schedule in the preset it is, and saves it back the same", () => {
    for (const when of [
      { kind: "once", at: new Date(2026, 11, 24, 15, 5).getTime() },
      { kind: "cron", cron: "20 * * * *" },
      { kind: "cron", cron: "0 7 * * *" },
      { kind: "cron", cron: "30 17 * * 1-5" },
      { kind: "cron", cron: "0 9 * * 5" },
      { kind: "cron", cron: "0 9 1 * *" },
    ] as const) {
      const d = draftFrom(schedule(when, "t1"), now);
      expect(draftInput(d)).toMatchObject({ when, threadId: "t1", model: "claude-haiku-5-5", permissionMode: "auto", effort: "high" });
    }
    expect(draftFrom(schedule({ kind: "cron", cron: "0 9 * * 5" }), now)).toMatchObject({ repeat: "weekly", weekday: 5, time: "09:00" });
  });

  it("says why it can't run: a time that's passed, a missing date or a broken cron expression", () => {
    const d = { ...newDraft("p", settings, now), prompt: "go" };
    expect(draftNextRun({ ...d, repeat: "once", onceAt: "2026-12-10T08:00" }, now)).toEqual({ error: expect.stringMatching(/has passed/) });
    expect(draftNextRun({ ...d, repeat: "once", onceAt: "" }, now)).toEqual({ error: "Pick a date and time." });
    expect(draftNextRun({ ...d, repeat: "custom", cron: "0 9 * *" }, now)).toMatchObject({ error: expect.stringMatching(/five fields/) });
  });
});

describe("project defaults in schedules", () => {
  const fast = { defaults: { model: "claude-haiku-5-5", effort: "low" as const, workspace: "local" as const } };
  const careful = { defaults: { permissionMode: "plan" as const } };

  it("starts a new schedule from the project's defaults, else the global ones", () => {
    expect(newDraft("p", settings, now)).toMatchObject({ workspace: "worktree", model: "claude-opus-5-5", permissionMode: "auto", effort: "medium" });
    expect(newDraft("p", settings, now, fast)).toMatchObject({ workspace: "local", model: "claude-haiku-5-5", permissionMode: "auto", effort: "low" });
  });

  it("moves untouched choices to the new project's defaults and keeps the user's", () => {
    const draft = { ...newDraft("p", settings, now, fast), effort: "max" as const };
    expect(moveDraft(draft, settings, fast, careful)).toEqual({ workspace: "worktree", model: "claude-opus-5-5", permissionMode: "plan", effort: "max" });
  });
});
