import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeBackend, makeClone, tempDir, waitFor } from "../test/helpers";
import { autoSettles } from "@shared/types";
import { ASSISTANT_BRIEFING } from "./assistant";
import { nimisMcp } from "./mcp";

async function setUp() {
  const dir = tempDir();
  const { clone } = makeClone(dir);
  /** What reached ntfy: each request's address and JSON body. */
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status: 200 });
  };
  const t = await makeBackend(dir, { backend: { fetch } });
  const project = await t.backend.addProject(clone);
  const call = async (from: string, name: Parameters<ReturnType<typeof nimisMcp>["call"]>[0], input: Record<string, unknown> = {}) => {
    const result = await nimisMcp(t.backend, from).call(name, input);
    return { text: result.content[0].text, error: result.isError === true };
  };
  const idle = (id: string) => t.statusOf(id) === "idle" && !t.backend.getQueue(id).items.length;
  return { ...t, dir, project, call, idle, sent };
}

describe("the assistant", () => {
  it("is set up with a home folder of its own, a project for it, and a thread that waits for the user", async () => {
    const t = await setUp();
    const folder = t.backend.assistantFolder();
    expect(folder).toBe(join(t.dir, "assistant"));
    const assistant = await t.backend.createAssistant({ model: "sonnet", permissionMode: "acceptEdits" });

    // Its home: a git repository of its own, with its briefing for either agent.
    expect(existsSync(join(folder, ".git"))).toBe(true);
    expect(readFileSync(join(folder, "CLAUDE.md"), "utf8")).toBe(ASSISTANT_BRIEFING);
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe(ASSISTANT_BRIEFING);

    const project = t.backend.listProjects().find((p) => p.id === assistant.projectId)!;
    expect(project).toMatchObject({ name: "Assistant", path: folder, assistant: true });
    expect(assistant).toMatchObject({ assistant: true, title: "Assistant", workspace: "local", cwd: folder, status: "idle", permissionMode: "acceptEdits", provider: "claude" });
    // Nothing runs until the user writes to it.
    expect(t.backend.getEvents(assistant.id)).toEqual([]);
    expect(t.runnersCreated()).toBe(0);

    // There's one.
    await expect(t.backend.createAssistant({})).rejects.toThrow(/already set up/);

    // Talking to it runs a turn in its home, and naming leaves its title alone.
    t.backend.sendMessage(assistant.id, "hello");
    await waitFor(() => t.results(assistant.id).length > 0 && t.idle(assistant.id), "its first turn");
    expect(t.runnerThreads.at(-1)?.cwd).toBe(folder);
    await new Promise((r) => setTimeout(r, 100));
    expect(t.thread(assistant.id)?.title).toBe("Assistant");
    t.backend.shutdown();
  });

  it("never settles, by the user, an agent or its PRs, and holds no other threads", async () => {
    const t = await setUp();
    const assistant = await t.backend.createAssistant({});
    await expect(t.backend.settleThread(assistant.id)).rejects.toThrow(/doesn't settle/);
    expect(autoSettles(t.thread(assistant.id)!, { autoSettleMerged: true })).toBe(false);

    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.results(other.id).length > 0 && t.idle(other.id), "the other thread's turn");
    expect(await t.call(other.id, "settle_thread", { threadId: assistant.id })).toMatchObject({ error: true, text: expect.stringMatching(/doesn't settle/) });
    // Nor by itself, idle or in the middle of a turn (where a thread settling itself waits for the turn to end).
    expect(await t.call(assistant.id, "settle_thread", { threadId: assistant.id })).toMatchObject({ error: true, text: expect.stringMatching(/doesn't settle/) });
    t.backend.sendMessage(assistant.id, "slow");
    await waitFor(() => t.statusOf(assistant.id) === "running", "its turn to start");
    expect(await t.call(assistant.id, "settle_thread", { threadId: assistant.id })).toMatchObject({ error: true, text: expect.stringMatching(/doesn't settle/) });
    await waitFor(() => t.idle(assistant.id), "its turn to end");
    expect(t.thread(assistant.id)?.settledAt).toBeNull();

    // Its project is no place for threads, and agents aren't shown it.
    await expect(t.backend.createThread({ projectId: assistant.projectId, prompt: "hi", workspace: "local" })).rejects.toThrow(/only the assistant/);
    const projects = JSON.parse((await t.call(other.id, "list_projects")).text) as { id: string }[];
    expect(projects.map((p) => p.id)).toEqual([t.project.id]);
    expect(JSON.parse((await t.call(other.id, "get_thread", { threadId: assistant.id })).text)).toMatchObject({ assistant: true });
    expect(await t.call(other.id, "create_thread", { project: "Assistant", prompt: "hi", workspace: "local", watch: [] })).toMatchObject({ error: true, text: expect.stringMatching(/No project is/) });
    await expect(t.backend.addProject(t.thread(assistant.id)!.cwd)).rejects.toThrow(/the assistant's home/);

    // Its name is its own: a blank one gives it back, and nimis doesn't name it.
    await t.backend.renameThread(assistant.id, "Jarvis");
    await t.backend.renameThread(assistant.id, "  ");
    expect(t.thread(assistant.id)).toMatchObject({ title: "Assistant", titleSource: "user" });
    await expect(t.backend.regenerateTitle(assistant.id)).rejects.toThrow(/keeps the name/);
    t.backend.shutdown();
  });

  it("can be set up again once deleted, in the same home, keeping a briefing the user changed", async () => {
    const t = await setUp();
    const first = await t.backend.createAssistant({});
    const folder = t.backend.listProjects().find((p) => p.assistant)!.path;
    writeFileSync(join(folder, "CLAUDE.md"), "Be brief.\n");
    await t.backend.deleteThread(first.id, false);
    // Its home stays where it was made.
    await expect(t.backend.createAssistant({ folder: join(t.dir, "elsewhere") })).rejects.toThrow(/home is/);
    const second = await t.backend.createAssistant({});
    expect(second.projectId).toBe(first.projectId);
    expect(second.cwd).toBe(folder);
    expect(readFileSync(join(folder, "CLAUDE.md"), "utf8")).toBe("Be brief.\n");
    t.backend.shutdown();
  });

  it("won't make its home in one of the user's projects, or run with a provider that's off", async () => {
    const t = await setUp();
    await expect(t.backend.createAssistant({ folder: t.project.path })).rejects.toThrow(/is one of your projects/);
    // A folder holding a project would put its briefing in every session there.
    await expect(t.backend.createAssistant({ folder: t.dir })).rejects.toThrow(/holds one of your projects/);
    const full = join(t.dir, "full");
    mkdirSync(full);
    writeFileSync(join(full, "notes.txt"), "mine");
    await expect(t.backend.createAssistant({ folder: full })).rejects.toThrow(/already has files/);
    expect(existsSync(join(full, ".git"))).toBe(false);
    await expect(t.backend.createAssistant({ provider: "codex" })).rejects.toThrow(/turned off/);
    expect(t.backend.listProjects().filter((p) => p.assistant)).toEqual([]);
    t.backend.shutdown();
  });

  it("notifies the user on their phone through ntfy, when it chooses to; no other thread can", async () => {
    const t = await setUp();
    const assistant = await t.backend.createAssistant({});
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.results(other.id).length > 0 && t.idle(other.id), "the other thread's turn");
    const tools = (id: string) => nimisMcp(t.backend, id).server().tools.map((tool) => tool.name);
    expect(tools(assistant.id)).toContain("notify_user");
    expect(tools(other.id)).not.toContain("notify_user");

    // Not set up yet: the assistant is told to say it in its reply instead.
    expect(await t.call(assistant.id, "notify_user", { message: "Done." })).toMatchObject({ error: true, text: expect.stringMatching(/hasn't set up phone notifications/) });
    await expect(t.backend.updateSettings({ ntfyTopic: "not a topic" })).rejects.toThrow(/isn't an ntfy topic/);
    await expect(t.backend.updateSettings({ ntfyToken: "tk one" })).rejects.toThrow(/access token has spaces/);
    await t.backend.updateSettings({ ntfyTopic: "jarvis-7f3k", ntfyToken: "tk_1" });
    expect(t.backend.getSettings().ntfyTopic).toBe("https://ntfy.sh/jarvis-7f3k");

    expect(await t.call(assistant.id, "notify_user", { title: "Parser", message: "The fix is merged.", priority: "high" })).toEqual({ error: false, text: "Sent." });
    expect(t.sent).toEqual([{ url: "https://ntfy.sh/", body: { topic: "jarvis-7f3k", title: "Parser", message: "The fix is merged.", priority: 4 } }]);
    expect(await t.call(other.id, "notify_user", { message: "Hi" })).toMatchObject({ error: true, text: expect.stringMatching(/Only the assistant/) });
    expect(t.sent).toHaveLength(1);

    // Settings' test goes to the topic typed, saved or not.
    await t.backend.testNotification("https://ntfy.example.com/other", "");
    expect(t.sent[1]).toMatchObject({ url: "https://ntfy.example.com/", body: { topic: "other" } });
    await expect(t.backend.testNotification("", "")).rejects.toThrow(/Enter an ntfy topic/);
    t.backend.shutdown();
  });
});
