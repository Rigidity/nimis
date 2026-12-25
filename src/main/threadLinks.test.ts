import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildItems } from "../renderer/src/timelineItems";
import { makeBackend, makeProject, sh, tempDir, waitFor } from "../test/helpers";
import * as git from "./git";
import type { LinkRecord } from "./links";
import { withSenderNote } from "@shared/threadRefs";
import { MIGRATIONS, Store } from "./db";
import { ghProject } from "../test/ghProject";

describe("links", () => {
  /** A project whose origin is acme/app on GitHub, and a local thread in it that has finished its first turn. */
  async function linked(prompt = "hello", options: Parameters<typeof makeProject>[0] = {}) {
    const t = await makeProject(options);
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const links = () => t.thread(thread.id)!.links;
    const refs = () => links().map((l) => `${l.ref} ${l.role} ${l.source}`);
    const linkedEvents = () => t.backend.getEvents(thread.id).flatMap((e) => (e.event.kind === "linked" ? [e.event.link.ref] : []));
    return { ...t, thread: thread.id, thread_: () => t.thread(thread.id)!, links, refs, linkedEvents };
  }

  const send = async (t: Awaited<ReturnType<typeof linked>>, text: string) => {
    const turns = t.results(t.thread).length;
    t.backend.sendMessage(t.thread, text);
    await waitFor(() => t.results(t.thread).length > turns && t.statusOf(t.thread) === "idle", "the turn");
  };

  it("links nothing a message mentions, queued or not, but learns the Jira site from it", async () => {
    const t = await linked("Please review PR #12, https://github.com/acme/app/pull/14 and https://github.com/other/lib/issues/3");
    t.backend.sendMessage(t.thread, "slow");
    await waitFor(() => t.statusOf(t.thread) === "running", "the slow turn");
    t.backend.sendMessage(t.thread, "Now fix issue #7, other/lib#4 and https://acme.atlassian.net/browse/CLD-2");
    await waitFor(() => t.queued(t.thread).length === 0 && t.statusOf(t.thread) === "idle", "the queued message's turn");
    expect(t.refs()).toEqual([]);
    expect(t.linkedEvents()).toEqual([]);
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
  });

  it("records each new link on the thread and in its timeline, once", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "https://github.com/other/lib/issues/3");
    await t.backend.addLink(t.thread, "#12", "reviewing");
    expect(t.refs()).toEqual(["other/lib#3 implementing user", "acme/app#12 reviewing user"]);
    // Every change to a thread's links reaches the UI on the thread itself.
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === t.thread);
    expect(last?.type === "thread-updated" && last.thread.links).toHaveLength(2);
    // Adding it again, in any case, changes nothing and records nothing.
    expect((await t.backend.addLink(t.thread, "ACME/app#12")).id).toBe(t.links()[1].id);
    expect(t.links()).toHaveLength(2);
    // The timeline shows a row where each was linked.
    expect(t.linkedEvents()).toEqual(["other/lib#3", "acme/app#12"]);
    expect(buildItems(t.backend.getEvents(t.thread)).flatMap((i) => (i.kind === "linked" ? [i.link.ref] : []))).toEqual(["other/lib#3", "acme/app#12"]);
  });

  it("links only the first URL of a prompt another thread's agent wrote, not its background mentions or later messages", async () => {
    const t = await makeProject();
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    await t.backend.updateSettings({ jiraSite: "https://acme.atlassian.net" });
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    const prompt = withSenderNote(
      "Implement CLD-2626 (https://acme.atlassian.net/browse/CLD-2626). Related: SEC-747. Avoid conflicts with PR #596 and xch-dev/chia-wallet-sdk#596; budget review rounds.",
      other.id,
    );
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    expect(t.thread(thread.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["CLD-2626 implementing auto"]);
    // A review prompt links its PR as reviewing.
    const review = await t.backend.createThread({
      projectId: t.project.id, prompt: withSenderNote("Please review https://github.com/acme/app/pull/9 before it merges.", other.id), workspace: "local", permissionMode: "bypassPermissions",
    });
    await waitFor(() => t.statusOf(review.id) === "idle", "the review's first turn");
    expect(t.thread(review.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["acme/app#9 reviewing auto"]);
    // A later message names context, from an agent or the user alike.
    t.backend.sendMessage(thread.id, withSenderNote("Also see https://github.com/acme/app/issues/7.", other.id), other.id);
    await waitFor(() => t.backend.getEvents(thread.id).filter((e) => e.event.kind === "user").length === 2 && t.statusOf(thread.id) === "idle", "the message");
    t.backend.sendMessage(thread.id, "Fix https://github.com/acme/app/issues/8 and SEC-9");
    await waitFor(() => t.backend.getEvents(thread.id).filter((e) => e.event.kind === "user").length === 3 && t.statusOf(thread.id) === "idle", "the user's message");
    expect(t.thread(thread.id)!.links.map((l) => l.ref)).toEqual(["CLD-2626"]);
  });

  it("links exactly what the creator of a thread passes, in place of what the prompt names", async () => {
    const t = await makeProject();
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    const prompt = "Implement https://github.com/acme/app/issues/3. Related: PR #596 and other/lib#9.";
    const links = [{ target: "#3" }, { target: "other/lib#12", role: "reviewing" as const }];
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions", links });
    expect(t.thread(thread.id)!.links.map((l) => `${l.ref} ${l.role} ${l.source}`)).toEqual(["acme/app#3 implementing agent", "other/lib#12 reviewing agent"]);
    const none = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions", links: [] });
    expect(t.thread(none.id)!.links).toEqual([]);
    // A Jira URL among them teaches the site, as linking it by hand does.
    const jira = await t.backend.createThread({ projectId: t.project.id, prompt: "go", workspace: "local", permissionMode: "bypassPermissions", links: [{ target: "https://acme.atlassian.net/browse/CLD-5" }] });
    expect(t.thread(jira.id)!.links.map((l) => `${l.ref} ${l.role}`)).toEqual(["CLD-5 implementing"]);
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
    // A target that isn't a link fails the call before any thread is made.
    const before = t.store.listThreads().length;
    await expect(t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", links: [{ target: "SC 7" }] })).rejects.toThrow(/isn't a GitHub issue or PR/);
    expect(t.store.listThreads()).toHaveLength(before);
    await waitFor(() => [thread, none, jira].every(({ id }) => t.statusOf(id) === "idle"), "the first turns");
  });

  it("tells the UI each project's GitHub repository once it's known", async () => {
    const t = await makeProject();
    expect(t.backend.listProjects()[0].githubRepo).toBeNull();
    sh(t.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    const changes = () => t.events.filter((e) => e.type === "projects-changed").length;
    const before = changes();
    // Creating a thread looks the repository up again.
    await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.backend.listProjects()[0].githubRepo === "acme/app", "the repository");
    expect(changes()).toBe(before + 1);
    expect(t.backend.updateProject(t.project.id, { name: "app" }).githubRepo).toBe("acme/app");
    expect((await t.backend.addProject(t.repo)).githubRepo).toBe("acme/app");
    // Looking again and finding the same repository says nothing new.
    await t.backend.createThread({ projectId: t.project.id, prompt: "again", workspace: "local" });
    expect(changes()).toBe(before + 2); // Only updateProject's.
  });

  it("resolves #12 against the repository gh uses, such as a fork's upstream", async () => {
    const repoOf = async (setUp: (repo: string) => void) => {
      const t = await makeProject();
      setUp(t.repo);
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
      return (await t.backend.addLink(thread.id, "#12")).ref;
    };
    const fork = (repo: string) => {
      sh(repo, "remote", "add", "origin", "git@github.com:me/app.git");
      sh(repo, "remote", "add", "upstream", "https://github.com/acme/app.git");
    };
    expect(await repoOf(fork)).toBe("acme/app#12");
    // `gh repo set-default` picked the fork itself.
    expect(await repoOf((repo) => (fork(repo), sh(repo, "config", "remote.origin.gh-resolved", "base")))).toBe("me/app#12");
    // A URL alias the user's git config expands, as gh sees it.
    expect(
      await repoOf((repo) => {
        sh(repo, "config", "url.git@github.com:.insteadOf", "gh:");
        sh(repo, "remote", "add", "origin", "gh:octo/demo");
      }),
    ).toBe("octo/demo#12");
  });

  it("links from the thread's gh and Atlassian calls, not its subagents', and learns the Jira site", async () => {
    const t = await linked("link");
    // It read #12 (gh pr view), which only fills in a link the thread already has.
    expect(t.refs()).toEqual(["octo/demo#13 implementing auto", "DEMO-7 implementing auto"]);
    expect(t.links()[1]).toMatchObject({ kind: "jira", url: "https://acme.atlassian.net/browse/DEMO-7", title: "Retry failed uploads", state: "In Progress" });
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
    // Each linked row comes right after the tool result that showed it.
    const events = t.backend.getEvents(t.thread).map((e) => e.event);
    const commandOf = new Map<string, string>();
    for (const e of events) {
      for (const b of e.kind === "reply" ? e.blocks : []) {
        const input = b.type === "tool" ? (b.input as Record<string, unknown>) : null;
        if (b.type === "tool") commandOf.set(b.id, String(input?.command ?? input?.issueIdOrKey));
      }
    }
    const shownBy = events.flatMap((e, i) => {
      if (e.kind !== "linked") return [];
      const before = events[i - 1];
      return [[e.link.ref, commandOf.get(String(before.kind === "tool-results" ? before.results[0]?.toolId : undefined))]];
    });
    expect(shownBy).toEqual([
      ["octo/demo#13", 'gh pr create --title "Add retries" --body "Retries failed uploads."'],
      ["DEMO-7", "DEMO-7"],
    ]);
  });

  it("fills in a linked PR's details from a read, without changing its role or recording it again", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "octo/demo#12", "reviewing", "agent");
    await send(t, "link");
    expect(t.links()[0]).toMatchObject({ ref: "octo/demo#12", role: "reviewing", source: "agent", kind: "github-pr", title: "Fix the parser", state: "open" });
    expect(t.linkedEvents()).toEqual(["octo/demo#12", "octo/demo#13", "DEMO-7"]);
  });

  it("brings back a link nimis removed itself once the thread opens the PR, but not one the user removed", async () => {
    const t = await linked();
    const removed = (ref: string, source: "auto" | "user"): LinkRecord => ({
      id: ref, threadId: t.thread, kind: "github-pr", ref, url: `https://github.com/${ref.replace("#", "/pull/")}`, role: "reviewing", source,
      title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: true,
    });
    // As the cleanup of reviewing links from reads left them.
    t.store.saveLink(removed("octo/demo#13", "auto"));
    await send(t, "link"); // Opens octo/demo#13 with gh pr create.
    expect(t.refs()).toContain("octo/demo#13 implementing auto");
    const other = await linked();
    other.store.saveLink({ ...removed("octo/demo#13", "user"), threadId: other.thread });
    await send(other, "link");
    expect(other.refs()).not.toContain("octo/demo#13 implementing auto");
    expect(other.store.findLink(other.thread, "octo/demo#13")).toMatchObject({ dismissed: true, source: "user" });
  });

  it("links an issue the thread develops as implementing, not ones it reads, files or edits", async () => {
    const t = await linked("triage");
    expect(t.refs()).toEqual(["octo/demo#31 implementing auto"]);
    expect(t.linkedEvents()).toEqual(["octo/demo#31"]);
  });

  it("doesn't link from a denied tool call", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "link", workspace: "local", permissionMode: "auto" });
    for (let i = 0; i < 3; i++) {
      await waitFor(() => t.backend.pendingApprovals().length === 1, "an approval");
      const [approval] = t.backend.pendingApprovals();
      t.backend.resolveApproval(approval.id, approval.toolName !== "Bash" || !String(approval.input.command).includes("view"));
    }
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    expect(t.thread(thread.id)!.links.map((l) => l.ref)).toEqual(["octo/demo#13", "DEMO-7"]);
  });

  it("leaves links the user removed or set alone, and brings a removed one back when added by hand", async () => {
    const t = await linked();
    const pr12 = await t.backend.addLink(t.thread, "#12", "reviewing", "agent");
    const pr13 = await t.backend.addLink(t.thread, "#13", "reviewing", "agent");
    const { updatedAt } = t.thread_();
    const lastSent = () => t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === t.thread);
    t.backend.removeLink(t.thread, pr12.id);
    expect(lastSent()?.type === "thread-updated" && lastSent()!.type === "thread-updated" && (lastSent() as { thread: { links: { ref: string }[] } }).thread.links.map((l) => l.ref)).toEqual(["acme/app#13"]);
    t.backend.setLinkRole(t.thread, pr13.id, "reviewing");
    expect((lastSent() as { thread: { links: { source: string }[] } }).thread.links[0].source).toBe("user");
    expect(t.refs()).toEqual(["acme/app#13 reviewing user"]);
    // Link changes aren't activity in the thread.
    expect(t.thread_().updatedAt).toBe(updatedAt);
    expect(t.store.findLink(t.thread, pr12.ref)).toMatchObject({ dismissed: true, source: "user" });
    expect(() => t.backend.setLinkRole(t.thread, pr12.id, "implementing")).toThrow(/removed/);
    // Removing it again does nothing: who removed it stays, and nothing is sent.
    const sent = t.events.length;
    t.backend.removeLink(t.thread, pr12.id, "agent");
    expect(t.store.findLink(t.thread, pr12.ref)?.source).toBe("user");
    expect(t.events.length).toBe(sent);

    // Working on both now: nothing revives #12 or upgrades the user's #13.
    await send(t, "Implement issues #12 and #13");
    expect(t.refs()).toEqual(["acme/app#13 reviewing user"]);

    const back = await t.backend.addLink(t.thread, "#12");
    expect(back).toMatchObject({ id: pr12.id, ref: "acme/app#12", role: "reviewing", source: "user" });
    expect(t.refs()).toEqual(["acme/app#12 reviewing user", "acme/app#13 reviewing user"]);
    expect(t.linkedEvents()).toEqual(["acme/app#12", "acme/app#13", "acme/app#12"]);
  });

  it("upgrades its own reviewing link once the thread makes or changes the PR, not when it's just mentioned", async () => {
    // Another thread's agent asked for the review.
    const t = await linked(withSenderNote("Review https://github.com/octo/demo/pull/13", "16ba5570"));
    expect(t.refs()).toEqual(["octo/demo#13 reviewing auto"]);
    await send(t, "What did CI say on https://github.com/octo/demo/pull/13?");
    expect(t.refs()).toEqual(["octo/demo#13 reviewing auto"]);
    await send(t, "link"); // Opens octo/demo#13 with gh pr create.
    expect(t.refs()).toContain("octo/demo#13 implementing auto");
  });

  it("links by hand with an agent as the source, and checks what it's given", async () => {
    const t = await linked();
    expect(await t.backend.addLink(t.thread, "other/lib#4", "reviewing", "agent")).toMatchObject({ ref: "other/lib#4", role: "reviewing", source: "agent" });
    await expect(t.backend.addLink(t.thread, "nonsense")).rejects.toThrow(/isn't a GitHub issue or PR/);
    expect(() => t.backend.removeLink(t.thread, "missing")).toThrow(/Unknown link/);
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    expect(() => t.backend.setLinkRole(other.id, t.links()[0].id, "implementing")).toThrow(/Unknown link/);
  });

  it("explains a #12 in a project with no GitHub remote", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await expect(t.backend.addLink(thread.id, "#12")).rejects.toThrow(/no GitHub remote/);
  });

  it("never replaces a Jira site that's already set with one it comes across", async () => {
    const t = await linked();
    await t.backend.updateSettings({ jiraSite: "https://mine.atlassian.net" });
    await send(t, "Look at https://other.atlassian.net/browse/XX-1");
    expect(t.backend.getSettings().jiraSite).toBe("https://mine.atlassian.net");
    await send(t, "link"); // Reads DEMO-7 on acme.atlassian.net.
    await t.backend.addLink(t.thread, "https://third.atlassian.net/browse/YY-2");
    expect(t.backend.getSettings().jiraSite).toBe("https://mine.atlassian.net");
    expect(Object.fromEntries(t.links().filter((l) => l.kind === "jira").map((l) => [l.ref, l.url]))).toEqual({
      // The call went to acme, so that's where the ticket is.
      "DEMO-7": "https://acme.atlassian.net/browse/DEMO-7",
      "YY-2": "https://third.atlassian.net/browse/YY-2",
    });
  });

  it("links no Jira keys or URLs a message names, and gives keyless links their URL once the site is known", async () => {
    const t = await linked("Implement CLD-9");
    expect(t.links()).toEqual([]);
    const ticket = await t.backend.addLink(t.thread, "CLD-9");
    expect(ticket.url).toBeNull();
    // A self-hosted Jira named in a message doesn't become the site (only Atlassian Cloud ones do).
    await send(t, "Also see https://jira.example.com/browse/OPS-3");
    expect(t.backend.getSettings().jiraSite).toBe("");
    await expect(t.backend.updateSettings({ jiraSite: "not a site" })).rejects.toThrow(/isn't a Jira site/);
    expect((await t.backend.updateSettings({ jiraSite: "acme.atlassian.net/" })).jiraSite).toBe("https://acme.atlassian.net");
    expect(t.links().map((l) => [l.ref, l.url])).toEqual([["CLD-9", "https://acme.atlassian.net/browse/CLD-9"]]);
    await send(t, "Now CLD-10");
    expect(t.links().map((l) => l.ref)).toEqual(["CLD-9"]);
  });

  it("links a Jira key in a worktree thread's branch, in a project the user links to", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "CLD-1");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "go", title: "CLD-12 fix uploads", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "setup and the first turn");
    expect(t.store.getThread(thread.id)!.branch).toMatch(/^test\/cld-12-fix-uploads/);
    expect(t.store.getThread(thread.id)!.links.map((l) => l.ref)).toEqual(["CLD-12"]);
  });

  it("keeps the new GitHub remote when the project lookup finishes after thread creation", async () => {
    let finish!: (remotes: git.Remote[]) => void;
    const initial = new Promise<git.Remote[]>(resolve => { finish = resolve; });
    const probe = vi.spyOn(git, "listRemotes").mockReturnValueOnce(initial);
    const t = await makeProject().finally(() => probe.mockRestore());
    const pending = t.backend["threadLinks"]["githubRepoLookups"].get(t.project.path);
    expect(pending).toBeDefined();
    sh(t.repo, "remote", "add", "origin", "git@github.com:acme/app.git");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.backend.listProjects().some(p => p.githubRepo === "acme/app"), "new remote");
    finish([]);
    await pending;
    expect((await t.backend.addLink(thread.id, "#12")).ref).toBe("acme/app#12");
    t.backend.shutdown();
  });

  it("uses a fresh remote for explicit links while a later thread is still looking it up", async () => {
    const t = await makeProject();
    await t.backend["threadLinks"]["githubRepoLookups"].get(t.project.path);
    const remotes = [{ name: "origin", url: "git@github.com:acme/app.git" }];
    let finish!: () => void;
    const pending = new Promise<git.Remote[]>(resolve => { finish = () => resolve(remotes); });
    const probe = vi.spyOn(git, "listRemotes").mockResolvedValueOnce(remotes).mockReturnValueOnce(pending);
    const input = { projectId: t.project.id, prompt: "hello", workspace: "local" as const };
    const first = t.backend.createThread({ ...input, links: [{ target: "#12" }] });
    const second = t.backend.createThread(input);
    try {
      expect(t.thread((await first).id)?.links[0]?.ref).toBe("acme/app#12");
    } finally {
      probe.mockRestore();
      finish();
      await second;
      t.backend.shutdown();
    }
  });

  it("links nothing on its own when automatic linking is off", async () => {
    const t = await makeProject();
    sh(t.repo, "remote", "add", "origin", "git@github.com:acme/app.git");
    await t.backend.updateSettings({ autoLink: false });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "link issue #12", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    // Nor does a message teach the Jira site.
    t.backend.sendMessage(thread.id, "see https://acme.atlassian.net/browse/CLD-1");
    await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
    expect(t.thread(thread.id)!.links).toEqual([]);
    expect(t.backend.getSettings().jiraSite).toBe("");
    expect((await t.backend.addLink(thread.id, "#12")).ref).toBe("acme/app#12");
    // A Jira URL added by hand still teaches the site, which gives keys added earlier their URLs.
    const key = await t.backend.addLink(thread.id, "CLD-9");
    expect(key.url).toBeNull();
    await t.backend.addLink(thread.id, "https://acme.atlassian.net/browse/CLD-10");
    expect(t.backend.getSettings().jiraSite).toBe("https://acme.atlassian.net");
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === thread.id);
    expect(last?.type === "thread-updated" && last.thread.links.find((l) => l.ref === "CLD-9")?.url).toBe("https://acme.atlassian.net/browse/CLD-9");
  });

  it("keeps links across a restart, and removes them with their thread", async () => {
    const t = await linked();
    await t.backend.addLink(t.thread, "#5");
    t.backend.shutdown();
    const second = await makeBackend(t.dir);
    expect(second.backend.listThreads().find((th) => th.id === t.thread)?.links.map((l) => l.ref)).toEqual(["acme/app#5"]);
    await second.backend.deleteThread(t.thread, false);
    expect(second.store.findLink(t.thread, "acme/app#5")).toBeUndefined();
    second.backend.shutdown();
  });

  it("migrates an existing database to one with no links", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 7)) old.exec(m);
    old.exec("PRAGMA user_version = 7");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();
    expect(new Store(file).getThread("t")).toMatchObject({ links: [] });
  });
});

describe("link status", () => {
  it("leaves only the PRs threads implement to their watches, so the assistant still hears about ones they only review", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    await t.backend.addLink(id, "https://github.com/acme/app/pull/1");
    await t.backend.addLink(id, "https://github.com/acme/app/pull/2", "reviewing");
    await t.backend.addLink(id, "https://github.com/acme/app/issues/3");
    const linkedPrs = () => (t.backend as unknown as { assistantUpdater: { host: { linkedPrs(): Set<string> } } }).assistantUpdater.host.linkedPrs();
    expect([...linkedPrs()]).toEqual(["acme/app#1"]);
    await t.backend.settleThread(id);
    expect([...linkedPrs()]).toEqual([]);
  });

  it("resolves manual GitHub numbers before saving the link and keeps the requested role", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Fix", state: "open" });
    t.github.put("other/lib", { kind: "github-pr", number: 12, title: "Update", state: "open" });
    t.github.put("other/lib", { kind: "github-issue", number: 3, title: "Bug", state: "open" });

    const pr = await t.backend.addLink(id, " #12 ", "reviewing", "agent");
    expect(pr).toMatchObject({ kind: "github-pr", url: "https://github.com/acme/app/pull/12", role: "reviewing", source: "agent" });
    expect(t.link(id, "acme/app#12")).toEqual(pr);
    expect(await t.backend.addLink(id, "other/lib#12")).toMatchObject({
      kind: "github-pr", url: "https://github.com/other/lib/pull/12", role: "implementing", source: "user",
    });
    expect(await t.backend.addLink(id, "other/lib#3")).toMatchObject({ kind: "github-issue", url: "https://github.com/other/lib/issues/3" });
  });

  it("drops an automatic link GitHub says doesn't exist, and keeps it gone", async () => {
    const t = await ghProject();
    t.github.reportsMissing = true;
    t.github.put("acme/app", { kind: "github-issue", number: 5, title: "Bug", state: "open" });
    const id = await t.start("Fix issue #5. Avoid conflicts with PR #596.", "local");
    // Found once the repository is known, which can be after the turn under load. Dismissed ones count.
    await waitFor(() => t.store.findLink(id, "acme/app#596") !== undefined, "the links");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => `${l.ref} ${l.title}`)).toEqual(["acme/app#5 Bug"]);
    await t.send(id, "PR #596 again");
    expect(t.thread(id)!.links.map((l) => l.ref)).toEqual(["acme/app#5"]);
    // One the user or an agent links is theirs, found or not.
    await t.backend.addLink(id, "#596");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => `${l.ref} ${l.source}`)).toEqual(["acme/app#5 auto", "acme/app#596 user"]);
  });

  it("tells the windows when it drops a thread's only link", async () => {
    const t = await ghProject();
    t.github.reportsMissing = true;
    const id = await t.start("Avoid conflicts with PR #596.", "local");
    await waitFor(() => t.store.findLink(id, "acme/app#596") !== undefined, "the link");
    await t.backend.refreshLinks(id);
    const shown = t.events.flatMap(e => e.type === "thread-updated" && e.thread.id === id ? [e.thread.links.length] : []);
    expect(shown).toContain(1);
    expect(shown.at(-1)).toBe(0);
  });

  it("keeps an automatic link when GitHub can't be asked, or doesn't say it's missing", async () => {
    const t = await ghProject();
    t.github.failWith = new Error("offline");
    const id = await t.start("Avoid conflicts with PR #596.", "local");
    await waitFor(() => t.thread(id)!.links.length === 1, "the link");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => l.ref)).toEqual(["acme/app#596"]);
    // Answered, but without saying it's not found (a timeout on that one number, say).
    const other = await ghProject();
    const kept = await other.start("Avoid conflicts with PR #596.", "local");
    await waitFor(() => other.thread(kept)!.links.length === 1, "the link");
    await other.backend.refreshLinks(kept);
    expect(other.thread(kept)!.links.map((l) => l.ref)).toEqual(["acme/app#596"]);
  });

  it("keeps an automatic link GitHub once showed, even if it can't see it now", async () => {
    const t = await ghProject();
    t.github.reportsMissing = true;
    t.github.put("acme/app", { kind: "github-issue", number: 5, title: "Bug", state: "open" });
    const id = await t.start("Fix issue #5", "local");
    await waitFor(() => t.thread(id)!.links.length === 1, "the link");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links[0].title).toBe("Bug");
    // Gone from view (made private, say) after it was seen.
    t.github.remove("acme/app", 5);
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links.map((l) => `${l.ref} ${l.title}`)).toEqual(["acme/app#5 Bug"]);
  });

  it("keeps a short ref with leading zeros addressable after resolving it", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    const first = await t.backend.addLink(id, "#012", "reviewing");
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Fix", state: "open" });
    const resolved = await t.backend.addLink(id, "#012");
    expect(resolved).toMatchObject({ id: first.id, kind: "github-pr", role: "reviewing" });
    expect(await t.backend.findLink(id, "#012")).toEqual(resolved);
  });

  it("skips explicit URLs and falls back to an issue when GitHub is offline", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.github.queries.length = 0;
    expect(await t.backend.addLink(id, "https://github.com/acme/app/issues/1#issuecomment-1")).toMatchObject({ kind: "github-issue" });
    expect(await t.backend.addLink(id, "https://github.com/acme/app/pull/2")).toMatchObject({ kind: "github-pr" });
    expect(t.github.queries).toHaveLength(0);

    t.github.failWith = new Error("offline");
    expect(await t.backend.addLink(id, "#3", "reviewing")).toMatchObject({
      kind: "github-issue", url: "https://github.com/acme/app/issues/3", role: "reviewing",
    });
    expect(t.github.queries.map((q) => q.numbers)).toEqual([[3]]);
  });

  it("fills in the state, title and kind of a thread's GitHub links, one call per repository", async () => {
    const t = await ghProject();
    const id = await t.start("Fix issue #12, see other/lib#3 and acme/app#99", "local");
    await waitFor(() => t.thread(id)!.links.length === 3, "the links");
    // Linked as an issue, since "#12" could be either; GitHub had none of them when the turn ended.
    expect(t.link(id, "acme/app#12")).toMatchObject({ kind: "github-issue", state: null, title: null });
    t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Fix the parser", state: "draft" });
    t.github.put("other/lib", { kind: "github-issue", number: 3, title: "Crash on start", state: "closed" });
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    // GitHub says #12 is a PR, a draft.
    expect(t.link(id, "acme/app#12")).toMatchObject({ kind: "github-pr", url: "https://github.com/acme/app/pull/12", title: "Fix the parser", state: "draft" });
    expect(t.link(id, "other/lib#3")).toMatchObject({ kind: "github-issue", title: "Crash on start", state: "closed" });
    // One GitHub doesn't know is left as it was (this fake doesn't say it isn't found).
    expect(t.link(id, "acme/app#99")).toMatchObject({ state: null, title: null });
    expect(t.github.queries.map((q) => `${q.repo} ${q.numbers.join(",")} ${q.heads.length}`).sort()).toEqual(["acme/app 99,12 0", "other/lib 3 0"]);
    // Every change reaches the UI.
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === id);
    expect(last?.type === "thread-updated" && last.thread.links.find((l) => l.ref === "acme/app#12")?.state).toBe("draft");
    // A closed issue isn't asked about again.
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    expect(t.github.queries.map((q) => `${q.repo} ${q.numbers.join(",")}`)).toEqual(["acme/app 99,12"]);
    t.backend.shutdown();
  });

  it("checks every unsettled thread, skipping settled ones, done links and threads with nothing to ask", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "merged" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const one = await t.start("review PR #1", "local");
    const two = await t.start("review PR #2", "local");
    const plain = await t.start("hello", "local");
    await t.backend.refreshLinks();
    expect(t.link(one, "acme/app#1")?.state).toBe("merged");
    expect(t.link(two, "acme/app#2")?.state).toBe("open");
    t.github.queries.length = 0;
    await t.backend.settleThread(two);
    await t.backend.refreshLinks();
    // #1 is merged, #2's thread is settled, and the third thread has no links (and no branch).
    expect(t.github.queries).toEqual([]);
    expect(t.thread(plain)!.links).toEqual([]);
    t.backend.shutdown();
  });

  it("follows renames and switches for branch PRs, retaining the last branch on detach only for display and lookup", async () => {
    const t = await ghProject();
    const id = await t.start();
    const path = t.thread(id)!.worktreePath!;
    sh(path, "branch", "-m", "test/renamed");
    const first = t.github.openPr("test/renamed", "First");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.branch).toBe("test/renamed");
    expect(t.link(id, `acme/app#${first.number}`)).toMatchObject({ role: "implementing" });

    sh(path, "switch", "-c", "test/next");
    const next = t.github.openPr("test/next", "Next");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.branch).toBe("test/next");
    expect(t.link(id, `acme/app#${next.number}`)).toMatchObject({ role: "implementing" });
    expect(t.link(id, `acme/app#${first.number}`)).toBeDefined();

    sh(path, "switch", "--detach");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.branch).toBe("test/next");
    expect(t.github.queries.at(-1)?.heads).toEqual(["test/next"]);
    await t.backend.deleteThread(id, true);
    expect(sh(t.clone, "branch", "--list", "test/next")).toContain("test/next");
    t.backend.shutdown();
  });

  it("links the PR opened from a thread's branch as implementing, upgrading a reviewing link to it", async () => {
    const t = await ghProject();
    const id = await t.start();
    const branch = t.thread(id)!.branch!;
    // The thread holds a reviewing link to a PR GitHub doesn't have yet, then someone opens it from the branch outside nimis.
    await t.send(id, "review PR #1");
    expect(t.link(id, "acme/app#1")).toMatchObject({ kind: "github-issue", role: "reviewing", source: "auto" });
    const pr = t.github.openPr(branch, "Add retries");
    expect(pr.number).toBe(1);
    await t.backend.refreshLinks(id);
    expect(t.link(id, `acme/app#${pr.number}`)).toMatchObject({ kind: "github-pr", role: "implementing", source: "auto", title: "Add retries", state: "open" });
    expect(t.github.queries.at(-1)).toMatchObject({ repo: "acme/app", heads: [branch] });
    // A second PR from the branch (after closing the first) is linked too, with a linked row.
    t.github.setState("acme/app", pr.number, "closed");
    const next = t.github.openPr(branch, "Add retries, again");
    await t.backend.refreshLinks(id);
    expect(t.link(id, `acme/app#${next.number}`)).toMatchObject({ role: "implementing", state: "open" });
    expect(t.backend.getEvents(id).flatMap((e) => (e.event.kind === "linked" ? [e.event.link.ref] : []))).toContain(`acme/app#${next.number}`);
    // The first one was seen closing, but the second is open, so the thread stays.
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("leaves a removed or user-set link to the branch's PR alone, and with automatic linking off doesn't link it but follows the links there are", async () => {
    const t = await ghProject();
    const id = await t.start();
    const pr = t.github.openPr(t.thread(id)!.branch!, "Add retries");
    await t.backend.updateSettings({ autoLink: false });
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links).toEqual([]);
    expect(t.github.queries.at(-1)?.heads ?? []).toEqual([]);
    await t.backend.updateSettings({ autoLink: true });
    const added = await t.backend.addLink(id, `#${pr.number}`, "reviewing");
    await t.backend.refreshLinks(id);
    // Its facts are filled in, but the role the user gave stays.
    expect(t.link(id, `acme/app#${pr.number}`)).toMatchObject({ kind: "github-pr", role: "reviewing", source: "user", state: "open" });
    t.backend.removeLink(id, added.id);
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.links).toEqual([]);
    // With automatic linking off, links the thread already has are still followed, and settle it.
    await t.backend.updateSettings({ autoLink: false });
    const other = t.github.openPr("elsewhere", "Another");
    await t.backend.addLink(id, `#${other.number}`);
    await t.backend.refreshLinks(id);
    expect(t.link(id, `acme/app#${other.number}`)).toMatchObject({ kind: "github-pr", title: "Another", state: "open" });
    t.github.setState("acme/app", other.number, "merged");
    await t.backend.refreshLinks(id);
    expect(t.settledBy(id)).toEqual([[`acme/app#${other.number} merged`]]);
    t.backend.shutdown();
  });
});
