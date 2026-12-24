import { expect, it, onTestFinished, vi } from "vitest";
import { withhold, makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";

it.each(["assistant", "worker"])("requires explicit direction and manages ordinary sessions from a %s", async role => {
  const t = await makeProject({ fake: { timeScale: 0.3 } });
  const { backend, project } = t;
  onTestFinished(() => backend.shutdown());
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const base = { projectId: project.id, workspace: "local" as const, permissionMode: "auto" as const };
  const target = await backend.createThread({ ...base, prompt: "hi", provider: "codex" });
  await waitFor(() => t.results(target.id).length === 1, "first turn");
  const seq = backend.getEvents(target.id).findLast(e => e.event.kind === "reply")!.seq;
  const hidden = withhold(t.store, (await backend.createThread({ ...base, fromUser: true, prompt: "hello" })).id);
  const lead = role === "assistant" ? await backend.createAssistant({ permissionMode: "auto" })
    : await backend.createThread({ ...base, prompt: "slow report" });
  if (role === "assistant") backend.sendMessage(lead.id, "slow report");
  const mcp = nimisMcp(backend, lead.id);
  const change = (action: string, fields = {}, threadId = target.id, userRequested = true) =>
    mcp.call("manage_thread", { threadId, change: { action, ...fields }, userRequested });
  expect((await change("delete", { removeWorktree: false }, target.id, false)).isError).toBe(true);
  expect((await change("delete", { removeWorktree: false }, hidden.id)).isError).toBe(true);
  expect(t.thread(hidden.id)).toBeDefined();
  expect((await change("permission", { permissionMode: "bypassPermissions" })).isError).toBe(true);
  expect((await change("model", { model: "gpt-6-luna" })).isError).toBeFalsy();
  expect(t.thread(target.id)?.model).toBe("gpt-6-luna");
  await backend.addLink(target.id, "https://github.com/acme/app/pull/3", "reviewing");
  expect((await change("autoReview", { pr: "acme/app#3", enabled: true })).isError).toBeFalsy();
  expect(t.thread(target.id)?.links[0].reviewHead).toBeDefined();
  // An inbound worker stays on this desktop, even when a local coordinator forks it.
  backend.desktops["data"].inherited = [target.id];
  const before = backend.listThreads().length;
  const controller = new AbortController();
  const lookup = vi.spyOn(backend["threadLinks"], "lookUpGitHubRepo").mockImplementationOnce(async () => {
    controller.abort();
    return null;
  });
  try {
    const cancelled = await mcp.call("manage_thread", { threadId: target.id, userRequested: true,
      change: { action: "fork", seq, prompt: "continue" } }, { signal: controller.signal });
    expect(cancelled.isError).toBe(true);
    expect(lookup).toHaveBeenCalled();
    expect(backend.listThreads()).toHaveLength(before);
  } finally {
    lookup.mockRestore();
  }
  const fork = await change("fork", { seq, prompt: "continue" });
  expect(fork.isError, fork.content[0].text).toBeFalsy();
  const child = JSON.parse(fork.content[0].text).id;
  expect(t.thread(child)?.forkedFrom?.seq).toBe(seq);
  expect(backend.desktops.inbound(child)).toBe(true);
  expect(() => backend.desktops.inspect(child)).toThrow(/forwarded/);
  expect((await change("compact")).isError).toBeFalsy();
  expect(backend.getEvents(target.id).some(e => e.event.kind === "user" && e.event.text === "/compact")).toBe(true);
  await waitFor(() => t.statusOf(child) === "idle", "fork complete");
  expect((await change("permission", { permissionMode: "plan" }, child)).isError).toBeFalsy();
  expect(t.thread(child)?.permissionMode).toBe("plan");
  expect((await change("delete", { removeWorktree: true }, child)).isError).toBeFalsy();
  expect(t.thread(child)).toBeUndefined();
});
