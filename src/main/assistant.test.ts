import { existsSync, linkSync, symlinkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeBackend, makeClone, tempDir, waitFor } from "../test/helpers";
import { PROVIDERS } from "@shared/providers";
import { autoSettles } from "@shared/types";
import { speakableText } from "@shared/speakable";
import { replyHeadline } from "@shared/headline";
import { replyText } from "@shared/types";
import { ASSISTANT_BRIEFING, ASSISTANT_INSTRUCTIONS, FIRST_BRIEFING, refreshBriefing } from "./assistant";
import { nimisMcp } from "./mcp";

async function setUp(watchBatchMs?: number, now?: () => number) {
  const dir = tempDir();
  const { clone } = makeClone(dir);
  /** What reached ntfy: each request's address and JSON body. */
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status: 200 });
  };
  const t = await makeBackend(dir, { backend: { fetch, watchBatchMs, now } });
  const project = await t.backend.addProject(clone);
  const call = async (from: string, name: Parameters<ReturnType<typeof nimisMcp>["call"]>[0], input: Record<string, unknown> = {}) => {
    const result = await nimisMcp(t.backend, from).call(name, input);
    return { text: result.content[0].text, error: result.isError === true };
  };
  const idle = (id: string) => t.statusOf(id) === "idle" && !t.backend.getQueue(id).items.length;
  return { ...t, dir, project, call, idle, sent };
}

describe("assistant shipping instructions", () => {
  const instructions = ASSISTANT_INSTRUCTIONS.replace(/\s+/g, " ");
  const shipping = instructions.split("## Shipping a task")[1]!.split("## Verification across turns")[0]!;

  it("falls back to self-review without a skill and escalates by risk", () => {
    expect(shipping).toContain("Have it run the repository's review-loop skill as below. Without one, have that same worker take a fresh critical look at the full diff");
    expect(shipping).toContain("Fix findings, retest and review the full updated diff again until clear");
    expect(shipping).toContain("Don't ask for a separate self-review when the skill already includes the author's own pass");
    expect(shipping).toContain("Never count self-review as independent");
    expect(shipping).not.toContain("Reassess the full change on every head");
    expect(shipping).toContain("Without a skill, self-review alone can suffice only for small, clearly low-risk changes");
    expect(shipping).toContain("Require independent review for substantial changes, elevated risk or uncertain risk");
    expect(shipping).toContain("Security, authentication, migrations and financial logic always require it, even for tiny edits");
  });

  it("assigns the native loop to the implementer on both providers, even for small changes", () => {
    expect(shipping).toContain("Give the implementer the native review instructions below up front and on handoff");
    expect(shipping).toContain("find and execute the target repository's applicable native review-loop skill on every task, including small diffs");
    expect(shipping).toContain("Claude Code Agent or Codex subagents) to launch the prescribed independent reviewers with fresh context");
    expect(shipping).toContain("small-diff reviewer count and stopping rules");
    expect(shipping).toContain("verify findings, fix confirmed issues in scope and retest");
    expect(shipping).toContain("Complete the native rounds before handing back each tested revision");
  });

  it("lets the repository's skill decide when review is done", () => {
    expect(shipping).toContain("The skill's rounds, focuses and stopping rules decide when review is done");
    expect(shipping).toContain("Don't ask for extra rounds after it stops cleanly");
    expect(shipping).toContain("Fixes after its final round, including CI and feedback fixes, don't reopen review when the skill allows them");
    expect(shipping).toContain("A clean rebase or base update on the same base branch needs no new round unless it had real conflicts or semantic overlap, or the skill says otherwise. Retargeting always needs a new round");
    expect(shipping).toContain("This per-head recheck is only for this fallback");
    expect(shipping).toContain("A fix or conflict resolution touching security, authentication, migrations or financial logic always needs independent review of the new head");
    expect(shipping).not.toContain("obtain independent re-review of the full updated diff after fixes");
  });

  it("bounds delegation and prevents recursive reviews", () => {
    expect(shipping).not.toContain("never to delegate further");
    expect(shipping).toContain("Workers may delegate within the user's scope and their own permissions");
    expect(shipping).toContain("Pass limits and revocations to every delegate immediately");
    expect(shipping).toContain("Workers must never pass on merge authority");
    expect(shipping).toContain("Reviewers must not delegate or start another loop");
    expect(shipping).toContain("Never install skills, widen permissions or let a skill authorize extra actions");
  });

  it("asks for light review evidence and avoids duplicate or stale reviews", () => {
    expect(shipping).toContain("the skill used, the final round's base and head SHAs, its stop reason,");
    expect(shipping).toContain("A skill name or self-review alone proves no independent coverage");
    expect(shipping).toContain("whether its rounds used independent fresh-context reviewers and which focuses they covered");
    expect(shipping).not.toContain("reviewer identities");
    expect(shipping).toContain("Share existing results and active assignments up front");
    expect(shipping).toContain("Tell the implementer which rechecks are assigned before sending fixes");
    expect(shipping).toContain("Before each native launch, including after fixes, have the implementer check results and assignments by focus");
    expect(shipping).toContain("Skip equivalent completed or assigned reviews, including fallback rechecks, where the skill permits");
    expect(shipping).toContain("reuse qualifying coverage for the same target and scope");
    expect(shipping).toContain("It carries over to a new head or base when these rules need no new round, such as fixes the skill allows after its final round or a clean rebase");
    expect(shipping).toContain("Discard stale reviews on retarget, or on a SHA change that needs a new round");
  });

  it("fills required coverage gaps even without a working skill", () => {
    expect(shipping).toContain("required by risk or the applicable workflow");
    expect(shipping).toContain("skill is absent, unsupported, self-review only, failed or incomplete, cover remaining gaps through Nimis");
    expect(shipping).toContain("Start a separate reviewer thread in a clean worktree");
    expect(shipping).toContain("check out that exact head and examine the full diff against the base and the user's scope");
    expect(shipping).toContain("explicit clearance with both commit SHAs");
    expect(shipping).toContain("Discard stale results. If the base advances on the same branch, rerun all tests and checks, and review again only after real conflicts or semantic overlap");
    expect(instructions).toContain("Rerun all tests and checks for a changed base");
    expect(shipping).toContain("No edits, posting, approvals, merging or delegation");
    expect(shipping).toContain("Send findings to the original implementer to fix in scope, retest and self-review");
    expect(shipping).toContain("same independent reviewer recheck the full updated diff on each new head from fixes until clear");
    expect(shipping).toContain("Missing tools, failed or incomplete reviews and unverifiable revisions never count as clearance");
    expect(shipping).toContain("hold the merge and report the blocker");
  });

  it("frees the implementer to fix findings while approval is pending", () => {
    expect(shipping).toMatch(/tested head SHA.*end its turn immediately after each pass/);
    expect(shipping).toContain("Never have it wait for CI, feedback or approvals");
    expect(shipping).toContain("Start required independent review without waiting for checks or approvals");
    expect(shipping).toContain("interrupt that wait first and check for queued fixes before sending more");
    expect(shipping).not.toMatch(/have the (?:original )?worker wait for/i);
  });

  it("tracks linked PR changes without treating watch events or silence as clearance", () => {
    expect(shipping).toContain("preserve existing watches and add pr, pr-ci and pr-review where supported");
    expect(shipping).toContain("Verify the intended PR is linked to the implementer");
    expect(shipping).toContain("Check live PR state with gh at handoff and on each update");
    expect(shipping).toContain("Silence or a green rollup never proves required checks or approvals");
    expect(shipping).toContain("use a separate watched read-only thread for bounded, spaced live status checks");
    expect(shipping).toContain("Recheck live on return and continue as needed while pending");
    expect(shipping).toContain("If reliable tracking or verification is unavailable, hold the merge");
  });

  it("keeps shipping opt-in and binds both authorization and the final worker check to the reviewed target", () => {
    expect(instructions).toContain("Requests to implement, open a PR or review alone don't authorize merging");
    expect(instructions).toContain('On "stop shipping", withdraw permission for all affected unmerged work');
    expect(shipping).toContain("Neither kind of review replaces required human review");
    expect(shipping).toContain("Verify all required reviews are clear, checks passing and approvals current");
    expect(shipping).toContain("Verify the live PR matches the intended repository, PR number, base branch, tested base SHA and tested head SHA");
    expect(shipping).not.toContain("reviewed base SHA");
    expect(shipping).toContain("idle with no queued messages");
    expect(shipping).toContain("Spell out all five values");
    expect(shipping).toContain("Never bypass protections");
    expect(instructions).toContain("No merge without your separate go-ahead for the exact repository, PR, base branch, base SHA and head SHA");
    expect(shipping).toContain("merge only that repository, PR number, base branch, base SHA and head SHA");
    expect(shipping).toContain("worker to recheck all five against the live PR and verify checks, approvals and protections immediately before merging");
    expect(shipping).toContain("Require a head match at merge time with protections intact");
  });

  it("invalidates permission on a retarget, base advance or head change", () => {
    expect(shipping).toContain("stop and report any mismatch or unverifiable state");
    expect(shipping).toContain("Retargeting or a change to either SHA voids authorization even if the head is unchanged");
    expect(shipping).toContain("For any such change, rerun all tests and checks and verify approvals again");
    expect(shipping).toContain("In every case require fresh authorization");
    expect(instructions).toContain("same repository, PR, base branch, base SHA, head SHA, scope and unchanged inputs");
  });
});

describe("the assistant", () => {
  it("requires clarification for stale or ambiguous references and fresh checks after selection", () => {
    const instructions = ASSISTANT_INSTRUCTIONS.replace(/\s+/g, " ");
    expect(instructions).toContain("Prior mentions, summaries and excerpts never grant permission");
    expect(instructions).toContain("If both acme/app#42 and acme/lib#42 fit, ask which repository");
    expect(instructions).toMatch(/ambiguous, stale .*or unverifiable, ask the user to choose or clarify before acting/);
    expect(instructions).toContain("name the project in your next update. Identify the selected thread when relevant and link the matching PR");
    expect(instructions).toMatch(/even after the user chooses, recheck .*get_thread, verify relevant live PR state with gh and check the user's current permission/);
  });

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

  it("keeps incidental mentions and tool lookups off the assistant while delegated workers still link and report back", async () => {
    const t = await setUp(10);
    const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    // FakeRunner's link and triage turns run gh pr view and gh issue view, among other calls.
    t.backend.sendMessage(id, "link https://github.com/octo/demo/issues/41");
    await waitFor(() => t.results(id).length === 1 && t.idle(id), "PR lookup");
    t.backend.sendMessage(id, "triage");
    await waitFor(() => t.results(id).length === 2 && t.idle(id), "issue lookup");
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");

    const worker = await t.backend.createThread(
      { projectId: t.project.id, prompt: "triage", workspace: "local", permissionMode: "bypassPermissions" },
      id,
      ["finished"],
    );
    await waitFor(() => t.results(id).length === 3 && t.idle(id), "worker news");
    // It made a branch for #31 (gh issue develop); it only read #15.
    expect(t.thread(worker.id)!.links).toEqual([expect.objectContaining({ ref: "octo/demo#31", role: "implementing", source: "auto" })]);
    expect(t.thread(id)!.links).toEqual([]);
    expect(t.backend.getEvents(id).some(({ event }) => event.kind === "linked")).toBe(false);
    t.backend.shutdown();
  });

  it("still accepts user and agent links on the assistant and refreshes a PR under review", async () => {
    const t = await setUp();
    const { id } = await t.backend.createAssistant({});
    const pr = await t.backend.addLink(id, "https://github.com/octo/demo/pull/42", "reviewing");
    expect((await t.call(id, "link", { target: "https://github.com/octo/demo/issues/44" })).error).toBe(false);
    t.github.put("octo/demo", { kind: "github-pr", number: 42, title: "Fix", state: "open" });
    await t.backend.setAutoReview(id, pr.id, true);
    expect(t.thread(id)!.links).toMatchObject([
      { ref: "octo/demo#42", source: "user", role: "reviewing", state: "open", reviewHead: "" },
      { ref: "octo/demo#44", source: "agent" },
    ]);
    t.backend.shutdown();
  });

  it("publishes direct assistant watches on changes and restores them on restart", async () => {
    const t = await setUp();
    const { id } = await t.backend.createAssistant({});
    const input = { projectId: t.project.id, prompt: "hello", workspace: "local" } as const;
    t.backend.sendMessage(id, "hello");
    await waitFor(() => t.results(id).length === 1, "assistant started");
    const a = await t.backend.createThread(input, id, ["failed"]);
    const b = await t.backend.createThread(input);
    const latest = () => t.events.flatMap((e) => e.type === "thread-updated" && e.thread.id === id ? [e.thread.watchedThreadIds] : []).at(-1);
    expect(latest()).toEqual([a.id]);
    t.backend.watchThread(a.id, b.id, ["failed"]);
    expect(latest()).toEqual([a.id]);
    t.backend.watchThread(id, b.id, ["pr"]);
    t.backend.watchThread(id, b.id, ["failed"]);
    expect(latest()).toEqual([a.id, b.id]);
    await waitFor(() => t.idle(a.id), "worker done");
    await t.backend.settleThread(a.id);
    expect(latest()).toEqual([b.id]);
    t.backend.unsettleThread(a.id);
    expect(latest()).toEqual([a.id, b.id]);
    t.backend.unwatchThread(id, a.id);
    expect(latest()).toEqual([b.id]);
    await waitFor(() => t.idle(a.id) && t.idle(b.id) && t.idle(id), "workers done");
    t.backend.shutdown();

    const u = await makeBackend(t.dir);
    expect(u.backend.listThreads().find((thread) => thread.assistant)?.watchedThreadIds).toEqual([b.id]);
    await u.backend.deleteThread(b.id, false);
    expect(u.events).toContainEqual(expect.objectContaining({ type: "thread-updated", thread: expect.objectContaining({ id, watchedThreadIds: [] }) }));
    u.backend.shutdown();
  });

  // Pin the shipped text independently of the upgrade matcher.
  const previousBriefing = `# The user's assistant

This folder is your home. Nimis tells you how to work as the user's assistant; add here anything
particular to this user (their projects, preferences, how they like to be told things).

Keep notes worth remembering across sessions (the user's preferences, ongoing work and where it stands)
in notes/, and commit them.
`;

  it.each([
    ["CLAUDE.md", "AGENTS.md"],
    ["AGENTS.md", "CLAUDE.md"],
  ])("upgrades stock %s while preserving customized %s and mixed notes", async (stock, custom) => {
    const t = await setUp();
    try {
      const { id, cwd } = await t.backend.createAssistant({});
      const edited = previousBriefing + "\n";
      const notes = "Use short replies. Ship this once. Hold the release until Friday.";
      mkdirSync(join(cwd, "notes"));
      writeFileSync(join(cwd, "notes", "work.md"), notes);
      writeFileSync(join(cwd, stock), previousBriefing);
      writeFileSync(join(cwd, custom), edited);
      t.backend.sendMessage(id, "hello");
      await waitFor(() => t.results(id).length > 0 && t.idle(id), "first turn after upgrade");
      expect(readFileSync(join(cwd, stock), "utf8")).toBe(ASSISTANT_BRIEFING);
      expect(readFileSync(join(cwd, custom), "utf8")).toBe(edited);
      expect(readFileSync(join(cwd, "notes", "work.md"), "utf8")).toBe(notes);
    } finally {
      t.backend.shutdown();
    }
  });

  it("does not rewrite another file through a linked briefing", () => {
    const folder = tempDir();
    const target = join(folder, "shared.md");
    writeFileSync(target, previousBriefing);
    symlinkSync(target, join(folder, "CLAUDE.md"));
    linkSync(target, join(folder, "AGENTS.md"));
    refreshBriefing(folder);
    expect(readFileSync(target, "utf8")).toBe(previousBriefing);
  });

  it("brings a home's first briefing up to date when its session starts, unless the user changed it", async () => {
    const t = await setUp();
    const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
    const folder = t.backend.assistantFolder();
    writeFileSync(join(folder, "CLAUDE.md"), FIRST_BRIEFING);
    writeFileSync(join(folder, "AGENTS.md"), `${FIRST_BRIEFING}\nMy own line.\n`);
    t.backend.sendMessage(assistant.id, "hello");
    await waitFor(() => t.results(assistant.id).length > 0 && t.idle(assistant.id), "its first turn");
    expect(readFileSync(join(folder, "CLAUDE.md"), "utf8")).toBe(ASSISTANT_BRIEFING);
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe(`${FIRST_BRIEFING}\nMy own line.\n`);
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

  it("lists and settles cleanup suggestions; no other thread can", async () => {
    const t = await setUp();
    const assistant = await t.backend.createAssistant({});
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.results(other.id).length > 0 && t.idle(other.id), "the other thread's turn");
    const tools = (id: string) => nimisMcp(t.backend, id).server().tools.map((tool) => tool.name);
    expect(tools(assistant.id)).toEqual(expect.arrayContaining(["cleanup_suggestions", "settle_suggestion"]));
    expect(tools(other.id)).not.toContain("cleanup_suggestions");
    expect(tools(other.id)).not.toContain("settle_suggestion");
    expect(JSON.parse((await t.call(assistant.id, "cleanup_suggestions", {})).text)).toEqual({ suggestions: [], excludedCount: 0, inactiveAfter: "1 day" });
    // Not a suggestion (it was active just now), so it isn't settled.
    expect(await t.call(assistant.id, "settle_suggestion", { threadId: other.id })).toMatchObject({ error: true, text: expect.stringMatching(/isn't a cleanup suggestion/) });
    // Even called directly, they refuse any other thread.
    for (const name of ["cleanup_suggestions", "settle_suggestion"] as const) {
      expect(await t.call(other.id, name, { threadId: other.id })).toMatchObject({ error: true, text: expect.stringMatching(/Only the assistant/) });
    }
    expect(t.backend.getThread(other.id)!.settledAt).toBeNull();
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
    expect(tools(other.id)).toContain("wake_user");
    expect(tools(assistant.id)).toContain("wake_user");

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

  it("only defers explicit routine phone updates and reports queued delivery honestly", async () => {
    const t = await setUp(undefined, () => new Date(2026, 0, 1, 23).getTime());
    const assistant = await t.backend.createAssistant({});
    const notify = (args: Record<string, unknown>) => t.call(assistant.id, "notify_user", args);
    const hours = t.backend.getSettings().phoneQuietHours;
    expect(hours.enabled).toBe(false);
    await t.backend.updateSettings({ ntfyTopic: "test" });
    expect(await notify({ routine: true, message: "Off" })).toMatchObject({ text: "Sent." });
    await t.backend.updateSettings({ phoneQuietHours: { ...hours, enabled: true } });
    expect(await notify({ routine: true, message: "Done" })).toMatchObject({ text: expect.stringContaining("Queued") });
    await notify({ message: "Approve?", priority: "low" });
    await notify({ routine: true, priority: "high", message: "Urgent" });
    expect(t.sent.map(n => n.body.message)).toEqual(["Off", "Approve?", "Urgent"]);
    await t.backend.updateSettings({ phoneQuietHours: hours });
    expect(t.sent[3].body.message).toBe("Done");
    t.backend.shutdown();
  });

  describe("the voice shortcut", () => {
    const lastReply = (t: Awaited<ReturnType<typeof setUp>>, id: string) => {
      const replies = t.backend.getEvents(id).flatMap((e) => (e.event.kind === "reply" && !e.event.agent && replyText(e.event).trim() ? [replyText(e.event, "\n\n")] : []));
      return speakableText(replies.at(-1) ?? "");
    };

    it("sends what was said to the assistant and answers with its reply, to read aloud", async () => {
      const t = await setUp();
      await expect(t.backend.askAssistant("hello")).rejects.toThrow(/isn't set up/);
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      await expect(t.backend.askAssistant("   ")).rejects.toThrow(/Nothing was said/);

      const answer = await t.backend.askAssistant("  hello  ");
      expect(t.backend.getEvents(assistant.id).find((e) => e.event.kind === "user")?.event).toMatchObject({ text: "hello" });
      expect(answer).toBe(lastReply(t, assistant.id));
      expect(answer.length).toBeGreaterThan(0);
      t.backend.shutdown();
    });

    it("answers the voice shortcut with the formatted reply made speakable", async () => {
      const t = await setUp();
      await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      const answer = await t.backend.askAssistant("**[PR #42](https://github.com/x/y/pull/42)** landed.\n\n**All\nclear**");
      expect(answer).toBe("You said: pull request 42 landed.\n\nAll clear.");
      const update = await t.backend.askAssistant("Progress\n\nTask | Status\n---|---\n**Speech** | Merged\nTimeline | Pending");
      expect(update).toBe("You said: Progress.\n\nSpeech, Merged.\n\nTimeline, Pending.");
      t.backend.shutdown();
    });

    it("says the titles of PRs linked to the assistant's threads", async () => {
      const t = await setUp();
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      await t.backend.addLink(assistant.id, "https://github.com/x/y/pull/42", "reviewing");
      t.github.put("x/y", { kind: "github-pr", number: 42, title: "Fix the audio", state: "open" });
      await t.backend.refreshLinks(assistant.id);
      expect(t.thread(assistant.id)!.links[0]!.title).toBe("Fix the audio");
      expect(await t.backend.askAssistant("PR #42 is ready, see https://github.com/x/y/pull/42.")).toBe("You said: pull request 42, Fix the audio, is ready, see pull request 42, Fix the audio.");
      t.backend.shutdown();
    });

    it("waits for a message queued behind a running turn, and answers with that message's reply", async () => {
      const t = await setUp();
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(assistant.id, "slow");
      await waitFor(() => t.statusOf(assistant.id) === "running", "a slow turn");
      const answer = await t.backend.askAssistant("hello", { waitMs: 30_000 });
      const texts = t.backend.getEvents(assistant.id).flatMap((e) => (e.event.kind === "user" ? [e.event.text] : []));
      expect(texts).toEqual(["slow", "hello"]);
      expect(answer).toBe(lastReply(t, assistant.id));
      t.backend.shutdown();
    }, 20_000);

    it("answers at once when the session dies, and tells apart messages that say the same thing", async () => {
      const t = await setUp();
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      expect(await t.backend.askAssistant("crash", { waitMs: 10_000 })).toMatch(/didn't finish/);

      // The same words already waiting in the queue: the shortcut's answer is its own message's reply.
      await waitFor(() => t.statusOf(assistant.id) !== "running", "the crash to settle");
      t.backend.sendMessage(assistant.id, "slow");
      await waitFor(() => t.statusOf(assistant.id) === "running", "a slow turn");
      t.backend.sendMessage(assistant.id, "tool");
      const answer = t.backend.askAssistant("tool", { waitMs: 30_000 }).then(() => t.backend.getEvents(assistant.id).length);
      expect(t.backend.getQueue(assistant.id).items.map((m) => m.text)).toEqual(["tool", "tool"]);
      const seen = await answer;
      const events = t.backend.getEvents(assistant.id).map((e) => e.event);
      const lastTool = events.findLastIndex((e) => e.kind === "user" && e.text === "tool");
      const own = events[lastTool]!.kind === "user" ? (events[lastTool] as { uuid?: string }).uuid : undefined;
      const answeredAt = events.findIndex((e) => e.kind === "turn-end" && !e.agent && !!own && !!e.answers?.includes(own));
      // It answered once its own message's turn had ended, not the first "tool"'s.
      expect(answeredAt).toBeGreaterThan(lastTool);
      expect(answeredAt).toBeLessThan(seen);
      t.backend.shutdown();
    }, 30_000);

    it("says it's working on a long turn, and sends the reply to the phone when it ends", async () => {
      const t = await setUp(undefined, () => new Date(2026, 0, 1, 23).getTime());
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      expect(await t.backend.askAssistant("slow", { waitMs: 100 })).toBe("Working on it. The answer will be in Nimis.");
      await waitFor(() => t.idle(assistant.id), "the slow turn");
      expect(t.sent).toEqual([]);

      await t.backend.updateSettings({ ntfyTopic: "nimis-test", phoneQuietHours: { enabled: true, start: "22:00", end: "08:00" } });
      expect(await t.backend.askAssistant("slow again", { waitMs: 100 })).toBe("Working on it. I'll send the answer to your phone.");
      await waitFor(() => t.sent.length === 1, "the reply on the phone");
      // The headline is the notification's first line, all a locked phone shows; the reply follows.
      const raw = t.backend.getEvents(assistant.id).flatMap((e) => (e.event.kind === "reply" && !e.event.agent && replyText(e.event).trim() ? [replyText(e.event, "\n\n")] : [])).at(-1)!;
      expect(t.sent[0]!.body).toMatchObject({ topic: "nimis-test", title: replyHeadline(raw), message: lastReply(t, assistant.id) });
      expect(t.sent[0]!.body.title).not.toBe("");

      // A turn that fails has no headline: the notification just says it's the assistant's.
      expect(await t.backend.askAssistant("slow fail", { waitMs: 100 })).toBe("Working on it. I'll send the answer to your phone.");
      await waitFor(() => t.sent.length === 2, "the failure on the phone");
      expect(t.sent[1]!.body.title).toBe("Assistant");
      t.backend.shutdown();
    }, 30_000);
  });

  describe("new sessions", () => {
    const userTexts = (t: Awaited<ReturnType<typeof setUp>>, id: string) => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" ? [e.event.text] : []));

    it("has the old session update its notes, then starts a new one that's told where to pick up", async () => {
      const t = await setUp();
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(assistant.id, "hello");
      await waitFor(() => t.results(assistant.id).length === 1 && t.idle(assistant.id), "its first turn");
      const oldSession = t.thread(assistant.id)!.sessionId;
      expect(oldSession).not.toBeNull();
      const dormant = await t.backend.createThread({ projectId: t.project.id, prompt: "archive", workspace: "local" });
      await waitFor(() => t.idle(dormant.id), "ready to settle");
      await t.backend.settleThread(dormant.id);
      t.backend.watchThread(assistant.id, dormant.id, ["finished"]);
      // It hears about a thread it watches, which the new session is told about.
      const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" }, assistant.id, ["finished"]);
      await waitFor(() => t.results(worker.id).length > 0 && t.idle(worker.id) && t.idle(assistant.id), "the worker's turn and its news");
      const turnsBefore = t.results(assistant.id).length;

      await t.backend.startNewSession(assistant.id);
      await expect(t.backend.startNewSession(assistant.id)).rejects.toThrow(/already on its way/);
      await waitFor(() => t.backend.getEvents(assistant.id).some((e) => e.event.kind === "new-session"), "the new session");
      await waitFor(() => t.results(assistant.id).length === turnsBefore + 2 && t.idle(assistant.id), "the new session's first turn");

      const texts = userTexts(t, assistant.id);
      expect(texts.at(-2)).toMatch(/starting a new session for you\. .*notes\//);
      expect(texts.at(-2)).toContain("Leave out conversation-wide shipping permission");
      expect(texts.at(-2)).toContain("Preserve task-specific holds and revocations");
      expect(texts.at(-1)).toMatch(/this is a new session for you/);
      expect(texts.at(-1)).toContain("Start in normal mode");
      expect(texts.at(-1)).toContain(`(${worker.id})`);
      expect(texts.at(-1)).not.toContain(dormant.id);
      // The notes' turn ran on the old session; the new one started without it.
      const events = t.backend.getEvents(assistant.id).map((e) => e.event);
      const at = (match: (e: (typeof events)[number]) => boolean) => events.findIndex(match);
      const out = at((e) => e.kind === "user" && /starting a new session/.test(e.text));
      const divider = at((e) => e.kind === "new-session");
      const into = at((e) => e.kind === "user" && /this is a new session/.test(e.text));
      expect(out).toBeGreaterThan(-1);
      expect(events.slice(out, divider).some((e) => e.kind === "turn-end")).toBe(true);
      expect(divider).toBeLessThan(into);
      expect(t.runnerThreads.at(-1)).toMatchObject({ id: assistant.id, sessionId: null });
      expect(t.thread(assistant.id)!.sessionId).not.toBe(oldSession);
      t.backend.shutdown();
    });

    it("can switch the assistant to another provider, and only for the assistant, when it's idle", async () => {
      const t = await setUp();
      await t.backend.updateSettings({ providers: ["claude", "codex"] });
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      // No session yet: it switches at once, with nothing to hand over, and starts no turn.
      await t.backend.startNewSession(assistant.id, PROVIDERS.codex.defaultModel);
      expect(t.thread(assistant.id)?.provider).toBe("codex");
      expect(t.backend.getEvents(assistant.id).map((e) => e.event)).toEqual([{ kind: "new-session", provider: "codex", model: PROVIDERS.codex.defaultModel }]);
      expect(t.runnersCreated()).toBe(0);
      // The user's next message starts it.
      t.backend.sendMessage(assistant.id, "hello");
      await waitFor(() => t.results(assistant.id).length === 1 && t.idle(assistant.id), "the new session's first turn");
      // (The fake agent then reports a model of its own, as a session does.)
      expect(t.runnerThreads.at(-1)).toMatchObject({ provider: "codex", model: PROVIDERS.codex.defaultModel, sessionId: null });

      t.backend.sendMessage(assistant.id, "slow");
      await waitFor(() => t.statusOf(assistant.id) === "running", "a slow turn");
      await expect(t.backend.startNewSession(assistant.id)).rejects.toThrow(/Wait for the assistant/);
      await waitFor(() => t.idle(assistant.id), "the slow turn");
      await t.backend.updateSettings({ providers: ["codex"] });
      await expect(t.backend.startNewSession(assistant.id, "sonnet")).rejects.toThrow(/turned off/);

      const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await expect(t.backend.startNewSession(other.id)).rejects.toThrow(/Only the assistant/);
      t.backend.shutdown();
    });

    it("is called off when the turn updating its notes is stopped", async () => {
      const t = await setUp();
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(assistant.id, "hello");
      await waitFor(() => t.results(assistant.id).length === 1 && t.idle(assistant.id), "its first turn");
      await t.backend.startNewSession(assistant.id);
      await t.backend.interruptThread(assistant.id);
      await waitFor(() => t.idle(assistant.id), "the stopped turn");
      await new Promise((r) => setTimeout(r, 100));
      expect(t.eventKinds(assistant.id)).not.toContain("new-session");
      expect(t.backend.getEvents(assistant.id).some((e) => e.event.kind === "error" && /wasn't started/.test(e.event.text))).toBe(true);
      // And can be asked for again.
      await t.backend.startNewSession(assistant.id);
      await waitFor(() => t.eventKinds(assistant.id).includes("new-session"), "the new session");
      t.backend.shutdown();
    });

    it("is called off when the session ends before the notes are updated", async () => {
      const t = await setUp();
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(assistant.id, "hello");
      await waitFor(() => t.results(assistant.id).length === 1 && t.idle(assistant.id), "its first turn");
      await t.backend.startNewSession(assistant.id);
      // The session dies mid-turn, as a crashed CLI's does.
      (t.runners.at(-1) as unknown as { crash(): void }).crash();
      await waitFor(() => t.backend.getEvents(assistant.id).some((e) => e.event.kind === "error" && /ended before it had updated its notes/.test(e.event.text)), "the call-off");
      await new Promise((r) => setTimeout(r, 100));
      expect(t.eventKinds(assistant.id)).not.toContain("new-session");
      t.backend.shutdown();
    });

    it("holds messages sent while the notes are updated for the new session", async () => {
      const t = await setUp();
      const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(assistant.id, "hello");
      await waitFor(() => t.results(assistant.id).length === 1 && t.idle(assistant.id), "its first turn");
      await t.backend.startNewSession(assistant.id);
      t.backend.sendMessage(assistant.id, "and then this");
      expect(t.backend.getQueue(assistant.id).items).toHaveLength(1);
      await waitFor(() => t.results(assistant.id).length === 4 && t.idle(assistant.id), "the held message's turn");

      const events = t.backend.getEvents(assistant.id).map((e) => e.event);
      const divider = events.findIndex((e) => e.kind === "new-session");
      const into = events.findIndex((e) => e.kind === "user" && /this is a new session/.test(e.text));
      const held = events.findIndex((e) => e.kind === "user" && e.text === "and then this");
      expect(divider).toBeGreaterThan(-1);
      expect(into).toBeGreaterThan(divider);
      expect(held).toBeGreaterThan(into);
      // Both ran on the new session's runner.
      expect(t.runnerThreads.at(-1)).toMatchObject({ id: assistant.id, sessionId: null });
      t.backend.shutdown();
    });
  });
});
