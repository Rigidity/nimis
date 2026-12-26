import { describe, expect, it } from "vitest";
import { createHandlers } from "./api";
import { buildItems, toolCallState } from "../renderer/src/timelineItems";
import { makeProject, waitFor } from "../test/helpers";

describe("approvals", () => {
  async function localThread(prompt = "hello") {
    const t = await makeProject();
    const { project } = t;
    const created = await t.backend.createThread({ projectId: project.id, prompt, workspace: "local" });
    return { ...t, created };
  }

  it("allowing a tool call runs it, and the status follows the approval", async () => {
    const before = Date.now();
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    expect(t.statusOf(t.created.id)).toBe("awaiting-approval");
    const [request] = t.backend.pendingApprovals();
    // Preserve the original request time.
    expect(request.requestedAt).toBeGreaterThanOrEqual(before);
    expect(request.requestedAt).toBeLessThanOrEqual(Date.now());
    t.backend.resolveApproval(request.id, true);
    expect(t.statusOf(t.created.id)).toBe("running");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    const tools = buildItems(t.backend.getEvents(t.created.id)).flatMap((i) => (i.kind === "tools" ? i.tools : []));
    expect(tools.map((tool) => toolCallState(tool, false, false))).toEqual(["output-available"]);
    expect(t.eventKinds(t.created.id)).not.toContain("denied");
  });

  it("stopping a thread while it waits on an approval cancels the call without calling it denied", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    await t.backend.interruptThread(t.created.id);
    await waitFor(() => t.results(t.created.id).length === 1, "the result");
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect(t.eventKinds(t.created.id)).toContain("interrupted");
    expect(t.eventKinds(t.created.id)).not.toContain("denied");
  });

  it("a follow-up steered while an approval is open keeps the thread waiting for the user", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    await t.steer(t.created.id, "also this");
    expect(t.statusOf(t.created.id)).toBe("awaiting-approval");
  });

  it("denying a tool call with a reason records the denial", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const [request] = t.backend.pendingApprovals();
    t.backend.resolveApproval(request.id, false, "use rg instead");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    const denials = t.backend.getEvents(t.created.id).filter((e) => e.event.kind === "denied");
    expect(denials.map((e) => e.event)).toEqual([{ kind: "denied", toolUseId: request.toolUseId, reason: "use rg instead" }]);
  });

  it("an approval answered twice only counts once", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const [request] = t.backend.pendingApprovals();
    t.backend.resolveApproval(request.id, false);
    t.backend.resolveApproval(request.id, true);
    expect(() => createHandlers(t.backend, {} as never).resolveApproval(request.id, false)).toThrow(/already answered/);
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    expect(t.backend.getEvents(t.created.id).filter((e) => e.event.kind === "denied")).toHaveLength(1);
  });

  it("deleting a thread mid-turn ends its session and resolves its pending approval", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    await t.backend.deleteThread(t.created.id, false);
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect(t.thread(t.created.id)).toBeUndefined();
  });

  /** What the app is told about the thread's approvals, denials and status, in order. */
  function told(t: Awaited<ReturnType<typeof localThread>>, from: number) {
    let status: string | undefined;
    return t.events.slice(from).flatMap((e) => {
      if (e.type === "approval-requested") return [`requested ${e.request.toolUseId}`];
      if (e.type === "approval-resolved") return ["resolved"];
      if (e.type === "thread-event" && e.event.event.kind === "denied") return [`denied ${e.event.event.toolUseId}`];
      if (e.type !== "thread-updated" || e.thread.status === status) return [];
      return [(status = e.thread.status)];
    });
  }

  it("records each answer before saying the request is over, and goes back to idle after the last", async () => {
    const t = await localThread();
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the first turn");
    const from = t.events.length;
    const signal = new AbortController().signal;
    const ask = (id: string) => t.backend["requestApproval"](t.created.id, "Bash", { command: id }, id, undefined, signal);
    const answers = [ask("one"), ask("two")];
    const [one, two] = t.backend.pendingApprovals();
    t.backend.resolveApproval(one.id, false, " use rg ");
    expect(t.statusOf(t.created.id)).toBe("awaiting-approval");
    t.backend.resolveApproval(two.id, true);
    expect(await Promise.all(answers)).toEqual([
      { allow: false, message: " use rg ", userReason: "use rg" },
      { allow: true, input: { command: "two" } },
    ]);
    expect(told(t, from)).toEqual(["awaiting-approval", "requested one", "requested two", "denied one", "resolved", "resolved", "idle"]);
  });

  it("cancels a request whose call was cancelled, and restores the last turn's failure", async () => {
    const t = await localThread("apierror");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the failed turn");
    const from = t.events.length;
    const call = new AbortController();
    const answer = t.backend["requestApproval"](t.created.id, "Bash", {}, "late", undefined, call.signal);
    call.abort();
    expect(await answer).toEqual({ allow: false, message: "Cancelled." });
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(told(t, from)).toEqual(["awaiting-approval", "requested late", "resolved", "error"]);
  });

  it("sends what's queued once the last request of an idle thread is answered", async () => {
    const t = await localThread();
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the first turn");
    const signal = new AbortController().signal;
    for (const id of ["one", "two"]) void t.backend["requestApproval"](t.created.id, "Bash", {}, id, undefined, signal);
    const [one, two] = t.backend.pendingApprovals();
    t.backend.sendMessage(t.created.id, "next");
    t.backend.resolveApproval(one.id, true);
    expect(t.queued(t.created.id)).toEqual(["next"]);
    t.backend.resolveApproval(two.id, true);
    expect(t.queued(t.created.id)).toEqual([]);
    await waitFor(() => t.results(t.created.id).length === 2, "the queued turn");
  });

  it("holds what's queued when answering leaves the thread with its failed turn", async () => {
    const t = await localThread("apierror");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the failed turn");
    void t.backend["requestApproval"](t.created.id, "Bash", {}, "late", undefined, new AbortController().signal);
    t.backend.sendMessage(t.created.id, "next");
    expect(t.backend.getQueue(t.created.id).paused).toBeNull();
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    expect(t.statusOf(t.created.id)).toBe("error");
    expect(t.queued(t.created.id)).toEqual(["next"]);
    expect(t.backend.getQueue(t.created.id).paused).toMatch(/failed/);
  });
});
