import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// The MCP SDK comes with the Agent SDK, which serves nimis's tools through it.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { FakeTitler } from "../sandbox/fakeTitler";
import { makeBackend, makeProject, makeRepo, sh, waitFor } from "../test/helpers";
import { parseSenderNote, toolThreadId } from "@shared/threadRefs";
import { buildItems } from "../renderer/src/timelineItems";
import { childPermissionMode, nimisMcp, type NimisToolName } from "./mcp";
import { mcpServer } from "./claude/runner";
import { claudeRecord } from "./claude/events";

/** A project whose origin is acme/app on GitHub, with one local thread that has finished its first turn. */
async function setUp(prompt = "hello") {
  const t = await makeProject();
  sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
  const self = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
  await waitFor(() => t.statusOf(self.id) === "idle", "the first turn");
  const tools = nimisMcp(t.backend, self.id);
  /** Calls a tool as the thread's session would, and returns its text. Fails the test if the tool reported an error. */
  const call = async (name: NimisToolName, input: Record<string, unknown> = {}) => {
    const result = await tools.call(name, input);
    if (result.isError) throw new Error(`${name} failed: ${result.content[0].text}`);
    return result.content[0].text;
  };
  const json = async (name: NimisToolName, input: Record<string, unknown> = {}) => JSON.parse(await call(name, input));
  /** Calls a tool expecting it to fail, and returns its error text. */
  const fails = async (name: NimisToolName, input: Record<string, unknown> = {}) => {
    const result = await tools.call(name, input);
    expect(result.isError).toBe(true);
    return result.content[0].text;
  };
  /** Another local thread in the project, finished with its first turn. */
  const other = async (prompt = "other work") => {
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the other thread's first turn");
    return thread.id;
  };
  const userTexts = (id: string) => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" ? [e.event.text] : []));
  return { ...t, self: self.id, tools, call, json, fails, other, userTexts };
}

describe("nimis MCP server", () => {
  it("gates wake-ups, checks workers, and backs up each request once without relaying worker text", async () => {
    const wake = vi.fn<NonNullable<import("./backend").BackendOptions["wake"]>>().mockImplementation(async (_, accepted) => {
      accepted();
      return "started";
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("{}"));
    const t = await makeProject({ backend: { wake, fetch } });
    const assistant = await t.backend.createAssistant({});
    const tools = nimisMcp(t.backend, assistant.id);
    const input = { message: "Private details", requestId: "batch", spokenReason: "The tests passed." };
    expect((await tools.call("wake_user", input)).content[0].text).toMatch(/off/);
    t.store.setSetting("wakeAlarms", "false");
    expect((await tools.call("wake_user", input)).isError).toBe(true);
    await t.backend.updateSettings({ wakeAlarms: true, ntfyTopic: "test-topic" });
    expect((await tools.call("wake_user", input, { signal: AbortSignal.abort() })).isError).toBe(true);
    expect((await tools.call("wake_user", { ...input, spokenReason: "Private details" })).isError).toBe(true);
    expect((await tools.call("wake_user", { ...input, message: " " })).isError).toBe(true);
    const first = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(first.id) === "idle", "first worker done");
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" });
    const batch = { ...input, workerThreadIds: [first.id, worker.id] };
    await waitFor(() => t.statusOf(worker.id) === "running", "second worker running");
    expect((await tools.call("wake_user", batch)).isError).toBe(true);
    expect((await tools.call("wake_user", batch)).content[0].text).toMatch(new RegExp(`Worker ${worker.id} is still running`));
    expect(wake).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    t.backend.sendMessage(worker.id, "queued behind the slow turn");
    await t.backend.interruptThread(worker.id, { pauseQueue: true });
    await waitFor(() => t.statusOf(worker.id) === "idle", "second worker interrupted");
    // Queued work still refuses the alarm; a stopped worker rings, noted for the user.
    expect(t.store.listQueue(worker.id)).toHaveLength(1);
    expect((await tools.call("wake_user", batch)).content[0].text).toMatch(/has queued messages, even if its queue is paused/);
    expect(wake).not.toHaveBeenCalled();
    t.backend.removeQueuedMessage(t.store.listQueue(worker.id)[0].id);
    expect(JSON.parse((await tools.call("wake_user", { ...batch, requestId: "stopped" })).content[0].text))
      .toMatchObject({ alarm: "started", note: `Worker ${worker.id} was stopped. Tell the user.` });
    const failing = await t.backend.createThread({ projectId: t.project.id, prompt: "fail", workspace: "local" });
    await waitFor(() => t.statusOf(failing.id) === "error", "failing worker done");
    expect(JSON.parse((await tools.call("wake_user", { ...input, requestId: "failed", workerThreadIds: [failing.id] })).content[0].text))
      .toMatchObject({ note: `Worker ${failing.id} failed. Tell the user.` });
    expect(wake).toHaveBeenCalledTimes(2);
    wake.mockClear();
    fetch.mockClear();
    t.backend.shutdown();
    const restarted = await makeBackend(t.dir, { backend: { wake, fetch, now: () => new Date(2026, 0, 1, 23).getTime() } });
    await restarted.backend.updateSettings({ phoneQuietHours: { enabled: true, start: "22:00", end: "08:00" } });
    const coordinator = nimisMcp(restarted.backend, assistant.id);
    // The stop outlives a restart.
    wake.mockResolvedValueOnce("duplicate");
    expect(JSON.parse((await coordinator.call("wake_user", { ...batch, requestId: "stopped" })).content[0].text))
      .toMatchObject({ note: `Worker ${worker.id} was stopped. Tell the user.` });
    wake.mockClear();
    fetch.mockClear();
    restarted.backend.sendMessage(worker.id, "retry");
    await waitFor(() => restarted.statusOf(worker.id) === "idle" && restarted.results(worker.id).at(-1)?.ok === true, "worker retry done");
    let finish!: () => void;
    wake.mockImplementationOnce((_, accepted) => new Promise((resolve) => {
      accepted();
      finish = () => resolve("started");
    }));
    const pending = coordinator.call("wake_user", batch);
    await waitFor(() => fetch.mock.calls.length === 1, "backup before audio completes");
    finish();
    expect((await pending).content[0].text).toContain("accepted by ntfy");
    expect(wake).toHaveBeenCalledWith({ ...input, thread: assistant.title }, expect.any(Function));
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      priority: 4, topic: "test-topic", title: "Nimis wake-up alarm", message: "Time to wake up. Open Nimis on your computer for details.",
    });
    expect(String(fetch.mock.calls[0][1]?.body)).not.toContain(input.message);
    wake.mockResolvedValueOnce("duplicate");
    await nimisMcp(restarted.backend, worker.id).call("wake_user", input);
    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockRejectedValueOnce(new Error("private server text"));
    wake.mockImplementationOnce(async (_, accepted) => { accepted(); return "alarm unavailable"; });
    const failed = await nimisMcp(restarted.backend, worker.id).call("wake_user", { ...input, requestId: "next" });
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toMatch(/unavailable.*ntfy failed/);
  });

  it("adds a project by its path, for a user with no folder picker at hand", async () => {
    const t = await setUp();
    const repo = makeRepo(join(t.dir, "second"));
    const added = await t.json("add_project", { path: repo + "/" });
    expect(added).toMatchObject({ name: "second", path: repo });
    expect(t.backend.listProjects().map((p) => p.path)).toEqual([t.repo, repo]);
    // Adding it again gives the same project.
    expect(await t.json("add_project", { path: repo })).toEqual(added);
    expect(await t.fails("add_project", { path: "second" })).toContain("isn't a full path");
    expect(await t.fails("add_project", { path: t.dir })).toContain("is not a git repository");
    expect(await t.fails("add_project", {})).toBe("Give either path, for a folder that's already there, or repo, to clone one.");
    expect(await t.fails("add_project", { path: repo, repo: "acme/app", userRequested: true })).toBe("Give either path, for a folder that's already there, or repo, to clone one.");
  });

  it("serves every tool over MCP, as the session sees them", async () => {
    const t = await setUp();
    const warn = vi.spyOn(process, "emitWarning");
    const server = mcpServer(t.tools.server());
    // Calls that wait on the user (relaunch_nimis) stay in the turn rather than going to the background.
    expect(server).toMatchObject({ type: "sdk", name: "nimis", disableAutoBackground: true });
    // The SDK's own MCP client, connected in memory as the Agent SDK connects the session.
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "desktop_work",
      "manage_desktop_work",
      "list_schedules",
      "preview_schedule",
      "create_schedule",
      "update_schedule",
      "set_schedule_paused",
      "run_schedule_now",
      "delete_schedule",
      "propose_assistant_settings",
      "propose_worker_role",
      "current_thread",
      "list_projects",
      "add_project",
      "list_threads",
      "get_thread",
      "get_events",
      "search_thread",
      "read_message",
      "get_queue",
      "list_tasks",
      "get_changes",
      "get_diff",
      "manage_thread", "manage_project",
      "create_thread",
      "send_message",
      "edit_queued",
      "remove_queued",
      "move_queued",
      "resume_queue",
      "stop_task",
      "watch_thread",
      "unwatch_thread",
      "answer_approval",
      "wake_user",
      "list_checklist", "edit_checklist",
      "mark_ready", "share_outcome", "suggest_work",
      "notify_user",
      "change_settings",
      "get_themes", "change_theme",
      "answer_question",
      "interrupt_thread",
      "complete_worker", "search_code", "read_code", "git_log",
      "snooze_thread", "unsnooze_thread",
      "settle_thread",
      "unsettle_thread",
      "rename_thread",
      "link",
      "unlink",
      "set_link_role",
      "record_pr_outcome",
      "ask_user", "list_dashboard", "close_item",
      "get_usage",
      "relaunch_nimis",
    ]);
    // A tool whose schema couldn't be converted would be left out, with a warning.
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    expect(tools.find((tool) => tool.name === "get_thread")).toMatchObject({ inputSchema: { required: ["threadId"] }, annotations: { readOnlyHint: true } });
    expect(tools.find((tool) => tool.name === "propose_worker_role")).toMatchObject({
      inputSchema: { required: ["role"] }, annotations: { readOnlyHint: false },
    });
    expect(tools.find((tool) => tool.name === "desktop_work")?.description).toContain("A suggested route never grants permission");
    expect(tools.find((tool) => tool.name === "desktop_work")?.description).toContain("Check once if needed at handoff");
    expect(tools.find((tool) => tool.name === "manage_desktop_work")?.description).toContain("Delivery and updates are asynchronous");
    expect(tools.find((tool) => tool.name === "manage_desktop_work")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.find((tool) => tool.name === "interrupt_thread")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // Bypass skips ordinary prompts, not questions for the user or Claude Code's safety checks.
    const modes = (tools.find((tool) => tool.name === "create_thread")?.inputSchema.properties?.permissionMode as { description: string }).description;
    expect(modes).toMatch(/"bypassPermissions" \([^)]*questions for the user[^)]*safety checks/);
    expect(client.getInstructions()).toMatch(/Nimis is the app running this session/);
    expect(client.getInstructions()).toContain("Do not seek extra permission for work the user requested");
    expect(client.getInstructions()).toContain("Existing decisions need no reconfirmation");
    expect(client.getInstructions()).toContain("Before telling the user a PR is ready");
    expect(client.getInstructions()!.length).toBeLessThanOrEqual(1024);
    expect(client.getInstructions()).toContain("safety and sandbox checks follow Ask (default), Approve or Reject");
    expect(tools.find((tool) => tool.name === "create_thread")?.description).toContain("Unless explicitly asked to work in chat, assistants reuse or start a visible thread for requested code or PR reviews and substantial creative or asset work. Workers use native subagents for independent reviews within their thread");

    const ready = tools.find(tool => tool.name === "mark_ready")?.description;
    expect(ready).toContain("Record that clean independent review covers a PR's current changes, even while CI runs");
    expect(ready).toContain("lists it as ready once GitHub shows that the reviewed commit's checks passed");
    expect(ready).toContain("If review stops without a clean result, still publish as requested and call this with notReady explaining why");
    expect(ready).toContain("each linked to a visible open worker on this or a linked computer");
    expect(ready).not.toContain("once they can review or merge it");

    const result = (await client.callTool({ name: "current_thread", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(result.content[0].text)).toMatchObject({ id: t.self, you: true });
    expect(await client.callTool({ name: "link", arguments: {} })).toMatchObject({ isError: true });
    await client.close();
  });

  it("checks a call's input as the server does", async () => {
    const t = await setUp();
    expect(await t.fails("link", {})).toMatch(/target/);
    expect(await t.fails("set_link_role", { link: "#1", role: "watching" })).toMatch(/role/);
    expect(await t.fails("record_pr_outcome", { pr: "#1", reviewRounds: -1 })).toMatch(/reviewRounds/);
    expect(await t.fails("get_thread", { threadId: "nope" })).toMatch(/No thread has the id "nope"/);
  });
});

describe("reading", () => {
  it("shows the calling thread, the projects and the threads", async () => {
    const t = await setUp("Review PR #12");
    // A mention links nothing on its own; the thread's agent links what it reviews.
    expect(t.thread(t.self)!.links).toEqual([]);
    await t.backend.addLink(t.self, "#12", "reviewing", "agent");
    const second = await t.other();
    await t.backend.settleThread(second);

    const current = await t.json("current_thread");
    const title = t.thread(t.self)!.title;
    expect(current).toMatchObject({ id: t.self, title, project: t.project.name, status: "idle", you: true });
    expect(current.links).toEqual([{ ref: "acme/app#12", kind: "issue", role: "reviewing", url: "https://github.com/acme/app/issues/12" }]);
    expect(current.recentMessages).toBeUndefined();

    expect(await t.json("list_projects")).toEqual([{ id: t.project.id, name: t.project.name, path: t.repo, activeThreads: 1 }]);

    // Settled threads only when asked for.
    expect(await t.json("list_threads")).toEqual([
      { id: t.self, title, project: t.project.name, status: "idle", you: true, links: ["acme/app#12: issue, reviewing"] },
    ]);
    const all = await t.json("list_threads", { includeSettled: true, project: t.project.name.toUpperCase() });
    expect(all.map((th: { id: string; settled?: boolean }) => [th.id, !!th.settled])).toEqual(
      expect.arrayContaining([
        [t.self, false],
        [second, true],
      ]),
    );
    expect(await t.fails("list_threads", { project: "nope" })).toMatch(/No project is "nope"/);
  });

  it("says when a snoozed thread comes back", async () => {
    const t = await setUp();
    const other = await t.other();
    t.backend.snoozeThread(other, 60);
    const at = new Date(t.thread(other)!.snoozedUntil!).toISOString();
    const listed = await t.json("list_threads");
    expect(listed.find((th: { id: string }) => th.id === other)).toMatchObject({ snoozedUntil: at });
    expect(listed.find((th: { id: string }) => th.id === t.self).snoozedUntil).toBeUndefined();
    expect(await t.json("get_thread", { threadId: other })).toMatchObject({ snoozedUntil: at });
  });

  it("shows another thread's last few messages, shortened, without tool-only and subagent messages", async () => {
    const t = await setUp();
    const second = await t.other("x".repeat(500));
    const turn = async (text: string) => {
      const turns = t.results(second).length;
      t.backend.sendUserMessage(second, text);
      await waitFor(() => t.results(second).length > turns && t.statusOf(second) !== "running", "the turn");
    };
    // The fake's sub-agents' own text and tool calls aren't messages of the thread's; only its two lines around them are.
    const SPLIT = "I'll split this between two sub-agents: one surveys the repo while the other checks the tests in the background.";
    const SURVEY = "The survey is done: It's a tiny demo: a README, a package.json and `src/index.ts`, whose `main()` prints a greeting. The test check is still running in the background; I'll report back when it finishes.";
    const BACKGROUND = "The background agent \"Check the test setup\" finished: Tests run with `npm test` (Node's built-in runner, 3 tests in `src/greet.test.ts`), and all of them pass.";
    await turn("agent please");
    // The background sub-agent reports in a turn the session takes by itself; wait for it, so it can't land later.
    const ended = t.results(second).length;
    await waitFor(() => t.results(second).length > ended && t.statusOf(second) === "idle", "the background agent's report");
    await turn("fail now");
    expect(t.statusOf(second)).toBe("error");

    const thread = await t.json("get_thread", { threadId: second });
    expect(thread).toMatchObject({ id: second, status: "error", error: "error during execution", model: "fake-agent", permissionMode: "bypassPermissions" });
    expect(thread.you).toBeUndefined();
    expect(thread.recentMessages).toEqual([
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: `You said: ${"x".repeat(389)}…` },
      { at: expect.stringMatching(/ [AP]M /), from: "user", text: "agent please" },
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: SPLIT },
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: SURVEY },
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: BACKGROUND },
      { at: expect.stringMatching(/ [AP]M /), from: "user", text: "fail now" },
    ]);
    // Only the last six.
    await turn("one");
    expect((await t.json("get_thread", { threadId: second })).recentMessages.map((m: { text: string }) => m.text)).toEqual([
      SPLIT,
      SURVEY,
      BACKGROUND,
      "fail now",
      "one",
      "You said: one",
    ]);
    // The latest reply is kept whole, since what a watcher reports (test results, say) comes last; the rest stay short.
    const long = "y".repeat(1000);
    await turn(long);
    const preview = await t.json("get_thread", { threadId: second, compact: true });
    expect(preview).toMatchObject({ workspace: "local", queuedMessages: 0, permissionMode: thread.permissionMode });
    expect(preview.recentMessages).toEqual([
      { at: expect.stringMatching(/ [AP]M /), from: "user", text: `${"y".repeat(399)}…` },
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: `You said: ${"y".repeat(389)}…` },
    ]);
    const latest = (await t.json("get_thread", { threadId: second })).recentMessages.slice(-2);
    expect(latest).toEqual([
      { at: expect.stringMatching(/ [AP]M /), from: "user", text: `${"y".repeat(399)}…` },
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: `You said: ${long}` },
    ]);
  });

  it("reads messages from every shape of stored event", async () => {
    const t = await setUp();
    const second = await t.other("first");
    // Stored as the live session would store them; a message with nothing worth keeping isn't stored at all.
    const sdk = (message: unknown) => {
      const record = claudeRecord(message);
      if (record) t.store.appendEvent(second, record);
    };
    const assistant = (content: unknown, parent: string | null = null) => sdk({ type: "assistant", parent_tool_use_id: parent, message: { content } });
    assistant("plain string content");
    assistant(["not a block", 3]);
    assistant([{ type: "text", text: "  " }, { type: "tool_use", id: "1", name: "Bash", input: {} }]);
    assistant([{ type: "text", text: "from a subagent" }], "task");
    sdk({ type: "user", parent_tool_use_id: null, message: { content: "a tool result" } });
    sdk({ type: "result", subtype: "success" });
    assistant([{ type: "text", text: "kept" }]);
    // More blank ones than get_thread shows: they mustn't take the places of real messages.
    for (let i = 0; i < 8; i++) assistant([{ type: "text", text: "\n" }, { type: "tool_use", id: `b${i}`, name: "Bash", input: {} }]);
    t.store.appendEvent(second, { kind: "setup", stream: "info", text: "setup output" });
    t.store.appendEvent(second, { kind: "error", text: "it broke" });
    expect((await t.json("get_thread", { threadId: second })).recentMessages).toEqual([
      { at: expect.stringMatching(/ [AP]M /), from: "unattributed", text: "first" },
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: "You said: first" },
      { at: expect.stringMatching(/ [AP]M /), from: "assistant", text: "kept" },
      { at: expect.stringMatching(/ [AP]M /), from: "nimis", text: "Error: it broke" },
    ]);
  });

  it("shows plan usage and the thread's cost", async () => {
    const t = await setUp();
    const usage = await t.json("get_usage");
    expect(usage.thisThreadProvider).toBe("Claude Code");
    expect(usage.plans["Claude Code"].limits).toEqual([
      { limit: "5-hour", used: expect.stringMatching(/^\d+%$/), resetsAt: expect.any(String) },
      { limit: "Weekly", used: expect.stringMatching(/^\d+%$/), resetsAt: expect.any(String) },
    ]);
    expect(usage.thisThreadCostUsd).toBe(0.01);
    expect(usage.mergedPrs).toMatch(/^No usage by model recorded/);
  });
});

describe("steering threads", () => {
  it("starts a thread in this thread's project, in a worktree, at the user's default permission mode when that's within its own", async () => {
    const t = await setUp();
    // Creating the worktree fetches from origin, which here is a made-up GitHub repository.
    sh(t.repo, "remote", "remove", "origin");
    const created = await t.json("create_thread", { watch: [], prompt: "Fix the flaky test", title: "Flaky test", effort: "low", model: "claude-sonnet-5-5" });
    expect(created).toMatchObject({ title: "Flaky test", project: t.project.name, status: "creating" });
    await waitFor(() => t.statusOf(created.id) === "idle", "the new thread's first turn");
    const thread = t.thread(created.id)!;
    // The fake agent reports its own model once it starts, so check the one it was started with.
    expect(t.runnerThreads.at(-1)).toMatchObject({ id: created.id, model: "claude-sonnet-5-5" });
    expect(thread).toMatchObject({ workspace: "worktree", permissionMode: "auto", effort: "low", titleSource: "auto" });
    expect(thread.worktreePath).toBeTruthy();
    // It says who sent it, so the new thread (and the user) can tell it isn't the user's.
    expect(t.userTexts(created.id)).toEqual([`Fix the flaky test\n\n(Sent by another Nimis thread, id ${t.self}.)`]);

    expect(await t.fails("create_thread", { watch: [], prompt: "x", project: "nope" })).toMatch(/No project/);
    // Without a model or effort, the user's defaults.
    const plain = await t.json("create_thread", { watch: [], prompt: "Another", workspace: "local" });
    expect(t.runnerThreads.find((r) => r.id === plain.id)).toMatchObject({ model: "claude-opus-5-6", effort: "medium", cwd: t.repo });
    // Empty before the note saying who sent it, so not sent.
    expect(await t.fails("create_thread", { watch: [], prompt: "  " })).toMatch(/empty/);
  });

  it("starts a thread hidden from other computers when asked", async () => {
    const t = await setUp();
    const input = { watch: [], prompt: "Quiet work", workspace: "local" };
    const plain = await t.json("create_thread", input);
    expect(t.store.isHiddenFromComputers(plain.id)).toBe(false);
    const { id } = await t.json("create_thread", { ...input, hideFromComputers: true });
    expect(t.store.isHiddenFromComputers(id)).toBe(true);
    expect(await t.fails("create_thread", { ...input, hideFromComputers: true, device: "Other" })).toMatch(/can't be hidden/);
  });

  it("links what create_thread is given, and only the first URL of a prompt without it", async () => {
    const t = await setUp();
    const prompt = "Implement https://github.com/acme/app/issues/3. Related: other/lib#9 and https://github.com/other/lib/pull/4.";
    const given = await t.json("create_thread", { watch: [], prompt, workspace: "local", links: [{ target: "other/lib#9", role: "reviewing" }] });
    expect(t.thread(given.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["other/lib#9 reviewing agent"]);
    const found = await t.json("create_thread", { watch: [], prompt, workspace: "local" });
    await waitFor(() => t.thread(found.id)!.links.length > 0, "the link");
    expect(t.thread(found.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["acme/app#3 implementing auto"]);
    expect(await t.fails("create_thread", { watch: [], prompt, workspace: "local", links: [{ target: "nonsense" }] })).toMatch(/isn't a GitHub issue or PR/);
    await waitFor(() => [given, found].every(({ id }) => t.statusOf(id) === "idle"), "both turns");
  });

  it("keeps complete suggestions automatic and preserves an exact user-specified name", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ autoTitle: false });
    const input = { watch: [], workspace: "local", prompt: "Fix flaky test", title: "Investigate intermittent login failures" };
    const suggested = await t.json("create_thread", input);
    expect(t.thread(suggested.id)).toMatchObject({ title: input.title, titleSource: "auto" });
    const exact = await t.json("create_thread", { ...input, exactTitle: true });
    expect(t.thread(exact.id)).toMatchObject({ title: input.title, titleSource: "user" });
    await waitFor(() => [suggested, exact].every(({ id }) => t.statusOf(id) === "idle"), "both turns");
    expect(t.backend.titlingThreads()).toEqual([]);
  });

  it("records which thread started a thread, and forgets it when that thread is deleted", async () => {
    const t = await setUp();
    const created = await t.json("create_thread", { watch: [], prompt: "Child work", workspace: "local" });
    await waitFor(() => t.statusOf(created.id) === "idle", "the child's first turn");
    expect(t.thread(created.id)!.parentId).toBe(t.self);
    // Agents see it too.
    expect((await t.json("list_threads")).find((th: { id: string }) => th.id === created.id)).toMatchObject({ startedBy: t.self });
    // Threads the user starts have no parent.
    expect(t.thread(t.self)!.parentId).toBeNull();

    await t.backend.deleteThread(t.self, false);
    expect(t.thread(created.id)!.parentId).toBeNull();
    // The renderer hears that the child has no parent now.
    const update = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === created.id);
    expect(update).toMatchObject({ thread: { parentId: null } });
  });

  it("lets an agent pick a new thread's permission mode, up to its own", async () => {
    const t = await setUp();
    await t.backend.setPermissionMode(t.self, "auto");
    // Its own mode and anything below it are allowed.
    for (const mode of ["auto", "plan"] as const) {
      const created = await t.json("create_thread", { watch: [], prompt: `in ${mode}`, workspace: "local", permissionMode: mode });
      expect(created.permissionMode).toBe(mode);
      expect(t.thread(created.id)!.permissionMode).toBe(mode);
    }
    // Anything above it is refused, and nothing is started.
    const before = t.backend.listThreads().length;
    expect(await t.fails("create_thread", { watch: [], prompt: "more", workspace: "local", permissionMode: "bypassPermissions" })).toMatch(/in "Auto" mode.*in "Bypass" mode, which allows more/);
    for (const permissionMode of ["default", "acceptEdits"]) {
      expect(await t.fails("create_thread", { watch: [], prompt: "legacy", workspace: "local", permissionMode })).toMatch(/permissionMode/);
    }
    expect(t.backend.listThreads()).toHaveLength(before);
    // Without one, the user's default, lowered to the agent's own when the default allows more.
    await t.backend.updateSettings({ defaultPermissionMode: "bypassPermissions" });
    expect((await t.json("create_thread", { watch: [], prompt: "lowered", workspace: "local" })).permissionMode).toBe("auto");
    await t.backend.updateSettings({ defaultPermissionMode: "plan" });
    expect((await t.json("create_thread", { watch: [], prompt: "kept", workspace: "local" })).permissionMode).toBe("plan");
    // The thread's mode now, not the one it started with, is the limit.
    await t.backend.setPermissionMode(t.self, "plan");
    expect(await t.fails("create_thread", { watch: [], prompt: "edits", workspace: "local", permissionMode: "auto" })).toMatch(/in "Plan" mode.*in "Auto" mode/);
  });

  it("starts threads from the project's defaults: explicit > role > project > global, capped at the agent's own mode", async () => {
    const t = await setUp();
    await t.backend.setPermissionMode(t.self, "auto");
    await t.backend.updateSettings({ defaultModel: "claude-opus-5-5", defaultEffort: "medium", defaultPermissionMode: "auto" });
    const run = (id: string) => t.runnerThreads.find(r => r.id === id);
    // The fake agent reports its own model once it starts, so the model it was started with.
    const started = async (id: string) => {
      await waitFor(() => !!run(id), "the new thread's runner");
      const { workspace, effort, permissionMode } = t.thread(id)!;
      return { workspace, effort, permissionMode, model: run(id)!.model, cwd: run(id)!.cwd };
    };
    // Unset project fields use the global defaults, as before.
    const global = await t.json("create_thread", { watch: [], prompt: "global", workspace: "local" });
    expect(global).toMatchObject({ workspace: "local", effort: "medium", permissionMode: "auto" });
    expect(await started(global.id)).toMatchObject({ model: "claude-opus-5-5", effort: "medium", permissionMode: "auto" });

    t.backend.updateProject(t.project.id, { defaults: { model: "claude-sonnet-5-5", effort: "high", permissionMode: "plan", workspace: "local" } });
    // No workspace given: the project's "local", so no worktree.
    const project = await t.json("create_thread", { watch: [], prompt: "project" });
    expect(await started(project.id)).toMatchObject({ workspace: "local", model: "claude-sonnet-5-5", effort: "high", permissionMode: "plan" });
    expect((await started(project.id)).cwd).toBe(t.repo);
    // Explicit arguments win.
    const explicit = await t.json("create_thread", { watch: [], prompt: "explicit", workspace: "local", model: "claude-haiku-5-5", effort: "low", permissionMode: "auto" });
    expect(await started(explicit.id)).toMatchObject({ model: "claude-haiku-5-5", effort: "low", permissionMode: "auto" });
    // A project default above the agent's own mode is lowered to it.
    t.backend.updateProject(t.project.id, { defaults: { permissionMode: "bypassPermissions", workspace: "local" } });
    expect((await t.json("create_thread", { watch: [], prompt: "capped" })).permissionMode).toBe("auto");
    // A role's presets win over the project's; its unset ones fall back to the project's.
    t.backend.updateProject(t.project.id, { defaults: { model: "claude-sonnet-5-5", effort: "high", permissionMode: "plan", workspace: "local" } });
    const role = t.backend.createTemplate({ kind: "role", projectId: t.project.id, name: "Fixer", text: "Fix it.", workspace: null, permissionMode: "auto", model: "claude-haiku-5-5", effort: null });
    const preview = (await t.json("current_thread", { roleProject: t.project.id })).roles[0];
    expect(preview).toMatchObject({ roleId: role.id, workspace: "local", model: "claude-haiku-5-5", effort: "high", permissionMode: "auto" });
    const worker = await t.json("create_thread", { watch: [], prompt: "role", roleId: role.id });
    expect(await started(worker.id)).toMatchObject({ workspace: "local", model: "claude-haiku-5-5", effort: "high", permissionMode: "auto" });
    // The user's own new thread follows the same order.
    const user = await t.backend.createThread({ projectId: t.project.id, prompt: "mine" });
    expect(await started(user.id)).toMatchObject({ workspace: "local", model: "claude-sonnet-5-5", effort: "high", permissionMode: "plan" });
    const mine = await t.backend.createThread({ projectId: t.project.id, prompt: "mine", workspace: "local", model: "claude-opus-5-5", effort: "max", permissionMode: "auto" });
    expect(await started(mine.id)).toMatchObject({ model: "claude-opus-5-5", effort: "max", permissionMode: "auto" });
    // An explicit or role workspace wins over the project's "local". The worktree needn't finish setting up.
    sh(t.repo, "remote", "remove", "origin");
    expect(t.thread((await t.json("create_thread", { watch: [], prompt: "isolated", workspace: "worktree" })).id)!.workspace).toBe("worktree");
    const isolated = t.backend.createTemplate({ kind: "role", projectId: t.project.id, name: "Isolated", text: "Fix it.", workspace: "worktree", permissionMode: null, model: null, effort: null });
    expect(t.thread((await t.json("create_thread", { watch: [], prompt: "role worktree", roleId: isolated.id })).id)!.workspace).toBe("worktree");
    expect((await t.backend.createThread({ projectId: t.project.id, prompt: "mine", workspace: "worktree" })).workspace).toBe("worktree");
    // A project model whose provider is turned off falls back to the global model.
    t.backend.updateProject(t.project.id, { defaults: { model: "gpt-6.3-astra", workspace: "local" } });
    await t.backend.updateSettings({ providers: ["claude"] });
    const off = await t.backend.createThread({ projectId: t.project.id, prompt: "provider off" });
    expect(await started(off.id)).toMatchObject({ model: "claude-opus-5-5" });
    expect(t.thread(off.id)!.provider).toBe("claude");
    // Clearing them restores the global defaults.
    t.backend.updateProject(t.project.id, { defaults: {} });
    expect(t.backend.listProjects().find(p => p.id === t.project.id)!.defaults).toBeUndefined();
    const cleared = await t.json("create_thread", { watch: [], prompt: "cleared", workspace: "local" });
    expect(await started(cleared.id)).toMatchObject({ model: "claude-opus-5-5", effort: "medium", permissionMode: "auto" });
  });

  it("orders permission modes from plan to bypass", () => {
    const order = ["plan", "auto", "bypassPermissions"] as const;
    order.forEach((parent, p) =>
      order.forEach((child, c) => {
        if (c <= p) expect(childPermissionMode(child, parent, "auto")).toBe(child);
        else expect(() => childPermissionMode(child, parent, "auto")).toThrow(/allows more/);
      }),
    );
    expect(childPermissionMode(undefined, "auto", "bypassPermissions")).toBe("auto");
    expect(childPermissionMode(undefined, "auto", "plan")).toBe("plan");
  });

  it("sends messages to other threads, not itself, queueing behind a running turn and taking a settled one back", async () => {
    const t = await setUp();
    expect(await t.fails("send_message", { threadId: t.self, text: "hi" })).toMatch(/itself/);
    expect(await t.fails("send_message", { threadId: t.self, text: " " })).toMatch(/itself/);

    const second = await t.other();
    expect(await t.fails("send_message", { threadId: second, text: "\n" })).toMatch(/empty/);
    expect(await t.call("send_message", { threadId: second, text: "run the tests" })).toBe("Sent.");
    await waitFor(() => t.statusOf(second) === "idle" && t.results(second).length === 2, "the second turn");
    expect(t.userTexts(second).at(-1)).toBe(`run the tests\n\n(Sent by another Nimis thread, id ${t.self}.)`);

    t.backend.sendMessage(second, "slow");
    expect(await t.call("send_message", { threadId: second, text: "then this" })).toMatch(/Queued/);
    expect((await t.json("get_thread", { threadId: second })).queuedMessages).toBe(1);
    // It waits in the thread's queue like the user's own would, until the turn ends.
    expect(t.queued(second)).toEqual([`then this\n\n(Sent by another Nimis thread, id ${t.self}.)`]);

    await waitFor(() => t.statusOf(second) === "idle", "the queued turn");
    await t.backend.settleThread(second);
    await t.call("send_message", { threadId: second, text: "back to work" });
    expect(t.thread(second)!.settledAt).toBeNull();
  });

  it("interrupts other threads' turns, not its own", async () => {
    const t = await setUp();
    expect(await t.fails("interrupt_thread", { pauseQueue: false, threadId: t.self })).toMatch(/itself/);
    const second = await t.other();
    expect(await t.call("interrupt_thread", { pauseQueue: false, threadId: second })).toMatch(/Nothing to stop: the thread is idle/);
    t.backend.sendMessage(second, "slow");
    expect(await t.call("interrupt_thread", { pauseQueue: false, threadId: second })).toBe("Requested a stop for the current turn. Waiting messages may start paid work immediately.");
    await waitFor(() => t.statusOf(second) === "idle", "the stopped turn");
    expect(t.eventKinds(second)).toContain("interrupted");
  });

  it("settles and unsettles other threads at once", async () => {
    const t = await setUp();
    const second = await t.other();
    expect(await t.call("settle_thread", { threadId: second })).toBe("Settled.");
    expect(t.thread(second)!.settledAt).not.toBeNull();
    expect(await t.call("settle_thread", { threadId: second })).toBe("Already settled.");
    expect(await t.call("unsettle_thread", { threadId: second })).toBe("Unsettled.");
    expect(t.thread(second)!.settledAt).toBeNull();
    expect(await t.call("unsettle_thread", { threadId: second })).toMatch(/isn't settled/);
  });

  it("settles another thread with pending work only with userRequested, after its turn is stopped", async () => {
    const t = await setUp();
    const second = await t.other();
    await t.call("link", { target: "https://github.com/acme/app/pull/22", threadId: second });
    await t.call("link", { target: "#21", threadId: second });
    for (const link of t.thread(second)!.links) t.store.saveLink({ ...link, dismissed: false, state: "open" });
    expect(await t.fails("settle_thread", { threadId: second })).toMatch(/Pending work.*userRequested/);
    t.backend.sendUserMessage(t.self, "slow: settle the other thread");
    await waitFor(() => t.statusOf(t.self) === "running", "the user's turn");

    // A running turn, and a turn waiting on an approval, must be interrupted first.
    t.backend.sendMessage(second, "slow");
    t.backend.sendMessage(second, "after that");
    expect(await t.fails("settle_thread", { threadId: second, userRequested: true })).toMatch(/It's working.*interrupt_thread/);
    expect(t.thread(second)!.settledAt).toBeNull();
    await t.call("interrupt_thread", { pauseQueue: true, threadId: second });
    await waitFor(() => t.statusOf(second) === "idle", "the stopped turn");
    const asking = await t.backend.createThread({ projectId: t.project.id, prompt: "run a tool", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(asking.id) === "awaiting-approval", "the approval");
    expect(await t.fails("settle_thread", { threadId: asking.id, userRequested: true })).toMatch(/It's working/);
    expect(t.thread(asking.id)!.settledAt).toBeNull();
    const queued = t.queued(second).length;
    expect(queued).toBeGreaterThan(0);

    const report = await t.call("settle_thread", { threadId: second, userRequested: true });
    expect(report.split("\n")).toEqual([
      "Settled.",
      "Left as is:",
      `- ${queued} queued message${queued === 1 ? "" : "s"} kept, paused. The user can resume its queue in Nimis, which sends them and unsettles it. Automatic cleanup leaves the thread alone while it has them.`,
      "- PR acme/app#22 is still open.",
      "- Issue acme/app#21 is still open.",
    ]);
    const settled = t.thread(second)!;
    expect(settled.settledAt).not.toBeNull();
    expect(settled.links.map((l) => l.state)).toEqual(["open", "open"]);
    expect(t.queued(second)).toHaveLength(queued);
    expect(await t.call("settle_thread", { threadId: second, userRequested: true })).toBe("Already settled.");
  });

  it("takes userRequested in any turn, for another thread with no background task", async () => {
    const t = await setUp();
    const second = await t.other();
    const third = await t.other();
    // The flag alone carries the request, whoever started the turn.
    t.backend.sendMessage(t.self, "slow", second);
    await waitFor(() => t.statusOf(t.self) === "running", "the agent-sent turn");
    expect(await t.fails("settle_thread", { userRequested: true })).toMatch(/your own thread without it/);
    expect(t.thread(t.self)!.settledAt).toBeNull();
    t.backend.sendMessage(third, "background");
    await waitFor(() => t.statusOf(third) === "idle" && t.backend["hasActiveTasks"](third), "the background task");
    expect(await t.fails("settle_thread", { threadId: third, userRequested: true })).toMatch(/It's working.*stop_task/);
    expect(t.thread(third)!.settledAt).toBeNull();
    expect(await t.call("settle_thread", { threadId: second, userRequested: true })).toBe("Settled.");
  });

  it("settles its own thread at once if it isn't working", async () => {
    const t = await setUp();
    expect(await t.call("settle_thread")).toMatch(/will be settled/);
    expect(t.thread(t.self)!.settledAt).not.toBeNull();
  });

  it("doesn't settle its own thread if the turn that ends answered a message sent after the settle", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "running", "the turn");
    expect((await nimisMcp(t.backend, thread.id).call("settle_thread", {})).isError).toBeUndefined();
    // Queued, then steered into the running turn, which answers it too.
    await t.steer(thread.id, "one more thing");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn, which answers both");
    expect(t.results(thread.id)).toHaveLength(1);
    expect(t.results(thread.id)[0].answers).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(t.thread(thread.id)!.settledAt).toBeNull();
  });

  it("doesn't settle its own thread while a message waits in its queue", async () => {
    const t = await setUp();
    const second = await t.other();
    t.backend.sendMessage(t.self, "slow");
    // Another agent's message, queued behind the running turn before this thread's agent settles it.
    expect(await nimisMcp(t.backend, second).call("send_message", { threadId: t.self, text: "one more thing" })).toMatchObject({ content: [{ text: expect.stringMatching(/Queued/) }] });
    expect(await t.fails("settle_thread")).toMatch(/Pending work/);
    await waitFor(() => t.statusOf(t.self) === "idle" && t.results(t.self).length === 3 && t.queued(t.self).length === 0, "the queued turn");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.thread(t.self)!.settledAt).toBeNull();
  });

  it("settles its own thread once the turn it asked in ends", async () => {
    const t = await setUp();
    t.backend.sendMessage(t.self, "slow");
    expect(await t.call("settle_thread")).toMatch(/when its current turn ends/);
    expect(t.thread(t.self)!.settledAt).toBeNull();
    await waitFor(() => t.thread(t.self)!.settledAt !== null, "the thread to settle");
    expect(t.statusOf(t.self)).toBe("idle");
    expect(t.results(t.self)).toHaveLength(2);
  });

  it("doesn't settle its own thread if the turn fails or is stopped, or a message or an unsettle comes first", async () => {
    const t = await setUp();
    const settleDuring = async (text: string, meanwhile: () => unknown | Promise<unknown>) => {
      const turns = t.results(t.self).length;
      t.backend.sendMessage(t.self, text);
      await t.call("settle_thread");
      await meanwhile();
      await waitFor(() => !["running", "awaiting-approval"].includes(t.statusOf(t.self)!) && t.results(t.self).length > turns, "the turn");
      // Long enough for a settle on the turn's end to have happened.
      await new Promise((r) => setTimeout(r, 50));
      expect(t.thread(t.self)!.settledAt).toBeNull();
    };
    await settleDuring("slow fail", () => {});
    await settleDuring("slow", () => t.backend.interruptThread(t.self));
    await settleDuring("slow", () => t.backend.sendMessage(t.self, "one more thing"));
    await waitFor(() => t.statusOf(t.self) === "idle", "the follow-up");
    await settleDuring("slow", () => t.backend.unsettleThread(t.self));
    // A message already waiting when the agent settles: the agent hasn't seen it yet.
    {
      const turns = t.results(t.self).length;
      t.backend.sendMessage(t.self, "slow");
      t.backend.sendMessage(t.self, "and this");
      expect(await t.fails("settle_thread")).toMatch(/Pending work/);
      await waitFor(() => t.results(t.self).length === turns + 2 && t.statusOf(t.self) === "idle", "both turns");
      await new Promise((r) => setTimeout(r, 50));
      expect(t.thread(t.self)!.settledAt).toBeNull();
    }
    // Asked again in a later turn, it does.
    t.backend.sendMessage(t.self, "slow");
    await t.call("settle_thread");
    await waitFor(() => t.thread(t.self)!.settledAt !== null, "the thread to settle");
  });

  it("lets threads pass each other any number of messages, with no cap", async () => {
    const t = await setUp();
    const second = await t.other();
    const tools = { [t.self]: t.tools, [second]: nimisMcp(t.backend, second) };
    let from = t.self;
    for (let hop = 1; hop <= 15; hop++) {
      const to = from === t.self ? second : t.self;
      const result = await tools[from].call("send_message", { threadId: to, text: `hop ${hop}` });
      expect(result.isError, result.content[0].text).toBeUndefined();
      from = to;
    }
  });

  it("won't start a thread for a thread that has stopped", async () => {
    const t = await setUp();
    await t.backend.settleThread(t.self);
    expect(await t.fails("create_thread", { watch: [], prompt: "orphan", workspace: "local" })).toMatch(/has stopped/);
    expect(t.backend.listThreads()).toHaveLength(1);
  });

  it("lets agents start any number of threads, in a chain or fanning out", async () => {
    const t = await setUp();
    // Each new thread starts the next.
    let caller = t.tools;
    for (let hop = 1; hop <= 11; hop++) {
      const result = await caller.call("create_thread", { watch: [], prompt: `step ${hop}`, workspace: "local" });
      expect(result.isError, result.content[0].text).toBeUndefined();
      caller = nimisMcp(t.backend, JSON.parse(result.content[0].text).id);
    }
    // One thread starting many.
    for (let i = 1; i <= 11; i++) expect((await t.tools.call("create_thread", { watch: [], prompt: `more ${i}`, workspace: "local" })).isError).toBeUndefined();
    expect(t.backend.listThreads()).toHaveLength(23);
  }, 60_000);

  it("renames threads, and hands naming back with an empty title", async () => {
    const t = await setUp();
    expect(await t.call("rename_thread", { title: "MCP work" })).toBe("Renamed.");
    expect(t.thread(t.self)).toMatchObject({ title: "MCP work", titleSource: "user" });
    expect(await t.call("rename_thread", { threadId: t.self, title: " " })).toMatch(/name it again/);
    expect(t.thread(t.self)!.titleSource).toBe("auto");
  });
});

describe("linking", () => {
  it("links, re-roles and unlinks as the agent, by ref", async () => {
    const t = await setUp();
    const second = await t.other();
    expect(await t.json("link", { target: "#21", role: "reviewing" })).toEqual({
      ref: "acme/app#21",
      kind: "issue",
      role: "reviewing",
      url: "https://github.com/acme/app/issues/21",
    });
    await t.call("link", { target: "https://github.com/acme/app/pull/22", threadId: second });
    expect(t.thread(second)!.links.map((l) => `${l.ref} ${l.kind} ${l.role} ${l.source}`)).toEqual(["acme/app#22 github-pr implementing agent"]);

    expect(await t.call("set_link_role", { link: "#21", role: "implementing" })).toBe("acme/app#21 is now implementing.");
    expect(t.thread(t.self)!.links.map((l) => `${l.role} ${l.source}`)).toEqual(["implementing agent"]);

    // Named as link takes it: "#21" is in the project's repository, and URLs work.
    await t.call("link", { target: "other/lib#21" });
    expect(await t.call("set_link_role", { link: "https://github.com/other/lib/pull/21", role: "reviewing" })).toBe("other/lib#21 is now reviewing.");
    expect(await t.fails("unlink", { link: "#5" })).toMatch(/no link #5/);
    expect(await t.call("unlink", { link: "#21" })).toBe("Removed acme/app#21.");
    expect(t.thread(t.self)!.links.map((l) => l.ref)).toEqual(["other/lib#21"]);
    // Removed by the agent, so detection leaves it out.
    t.backend.sendMessage(t.self, "look at issue #21");
    await waitFor(() => t.statusOf(t.self) === "idle" && t.results(t.self).length === 2, "the turn");
    expect(t.thread(t.self)!.links.map((l) => l.ref)).toEqual(["other/lib#21"]);

    expect(await t.fails("link", { target: "not a link" })).toMatch(/isn't a GitHub issue or PR/);
  });

  it("finds a link by its number alone in a project without a GitHub repository, if just one has it", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const tools = nimisMcp(t.backend, thread.id);
    await tools.call("link", { target: "a/b#3" });
    await tools.call("link", { target: "c/d#4" });
    expect((await tools.call("unlink", { link: "#4" })).content[0].text).toBe("Removed c/d#4.");
    // A Jira key ending in the number isn't a GitHub number.
    await tools.call("link", { target: "ABC-3" });
    expect((await tools.call("set_link_role", { link: "#3", role: "reviewing" })).content[0].text).toBe("a/b#3 is now reviewing.");
    await tools.call("link", { target: "c/d#3" });
    expect(await tools.call("unlink", { link: "#3" })).toMatchObject({ isError: true, content: [{ text: "Several links are #3: a/b#3, ABC-3, c/d#3. Use the full ref." }] });
    // Ignoring case.
    expect((await tools.call("unlink", { link: "C/D#3" })).content[0].text).toBe("Removed c/d#3.");
    expect((await tools.call("unlink", { link: "abc-3" })).content[0].text).toBe("Removed ABC-3.");
    expect((await tools.call("unlink", { link: "A/B#3" })).content[0].text).toBe("Removed a/b#3.");
  });
});

describe("the fake agent's mcp trigger", () => {
  it("calls the link and list_threads tools through the same handlers, each with an approval in simulated Auto", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "mcp", workspace: "local", permissionMode: "auto" });
    for (const tool of ["mcp__nimis__link", "mcp__nimis__list_threads"]) {
      await waitFor(() => t.backend.pendingApprovals().length === 1, `the ${tool} approval`);
      const [approval] = t.backend.pendingApprovals();
      expect(approval.toolName).toBe(tool);
      t.backend.resolveApproval(approval.id, true);
    }
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    expect(t.thread(thread.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["octo/demo#21 reviewing agent"]);
    const results = t.backend.getEvents(thread.id).flatMap(({ event }) => (event.kind === "tool-results" ? event.results : []));
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    const listed = JSON.parse(results[1].text);
    expect(listed).toEqual([expect.objectContaining({ id: thread.id, you: true, links: ["octo/demo#21: issue, reviewing"] })]);
  });

  it("runs nothing for a denied call", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "mcp", workspace: "local", permissionMode: "auto" });
    for (const allow of [false, true]) {
      await waitFor(() => t.backend.pendingApprovals().length === 1, "an approval");
      t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, allow);
    }
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    expect(t.thread(thread.id)!.links).toEqual([]);
    const results = t.backend.getEvents(thread.id).flatMap(({ event }) => (event.kind === "tool-results" ? event.results : []));
    expect(results.map((r) => r.isError)).toEqual([true, false]);
    expect(JSON.parse(results[1].text)).toEqual([expect.not.objectContaining({ links: expect.anything() })]);
  });
});

describe("the fake agent's spawn trigger", () => {
  it("starts two threads that know who started them, and that the coordinator's chat and theirs can link back", async () => {
    const t = await makeProject();
    const coordinator = await t.backend.createThread({ projectId: t.project.id, prompt: "spawn", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(coordinator.id) === "idle", "the coordinator's turn");
    const children = t.backend.listThreads().filter((th) => th.id !== coordinator.id);
    expect(children.map((c) => [c.title, c.parentId])).toEqual(
      expect.arrayContaining([
        ["Parser work", coordinator.id],
        ["Build check", coordinator.id],
      ]),
    );

    // Each of the coordinator's nimis tool calls names the thread it started or messaged, as the timeline shows it.
    const named = buildItems(t.backend.getEvents(coordinator.id))
      .flatMap((item) => (item.kind === "tools" ? item.tools : []))
      // It may also answer the build check's approval, once nimis tells it about it.
      .filter((tool) => tool.name !== "mcp__nimis__answer_approval")
      .map((tool) => [tool.name, toolThreadId(tool.name, tool.input, tool.result?.text, tool.result?.isError)]);
    const buildCheck = children.find((c) => c.title === "Build check")!.id;
    const parser = children.find((c) => c.title === "Parser work")!.id;
    expect(named).toEqual([
      ["mcp__nimis__create_thread", parser],
      ["mcp__nimis__create_thread", buildCheck],
      ["mcp__nimis__send_message", buildCheck],
    ]);

    // And the started thread's first message names the coordinator as its sender.
    const first = t.backend.getEvents(buildCheck).find((e) => e.event.kind === "user")!.event as { text: string };
    expect(parseSenderNote(first.text)).toEqual({ text: "Run a tool to check the build", senderId: coordinator.id });
  });
});

describe("user-requested overrides", () => {
  /** Starts a turn in `id` from another thread's message: the flag, not the turn, carries the request. */
  const agentTurn = async (t: Awaited<ReturnType<typeof setUp>>, id: string, from: string) => {
    t.backend.sendMessage(id, "slow", from);
    await waitFor(() => t.statusOf(id) === "running", "the agent-sent turn");
  };
  /** Stops `id`'s turn, if it's still going, and starts another, so the calls after it run mid-turn however long the test took. */
  const freshTurn = async (t: Awaited<ReturnType<typeof setUp>>, id: string, from: string) => {
    if (t.statusOf(id) === "running") await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the caller's turn to stop");
    await agentTurn(t, id, from);
  };

  it("edits, moves, removes and resumes any queued message with userRequested, in any turn", async () => {
    const t = await setUp();
    const second = await t.other();
    // Finish setup before the slow turn starts so the queue cannot drain during setup.
    const third = await t.other();
    t.backend.sendUserMessage(second, "slow");
    await waitFor(() => t.statusOf(second) === "running", "the other thread's turn");
    t.backend.sendUserMessage(second, "first");
    t.backend.sendUserMessage(second, "second");
    t.backend.sendUserMessage(second, "third");
    const queued = t.backend.sendAgentMessage(second, "from the third thread", third)!;
    await t.backend.interruptThread(second, { pauseQueue: true });
    await waitFor(() => t.statusOf(second) === "idle", "the user's stop");
    const revision = async () => ({ threadId: second, revision: (await t.json("get_queue", { threadId: second })).revision });
    const ids = () => t.backend.getQueue(second).items.map((i) => i.id);
    // Without the flag the user's queue stays theirs.
    expect(await t.fails("resume_queue", await revision())).toMatch(/did not create this pause.*userRequested/);
    expect(await t.fails("edit_queued", { ...await revision(), messageId: ids()[0], text: "changed" })).toMatch(/did not create this pause/);
    expect(t.queued(second).slice(0, 3)).toEqual(["first", "second", "third"]);

    await agentTurn(t, t.self, second);
    await t.call("edit_queued", { ...await revision(), messageId: ids()[0], text: "changed", userRequested: true });
    await t.call("move_queued", { ...await revision(), messageId: ids()[0], neighborId: ids()[1], userRequested: true });
    await t.call("remove_queued", { ...await revision(), messageId: ids()[2], userRequested: true });
    // An edited message isn't relabelled as the agent's.
    expect(t.queued(second).slice(0, 2)).toEqual(["second", "changed"]);
    expect(t.statusOf(second)).toBe("idle");

    // Another thread's message edited with the flag becomes the editor's.
    await t.call("edit_queued", { ...await revision(), messageId: queued.messageId, text: "rewritten", userRequested: true });
    expect(t.queued(second).at(-1)).toBe(`rewritten\n\n(Sent by another Nimis thread, id ${t.self}.)`);

    // Resuming takes back a settled thread, as the user resuming it in Nimis does.
    await t.backend.settleThread(second);
    await t.call("resume_queue", { ...await revision(), userRequested: true });
    expect(t.thread(second)!.settledAt).toBeNull();
    await waitFor(() => t.userTexts(second).includes("changed"), "the resumed messages");
    await waitFor(() => t.userTexts(second).some((text) => text.includes("rewritten") && text.includes(t.self) && !text.includes(third)), "the rewritten message, from the editor");
  });

  it("controls a thread with higher permissions only with userRequested, and says why control is refused", async () => {
    const t = await setUp();
    const low = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.statusOf(low.id) === "idle", "the lower thread's first turn");
    const tools = nimisMcp(t.backend, low.id);
    const text = async (name: NimisToolName, input: Record<string, unknown>) => (await tools.call(name, input)).content[0].text;
    const target = await t.other();

    await agentTurn(t, low.id, t.self);
    expect(await text("snooze_thread", { threadId: target, minutes: 5 })).toMatch(/higher permissions than your thread/);
    expect(JSON.parse(await text("snooze_thread", { threadId: target, minutes: 5, userRequested: true }))).toMatchObject({ changed: true });
    expect(await text("unsnooze_thread", { threadId: target })).toMatch(/higher permissions than your thread/);
    expect(JSON.parse(await text("unsnooze_thread", { threadId: target, userRequested: true }))).toMatchObject({ changed: true, snoozedUntil: null });

    // Steering: refused by default, sent with the flag.
    t.backend.sendUserMessage(target, "slow");
    await waitFor(() => t.statusOf(target) === "running", "the target's turn");
    expect(await text("send_message", { threadId: target, text: "go", delivery: "steer" })).toMatch(/higher permissions than your thread/);
    expect(await text("send_message", { threadId: target, text: "go", delivery: "steer", userRequested: true })).toMatch(/(Steering requested|Queued).*this went to a worker with higher permissions than your thread/);
    await t.backend.interruptThread(target);
    await waitFor(() => t.statusOf(target) === "idle", "the target's stop");

    // Another thread's background task: refused by default, stopped with the flag.
    // The caller's "slow" turn lasts about 8 seconds, which a slow machine can use up by now: start a fresh one.
    await freshTurn(t, low.id, t.self);
    t.backend.sendMessage(target, "background");
    await waitFor(() => t.statusOf(target) === "idle" && t.backend["hasActiveTasks"](target), "the background task");
    const [task] = t.backend.inspectTasks(target, 10, 0);
    const stop = { threadId: target, taskId: task.taskId, toolUseId: task.toolUseId, confirm: true };
    expect(await text("stop_task", stop)).toMatch(/only your own thread's.*userRequested/);
    expect(await text("stop_task", { ...stop, userRequested: true })).toBe("Stop requested.");
    await waitFor(() => !t.backend["hasActiveTasks"](target), "the stopped task");

    await t.backend.settleThread(target);
    await freshTurn(t, low.id, t.self);
    expect(await text("snooze_thread", { threadId: target, minutes: 5, userRequested: true })).toMatch(/unavailable for agent control: it.s settled/);
  });

  it("adds needs-input to answer an approval the user asked about, keeping an existing watch's events", async () => {
    const t = await setUp();
    const asking = await t.backend.createThread({ projectId: t.project.id, prompt: "run a tool", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    const [approval] = t.backend.pendingApprovals();
    const answer = { threadId: asking.id, approvalId: approval.id, allow: false, message: "not now" };
    expect(await t.fails("answer_approval", answer)).toMatch(/pass userRequested/);
    await t.call("watch_thread", { threadId: asking.id, events: ["finished"] });
    expect(await t.fails("answer_approval", answer)).toMatch(/pass userRequested/);
    expect(await t.call("answer_approval", { ...answer, userRequested: true })).toMatch(/Denied/);
    expect(t.backend.watchesOf(t.self).watching).toEqual([expect.objectContaining({ threadId: asking.id, events: ["finished", "needs-input"] })]);
    expect(t.backend.pendingApprovals()).toHaveLength(0);
  });

  it("answers a question the user asked about through a new needs-input watch, leaving none after a refusal", async () => {
    const t = await setUp();
    const asking = await t.backend.createThread({ projectId: t.project.id, prompt: "question", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the question");
    const [question] = t.backend.pendingApprovals();
    // A refused answer sets up no watch.
    expect(await t.fails("answer_question", { threadId: asking.id, approvalId: question.id, answers: { nonsense: "x" }, userRequested: true })).not.toMatch(/watch/);
    expect(t.backend.watchesOf(t.self).watching).toEqual([]);
    const answers = Object.fromEntries((question.input.questions as { question: string; options: { label: string }[] }[])
      .map((q) => [q.question, q.options[0].label]));
    expect(await t.call("answer_question", { threadId: asking.id, approvalId: question.id, answers, userRequested: true })).toBe("Answered.");
    expect(t.backend.watchesOf(t.self).watching).toEqual([expect.objectContaining({ threadId: asking.id, events: ["needs-input"] })]);
  });

  it("says when plan mode or another thread's task is the reason an action is refused", async () => {
    const t = await setUp();
    const plan = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(plan.id) === "idle", "the plan thread's first turn");
    expect((await nimisMcp(t.backend, plan.id).call("notify_user", { message: "hi" })).content[0].text).toMatch(/plan mode/);
    const second = await t.other();
    expect(await t.fails("stop_task", { threadId: second, taskId: "a", toolUseId: "b", confirm: true })).toMatch(/interrupt_thread/);
    expect(await t.fails("complete_worker", { threadId: second, completionToken: "x", fullyResolved: true })).toMatch(/settle_thread/);
  });
});
