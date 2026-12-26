import type { Thread } from "@shared/types";
import type { FakeRunnerOptions } from "../sandbox/fakeRunner";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { makeBackend, makeClone, sh, tempDir, waitFor } from "./helpers";
import { Backend, type BackendOptions } from "../main/backend";
import { type FoundLink, githubLink, parseGitHubRef } from "../main/links";

/**
 * A project whose repository gh takes for acme/app (its origin is a local bare repository, so
 * nothing goes over the network), with a fake GitHub where the fake agent opens its PRs.
 */
export async function ghProject(backend: BackendOptions = {}, fake?: FakeRunnerOptions) {
  const github = new FakeGitHub({ repo: "acme/app" });
  const dir = tempDir();
  const { clone } = makeClone(dir);
  sh(clone, "config", "remote.origin.gh-resolved", "acme/app");
  const t = await makeBackend(dir, { github, backend, fake });
  const project = await t.backend.addProject(clone);
  /**
   * The automatic links nimis's earlier detection made from what a message mentions ("fix PR #1",
   * "review other/lib#5"): issues until GitHub says otherwise, reviewing if the message says review.
   * nimis no longer makes these. Links of this shape can still come from older databases (the
   * cleanup migration only removes the reviewing ones) or from a person, so these tests start from them.
   */
  const mentioned = (id: string, text: string) => {
    const role = /\breview/i.test(text) ? "reviewing" : "implementing";
    const refs = [
      ...Array.from(text.matchAll(/(?<![\w/])([\w-]+\/[\w.-]+)#(\d+)/g), (m) => `${m[1]}#${m[2]}`),
      ...Array.from(text.matchAll(/\b(?:issues?|prs?|fix(?:es)?)\s+(#\d+(?:\s*(?:,|and)\s*#\d+)*)/gi), (m) => m[1].match(/\d+/g)!.map((n) => `acme/app#${n}`)).flat(),
    ];
    const found = [...new Set(refs)].map((ref) => ({ ...githubLink(ref.split("#")[0], "github-issue", ref.split("#")[1]), role }) as FoundLink);
    if (found.length) t.backend["threadLinks"].saveLinks(id, found, "auto");
  };
  /** Starts a thread and waits for its first turn to end. */
  const start = async (prompt = "hello", workspace: "worktree" | "local" = "worktree", permissionMode: Thread["permissionMode"] = "bypassPermissions") => {
    const thread = await t.backend.createThread({ projectId: project.id, prompt, workspace, permissionMode });
    mentioned(thread.id, prompt);
    await waitFor(() => t.results(thread.id).length > 0 && t.statusOf(thread.id) === "idle", "the first turn");
    return thread.id;
  };
  const send = async (id: string, text: string) => {
    const turns = t.results(id).length;
    t.backend.sendMessage(id, text);
    mentioned(id, text);
    await waitFor(() => t.results(id).length > turns && t.statusOf(id) === "idle", "the turn");
  };
  const link = (id: string, ref: string) => t.thread(id)!.links.find((l) => l.ref === ref);
  /** The ref and number of the thread's first link: the PR its agent opened. */
  const pr = (id: string) => {
    const ref = t.thread(id)!.links[0].ref;
    return { ref, number: parseGitHubRef(ref)!.number };
  };
  const settledBy = (id: string) => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "auto-settled" ? [e.event.links.map((l) => `${l.ref} ${l.state}`)] : []));
  return { ...t, dir, github, project, clone, start, send, link, pr, settledBy };
}

/**
 * States that keep Nimis from giving an idle thread a turn. Calling one puts the thread in it and
 * returns a function that takes it out. Real ones often come together (an approval changes the
 * status too, say), so each is set alone, to show that Nimis checks it.
 */
export function busyWith(backend: Backend, id: string) {
  const add = (set: Set<string>) => () => { set.add(id); return () => void set.delete(id); };
  const put = <T>(map: Map<string, T>, value: T) => () => { map.set(id, value); return () => void map.delete(id); };
  return {
    "yet to answer a message": put(backend["pending"], []),
    "running background work": put(backend["tasks"], new Map([["task", { active: true } as never]])),
    "waiting for approval": put(backend["approvals"]["pending"], { request: { threadId: id } } as never),
    "being interrupted": add(backend["interrupted"]),
    "being stopped": put(backend["pendingStops"], {}),
    "stopped": add(backend["lastTurnStopped"]),
    "changing permissions": put(backend["changingPermissions"], { pending: undefined }),
    "with a paused queue": put(backend["queuePaused"], "Paused"),
    "waiting to be resumed": put(backend["resumes"], { held: [] }),
    "switching sessions": put(backend["handoffs"], null),
    "being deleted": put(backend["deleting"], Promise.resolve({ keptBranch: null })),
    "being reset": () => { backend["managingAssistant"] = id; return () => { backend["managingAssistant"] = null; }; },
  };
}
