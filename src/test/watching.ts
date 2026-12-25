import { expect } from "vitest";
import type { BackendOptions } from "../main/backend";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { makeBackend, makeClone, sh, tempDir, waitFor } from "./helpers";
import { watchNoteLines } from "@shared/watchNote";
import type { Thread } from "@shared/types";
import { nimisMcp, type NimisToolName } from "../main/mcp";
import { WATCH_EVENTS } from "../main/watches";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Every kind of news. */
export const ALL = [...WATCH_EVENTS];

/** A project whose origin is acme/app on a fake GitHub, with one local thread (the watcher) that has finished its first turn. */
export async function setUp(watchBatchMs: number | null = 20, now?: () => number, backgroundRuns?: () => Promise<void>, reportsBackground?: () => boolean, backend: BackendOptions = {}) {
  const github = new FakeGitHub({ repo: "acme/app" });
  const dir = tempDir();
  const { clone } = makeClone(dir);
  sh(clone, "config", "remote.origin.gh-resolved", "acme/app");
  const t = await makeBackend(dir, { github, fake: { backgroundRuns, reportsBackground }, backend: { watchBatchMs: watchBatchMs ?? undefined, now, ...backend } });
  const project = await t.backend.addProject(clone);
  const idle = (id: string) => t.statusOf(id) === "idle" && !t.backend.getQueue(id).items.length;
  /** A local thread, finished with its first turn. */
  const start = async (prompt = "hello", permissionMode: Thread["permissionMode"] = "bypassPermissions") => {
    const thread = await t.backend.createThread({ projectId: project.id, prompt, workspace: "local", permissionMode });
    await waitFor(() => t.results(thread.id).length > 0 && idle(thread.id), "the first turn");
    return thread.id;
  };
  const self = await start();
  const tools = nimisMcp(t.backend, self);
  const call = async (name: NimisToolName, input: Record<string, unknown> = {}, from = self) => {
    const result = await (from === self ? tools : nimisMcp(t.backend, from)).call(name, input);
    return { text: result.content[0].text, error: result.isError === true };
  };
  const userTexts = (id: string) => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" ? [e.event.text] : []));
  /** Count delivered envelopes even if a malformed row would fail the stricter queue parser. */
  const notes = (id: string) => userTexts(id).filter(text => watchNoteLines(text) !== null);
  /** Starts a thread through create_thread from the watcher, watching it for `watch` (all news by default), and returns its id. */
  const child = async (prompt: string, permissionMode?: Thread["permissionMode"], watch: string[] = ALL) => {
    const { text, error } = await call("create_thread", { prompt, workspace: "local", watch, ...(permissionMode ? { permissionMode } : {}) });
    expect(error, text).toBe(false);
    return JSON.parse(text).id as string;
  };
  return { ...t, dir, github, project, self, start, call, notes, userTexts, idle, child };
}
