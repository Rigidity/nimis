import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { rollbackPoints } from "@shared/rollback";
import type { ProviderId } from "@shared/providers";
import type { Thread } from "@shared/types";
import { FakeRunner, type FakeRunnerOptions, forkFakeSession } from "../sandbox/fakeRunner";
import { makeBackend, makeProject, sh, waitFor } from "./helpers";
import type { BackendOptions } from "../main/backend";
import { plainInput } from "../main/claude/runner";
import type { AgentInput, RunnerHooks } from "../main/runner";

export const MODELS: Record<ProviderId, string> = { claude: "claude-sonnet-5-6", codex: "gpt-6-luna" };

/** A project whose sessions make scripted edits, and record what they're sent. `dir` opens the backend another test left. */
export async function setup({ dir, fake: fakeOptions, backend: over }: { dir?: string; fake?: FakeRunnerOptions; backend?: BackendOptions } = {}) {
  /** What each next turn does before the agent gets its message, so at the turn's start. */
  const edits: (() => void | Promise<void>)[] = [];
  const sent: string[] = [];
  /** The same as Claude Code gets it: text the user didn't write is plain text. */
  const plain: string[] = [];
  const sessions: (string | null)[] = [];
  const forkSession = vi.fn<NonNullable<BackendOptions["forkSession"]>>(() => forkFakeSession());
  let recorded = async () => {};
  const runner = (thread: Thread, hooks: RunnerHooks) => {
    sessions.push(thread.sessionId);
    const fake = new FakeRunner(thread, hooks, { timeScale: 0.02, ...fakeOptions });
    const send = fake.send.bind(fake);
    fake.send = (input: AgentInput, ...rest) => {
      sent.push(typeof input === "string" ? input : input.text);
      if (typeof input !== "string") plain.push(plainInput(input).text);
      const edit = edits.shift();
      if (!edit) return send(input, ...rest);
      void recorded().then(edit).then(() => send(input, ...rest));
    };
    return fake;
  };
  const backendOptions = { findAgent: () => "/fake/agent", forkSession, ...over };
  const t = dir ? { ...(await makeBackend(dir, { runner, backend: backendOptions })), dir } : await makeProject({ runner, backend: backendOptions });
  onTestFinished(() => t.backend.shutdown());
  recorded = () => t.backend.turnsRecorded();
  const { backend, store } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const [project] = backend.listProjects();
  const idle = async (id: string, turns: number) => {
    await waitFor(() => t.results(id).length >= turns && ["idle", "error"].includes(t.statusOf(id)!), `turn ${turns}`, 20_000);
    await recorded();
  };
  const cwd = (id: string) => t.thread(id)!.cwd;
  /** Agrees to what the preview shows, as the user does. */
  const rollBack = async (id: string, seq: number) => {
    const preview = await backend.rollbacks.preview(id, seq);
    await backend.rollbacks.run(id, seq, preview.blocked === null ? preview.state : "");
  };
  const rolledBack = (id: string) => backend.getEvents(id).flatMap((e) => (e.event.kind === "rolled-back" ? [{ seq: e.seq, ...e.event }] : []));
  return {
    ...t, edits, sent, plain, sessions, forkSession, idle, cwd, rolledBack,
    /** Starts a thread whose first turn makes `edit`. */
    async start(edit: (cwd: string) => void = () => {}, { workspace = "local", provider = "claude", prompt = "first", projectId = project.id }: { workspace?: "local" | "worktree"; provider?: ProviderId; prompt?: string; projectId?: string } = {}) {
      let id = "";
      edits.push(() => edit(cwd(id)));
      ({ id } = await backend.createThread({ projectId, prompt, workspace, provider, model: MODELS[provider], permissionMode: "bypassPermissions", fromUser: true }));
      await idle(id, 1);
      // The fake reports its own name as the model.
      store.updateThread(id, { model: MODELS[provider] });
      return id;
    },
    async turn(id: string, edit: (cwd: string) => void = () => {}, text = "next") {
      const { length } = t.results(id);
      edits.push(() => edit(cwd(id)));
      backend.sendMessage(id, text);
      await idle(id, length + 1);
    },
    /** The replies the thread can go back to, oldest first. */
    points: (id: string) => rollbackPoints(backend.getEvents(id), t.thread(id)!.provider),
    preview: (id: string, seq: number) => backend.rollbacks.preview(id, seq),
    rollBack,
    undo: (id: string) => rollBack(id, rolledBack(id).at(-1)!.seq),
    refs: (id: string) => sh(cwd(id), "for-each-ref", "--format=%(refname)", `refs/nimis/checkpoints/${id}`).split("\n").filter(Boolean),
    /** All that a refused rollback must leave alone. */
    state: (id: string) => ({
      thread: { ...t.thread(id)!, updatedAt: 0 }, events: backend.getEvents(id).length, queue: t.queued(id),
      git: [sh(cwd(id), "status", "--porcelain=v2", "--branch", "--untracked-files=all"), sh(cwd(id), "ls-files", "--stage"), sh(cwd(id), "for-each-ref")],
      files: Object.fromEntries(sh(cwd(id), "ls-files", "-z", "--cached", "--others").split("\0").filter(Boolean).map((file) => [file, read(cwd(id), file)])),
    }),
  };
}

export type Test = Awaited<ReturnType<typeof setup>>;
export const write = (file: string, text: string) => (cwd: string) => writeFileSync(join(cwd, file), text);
export const read = (cwd: string, file: string) => (existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), "utf8") : null);

/** Expects both the preview and the rollback to refuse, with nothing changed. */
export async function refused(t: Test, id: string, seq: number, reason: RegExp) {
  const before = t.state(id);
  expect((await t.preview(id, seq)).blocked).toMatch(reason);
  await expect(t.rollBack(id, seq)).rejects.toThrow(reason);
  expect(t.state(id)).toEqual(before);
}

/** Runs `then` right after the nth time a rollback finds the folder free. */
export function afterCheck(t: Test, nth: number, then: () => void) {
  const rollbacks = t.backend.rollbacks as unknown as { checkFree(...args: unknown[]): void };
  const check = rollbacks.checkFree.bind(rollbacks);
  let calls = 0;
  vi.spyOn(rollbacks, "checkFree").mockImplementation((...args) => {
    check(...args);
    if (++calls === nth) then();
  });
}
