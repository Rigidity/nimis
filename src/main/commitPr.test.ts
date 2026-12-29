import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FakeGitHub } from "../sandbox/fakeGitHub";
import { FakeTitler } from "../sandbox/fakeTitler";
import { commit, isAlive, makeBackend, makeClone, sh, tempDir, waitFor, waitForPid } from "../test/helpers";
import { branchState, commitAll, parseCommitPrReply } from "./commitPr";
import type { Calibration } from "./usage";

/** A backend whose project is a clone of a local bare `origin`, with a fake GitHub and a fake utility model. */
async function setup(prompt = "add a greeting", workspace: "worktree" | "local" = "worktree") {
  const dir = tempDir();
  const repo = makeClone(dir);
  const github = new FakeGitHub();
  const titler = new FakeTitler({ timeScale: 0.02, costUsd: 0.5, headlines: true });
  const t = await makeBackend(dir, { github, titler });
  const project = await t.backend.addProject(repo.clone);
  const thread = await t.backend.createThread({ projectId: project.id, prompt, workspace });
  await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
  const cwd = t.thread(thread.id)!.cwd;
  const branch = t.thread(thread.id)!.branch!;
  const remoteHead = (ref: string) => {
    try {
      return sh(repo.origin, "rev-parse", "--verify", "--quiet", ref);
    } catch {
      return null;
    }
  };
  return { ...t, ...repo, dir, github, titler, id: thread.id, cwd, branch, remoteHead };
}

const hook = (clone: string, name: string, script: string) => {
  const path = join(clone, ".git", "hooks", name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
};

describe("Commit & PR", () => {
  it("has its text written on the thread's own account", async () => {
    const t = await setup();
    const work = t.backend.addAccount("claude", "Work");
    await t.backend.checkAccount(work);
    const thread = await t.backend.createThread({ projectId: t.backend.listProjects()[0].id, prompt: "quiet add a fern", workspace: "worktree", provider: "claude", account: work });
    await waitFor(() => t.statusOf(thread.id) === "idle" && !t.backend.titlingThreads().length, "the turn and naming");
    writeFileSync(join(t.thread(thread.id)!.cwd, "fern.txt"), "green\n");
    const complete = vi.spyOn(t.titler, "complete");
    expect((await t.backend.draftCommitPr(thread.id)).note).toBeNull();
    expect(complete.mock.calls.map(([, , , model]) => model.login?.key)).toEqual([work]);
    // Turned off, it writes no more.
    complete.mockImplementationOnce((_system, _input, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      t.backend.updateAccount(work, { off: true });
    }));
    expect((await t.backend.draftCommitPr(thread.id)).note).toContain("its account was stopped");
  });

  it("writes the text from the thread, the template and the user's instructions, then commits, pushes and opens a linked PR", async () => {
    const t = await setup();
    await t.backend.updateSettings({ commitInstructions: "Use Conventional Commits." });
    writeFileSync(join(t.cwd, "greeting.txt"), "hello\n");
    mkdirSync(join(t.cwd, ".github"));
    writeFileSync(join(t.cwd, ".github", "pull_request_template.md"), "## Testing\n");

    await waitFor(() => !t.backend.titlingThreads().length, "naming to finish");
    const counted = () => t.store.getValue<Calibration>("planUsageCalibration")!.five_hour.cost;
    const before = counted();
    const draft = await t.backend.draftCommitPr(t.id);
    expect(counted() - before).toBeCloseTo(0.5);
    expect(draft).toMatchObject({ branch: t.branch, base: "main", uncommitted: 2, unpushed: 0, pr: null, note: null });
    expect(draft.commitMessage).toBe("Add a greeting");
    expect(draft.body).toContain("## Testing");
    const input = t.titler.commitPrRequests[0];
    expect(input).toContain("<first_message>\nadd a greeting");
    expect(input).toContain("greeting.txt");
    expect(input).toContain("<pr_template>\n## Testing");
    expect(input).toContain("<writing_instructions>\nUse Conventional Commits.");

    const result = await t.backend.commitAndPr(t.id, { commitMessage: "Add a greeting file", title: "Add a greeting", body: "Adds it.", draft: false });
    const head = sh(t.cwd, "rev-parse", "HEAD");
    expect(result.commit).toBe(head);
    expect(sh(t.cwd, "log", "-1", "--format=%B")).toBe("Add a greeting file");
    expect(sh(t.cwd, "status", "--porcelain")).toBe("");
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBe(head);
    expect(t.github.createdPrs).toEqual([{ head: t.branch, base: "main", title: "Add a greeting", body: "Adds it.", draft: false }]);
    expect(result.pr).toEqual({ url: "https://github.com/octo/demo/pull/1", number: 1, created: true });
    expect(t.thread(t.id)!.links).toContainEqual(expect.objectContaining({ kind: "github-pr", ref: "octo/demo#1", role: "implementing", state: "open" }));

    // With a PR already open, the next round only commits and pushes.
    writeFileSync(join(t.cwd, "greeting.txt"), "hello again\n");
    const next = await t.backend.draftCommitPr(t.id);
    expect(next).toMatchObject({ uncommitted: 1, unpushed: 0, pr: { number: 1, url: "https://github.com/octo/demo/pull/1" } });
    const pushed = await t.backend.commitAndPr(t.id, { commitMessage: "Say it again", title: "", body: "", draft: false });
    expect(pushed.pr).toMatchObject({ number: 1, created: false });
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBe(sh(t.cwd, "rev-parse", "HEAD"));
    expect(t.github.createdPrs).toHaveLength(1);
    await expect(t.backend.draftCommitPr(t.id)).rejects.toThrow(/Nothing to commit or push/);
  });

  it("says whether the files have changed since, and doesn't take committing them for a change", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "a.txt"), "a\n");
    const changes = async () => (await t.backend.draftCommitPr(t.id, false)).changes;
    const first = await changes();
    expect(first).toBeTruthy();
    expect(await changes()).toBe(first);
    expect(sh(t.cwd, "status", "--porcelain")).toBe("?? a.txt");
    // The same file, listed the same way by git status.
    writeFileSync(join(t.cwd, "a.txt"), "b\n");
    const second = await changes();
    expect(second).not.toBe(first);
    sh(t.cwd, "add", ".");
    sh(t.cwd, "commit", "-qm", "Add a");
    expect(await changes()).toBe(second);
  });

  it("opens a draft when asked", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "a.txt"), "a\n");
    await t.backend.commitAndPr(t.id, { commitMessage: "Add a", title: "Add a", body: "", draft: true });
    expect(t.github.createdPrs[0].draft).toBe(true);
    expect(t.thread(t.id)!.links).toContainEqual(expect.objectContaining({ ref: "octo/demo#1", state: "draft" }));
  });

  it("refuses a detached HEAD, the default branch and a branch with nothing to do", async () => {
    const t = await setup();
    await expect(t.backend.draftCommitPr(t.id)).rejects.toThrow(/has no changes since main/);
    sh(t.cwd, "checkout", "-q", "--detach");
    await expect(t.backend.draftCommitPr(t.id)).rejects.toThrow(/detached HEAD/);
    await expect(t.backend.commitAndPr(t.id, { commitMessage: "x", title: "x", body: "", draft: false })).rejects.toThrow(/detached HEAD/);

    const local = await setup("work on main", "local");
    writeFileSync(join(local.cwd, "b.txt"), "b\n");
    await expect(local.backend.draftCommitPr(local.id)).rejects.toThrow(/default branch/);
    await expect(local.backend.commitAndPr(local.id, { commitMessage: "x", title: "x", body: "", draft: false })).rejects.toThrow(/default branch/);
    expect(local.remoteHead("refs/heads/main")).toBe(sh(local.cwd, "rev-parse", "origin/main"));
    expect(sh(local.cwd, "status", "--porcelain")).toBe("?? b.txt");
  });

  it.each(["merge", "cherry-pick"])("refuses unresolved conflicts from a %s until they're resolved and staged", async (how) => {
    const t = await setup();
    commit(t.clone, "README.md", "theirs\n");
    commit(t.clone, "other.txt", "theirs\n");
    sh(t.clone, "push", "-q", "origin", "main");
    commit(t.cwd, "other.txt", "ours\n");
    commit(t.cwd, "README.md", "ours\n");
    const before = sh(t.cwd, "rev-parse", "HEAD");
    expect(() => sh(t.cwd, how, how === "merge" ? "origin/main" : "origin/main~1")).toThrow();

    const message = how === "merge" ? /Unresolved conflicts in README\.md and 1 more file\. .*git add/ : /Unresolved conflicts in README\.md\. .*git add/;
    const request = { commitMessage: "Merge main", title: "Add a greeting", body: "", draft: false };
    await expect(t.backend.draftCommitPr(t.id)).rejects.toThrow(message);
    await expect(t.backend.commitAndPr(t.id, request)).rejects.toThrow(message);
    expect(sh(t.cwd, "rev-parse", "HEAD")).toBe(before);
    expect(sh(t.cwd, "status", "--porcelain")).toContain("UU README.md");
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBeNull();
    expect(t.github.createdPrs).toEqual([]);

    // Resolving and staging is enough: finishing the merge is what the commit does.
    writeFileSync(join(t.cwd, "README.md"), "both\n");
    writeFileSync(join(t.cwd, "other.txt"), "both\n");
    sh(t.cwd, "add", "README.md", "other.txt");
    const { commit: head } = await t.backend.commitAndPr(t.id, request);
    expect(sh(t.cwd, "show", "HEAD:README.md")).toBe("both");
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBe(head);
  });

  it("reports a failing hook that exits before git reads the message", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "c.txt"), "c\n");
    hook(t.clone, "pre-commit", 'echo "lint failed" >&2; exit 1');
    // Far more than a pipe holds, so writing it fails once git has exited without reading it.
    const request = { commitMessage: "Add c\n\n" + "x".repeat(1_000_000), title: "Add c", body: "", draft: false };
    await expect(t.backend.commitAndPr(t.id, request)).rejects.toThrow(/The commit failed\.[\s\S]*lint failed/);
  });

  it("finishes once git has, even if a hook leaves something running that holds git's output open", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "c.txt"), "c\n");
    const pidFile = join(t.dir, "left.pid");
    hook(t.clone, "post-commit", `sleep 60 &\necho $! > "${pidFile}"`);
    const started = Date.now();
    const result = await t.backend.commitAndPr(t.id, { commitMessage: "Add c", title: "Add c", body: "", draft: false });
    const left = await waitForPid(pidFile);
    try {
      expect(result).toMatchObject({ commit: sh(t.cwd, "rev-parse", "HEAD"), pr: { created: true } });
      expect(Date.now() - started).toBeLessThan(30_000);
      // It's the hook's to run on, like a watcher it started.
      expect(isAlive(left)).toBe(true);
    } finally {
      process.kill(left, "SIGKILL");
    }
  });

  it("stops a hook that hangs, with what it started, at the time limit", async () => {
    const { clone } = makeClone(tempDir());
    writeFileSync(join(clone, "c.txt"), "c\n");
    const pidFile = join(clone, ".git", "hung.pid");
    hook(clone, "pre-commit", `sleep 60 &\necho $! > "${pidFile}"\nwait`);
    await expect(commitAll(clone, "Add c", 5000)).rejects.toThrow(/The commit failed\.[\s\S]*Stopped after/);
    const hung = await waitForPid(pidFile);
    await waitFor(() => !isAlive(hung), "the hung hook stopped");
  });

  it("shows a failing hook's output, keeps what got through and picks up from there", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "c.txt"), "c\n");
    hook(t.clone, "pre-commit", 'echo "lint: c.txt is badly formatted" >&2; exit 1');
    const request = { commitMessage: "Add c", title: "Add c", body: "", draft: false };
    await expect(t.backend.commitAndPr(t.id, request)).rejects.toThrow(/The commit failed\.[\s\S]*lint: c\.txt is badly formatted/);
    expect(sh(t.cwd, "rev-list", "--count", "origin/main..HEAD")).toBe("0");

    hook(t.clone, "pre-commit", "exit 0");
    hook(t.clone, "pre-push", 'echo "tests failed" >&2; exit 1');
    const error = await t.backend.commitAndPr(t.id, request).catch((err: Error) => err);
    const commit = sh(t.cwd, "rev-parse", "HEAD");
    expect(String(error)).toMatch(new RegExp(`Committed ${commit.slice(0, 7)}, but pushing ${t.branch} failed\\.[\\s\\S]*tests failed`));
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBeNull();
    expect(t.github.createdPrs).toHaveLength(0);

    hook(t.clone, "pre-push", "exit 0");
    // The dialog re-reads where the branch stands after a failure, without asking the model again.
    const calls = t.titler.commitPrRequests.length;
    expect(await t.backend.draftCommitPr(t.id, false)).toMatchObject({ uncommitted: 0, unpushed: 1, pr: null, note: null });
    expect(t.titler.commitPrRequests).toHaveLength(calls);
    const result = await t.backend.commitAndPr(t.id, request);
    expect(result).toMatchObject({ commit: null, pr: { created: true } });
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBe(commit);
  });

  it("never forces a push the remote would refuse", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "d.txt"), "d\n");
    await t.backend.commitAndPr(t.id, { commitMessage: "Add d", title: "Add d", body: "", draft: false });
    const published = sh(t.cwd, "rev-parse", "HEAD");
    sh(t.cwd, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(t.cwd, "e.txt"), "e\n");
    await expect(t.backend.commitAndPr(t.id, { commitMessage: "Add e", title: "", body: "", draft: false })).rejects.toThrow(/but pushing .* failed[\s\S]*rejected/);
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBe(published);
  });

  it("starts from the thread's title when the utility model fails, and reports a failed gh with its output", async () => {
    const t = await setup("nocommitmodel please");
    writeFileSync(join(t.cwd, "f.txt"), "f\n");
    const draft = await t.backend.draftCommitPr(t.id);
    const title = t.thread(t.id)!.title;
    expect(draft).toMatchObject({ commitMessage: title, title, body: "" });
    expect(draft.note).toMatch(/couldn't write these/);

    t.github.createFailsWith = new Error("GraphQL: No commits between main and the branch");
    await expect(t.backend.commitAndPr(t.id, { commitMessage: "Add f", title: "Add f", body: "", draft: false })).rejects.toThrow(
      /Committed \w{7} and pushed .*, but opening its PR failed\.[\s\S]*No commits between/,
    );
    expect(t.thread(t.id)!.links.filter((l) => l.kind === "github-pr")).toEqual([]);
  });
});

describe("Commit & PR safeguards", () => {
  it("lists the files it will commit, and pushes alone to a PR that's already open", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "g.txt"), "g\n");
    writeFileSync(join(t.cwd, "README.md"), "changed\n");
    expect((await t.backend.draftCommitPr(t.id)).files).toEqual([" M README.md", "?? g.txt"]);
    await t.backend.commitAndPr(t.id, { commitMessage: "Add g", title: "Add g", body: "", draft: false });
    sh(t.cwd, "commit", "-q", "--allow-empty", "-m", "Committed by the agent");
    // Nothing to write for a push alone, so the model isn't asked.
    const calls = t.titler.commitPrRequests.length;
    expect(await t.backend.draftCommitPr(t.id)).toMatchObject({ uncommitted: 0, unpushed: 1, files: [], pr: { number: 1 }, note: null });
    expect(t.titler.commitPrRequests).toHaveLength(calls);
    const result = await t.backend.commitAndPr(t.id, { commitMessage: "", title: "", body: "", draft: false });
    expect(result).toEqual({ commit: null, pr: { url: "https://github.com/octo/demo/pull/1", number: 1, created: false } });
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBe(sh(t.cwd, "rev-parse", "HEAD"));
  });

  it("does nothing when gh can't say whether the branch has a PR, or the PR has no title", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "h.txt"), "h\n");
    t.github.failWith = new Error("gh: HTTP 502");
    const request = { commitMessage: "Add h", title: "Add h", body: "", draft: false };
    await expect(t.backend.draftCommitPr(t.id)).rejects.toThrow(/Couldn't check whether .* already has a PR\.[\s\S]*HTTP 502/);
    await expect(t.backend.commitAndPr(t.id, request)).rejects.toThrow(/Couldn't check whether/);
    t.github.failWith = null;
    await expect(t.backend.commitAndPr(t.id, { ...request, title: " " })).rejects.toThrow(/Write a PR title/);
    expect(sh(t.cwd, "status", "--porcelain")).toBe("?? h.txt");
    expect(t.remoteHead(`refs/heads/${t.branch}`)).toBeNull();
  });

  it("links the PR gh opened even when gh then failed", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "i.txt"), "i\n");
    t.github.createPr = async (_cwd, pr) => {
      t.github.put("octo/demo", { kind: "github-pr", number: 7, title: pr.title, state: "open", head: pr.head });
      throw new Error("gh: timed out");
    };
    const result = await t.backend.commitAndPr(t.id, { commitMessage: "Add i", title: "Add i", body: "", draft: false });
    expect(result.pr).toEqual({ url: "https://github.com/octo/demo/pull/7", number: 7, created: true });
    expect(t.thread(t.id)!.links).toContainEqual(expect.objectContaining({ ref: "octo/demo#7", role: "implementing" }));
  });

  it("links a PR gh printed no URL for, and a branch's PR opened elsewhere when pushing to it", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "k.txt"), "k\n");
    t.github.createPr = async (_cwd, pr) => {
      t.github.put("octo/demo", { kind: "github-pr", number: 8, title: pr.title, state: "open", head: pr.head });
      return "Warning: 1 uncommitted change";
    };
    expect((await t.backend.commitAndPr(t.id, { commitMessage: "Add k", title: "Add k", body: "", draft: false })).pr).toMatchObject({ number: 8, created: true });
    expect(t.thread(t.id)!.links).toContainEqual(expect.objectContaining({ ref: "octo/demo#8", role: "implementing" }));

    const other = await setup();
    other.github.put("octo/demo", { kind: "github-pr", number: 5, title: "Opened on GitHub", state: "open", head: other.branch });
    writeFileSync(join(other.cwd, "l.txt"), "l\n");
    expect((await other.backend.commitAndPr(other.id, { commitMessage: "Add l", title: "", body: "", draft: false })).pr).toMatchObject({ number: 5, created: false });
    expect(other.thread(other.id)!.links).toContainEqual(expect.objectContaining({ ref: "octo/demo#5", role: "implementing" }));
  });

  it("refuses a branch tracking another name, and knows a GitHub remote's owner", async () => {
    const t = await setup();
    writeFileSync(join(t.cwd, "j.txt"), "j\n");
    sh(t.cwd, "push", "-q", "origin", "HEAD:refs/heads/elsewhere");
    sh(t.cwd, "branch", "-q", "--set-upstream-to=origin/elsewhere");
    await expect(t.backend.commitAndPr(t.id, { commitMessage: "Add j", title: "Add j", body: "", draft: false })).rejects.toThrow(/tracks origin\/elsewhere, not origin\/test\/add-a-greeting/);
    expect(sh(t.cwd, "status", "--porcelain")).toBe("?? j.txt");
    // Tracking the default branch is fine: it's where the branch started.
    sh(t.cwd, "branch", "-q", "--set-upstream-to=origin/main");
    expect(await branchState(t.cwd)).toMatchObject({ uncommitted: 1 });
    sh(t.cwd, "branch", "-q", "--unset-upstream");
    // Only read: tests can't reach github.com (GIT_ALLOW_PROTOCOL=file).
    sh(t.clone, "remote", "set-url", "origin", "https://github.com/alice/demo.git");
    expect(await branchState(t.cwd)).toMatchObject({ owner: "alice", remote: "origin", base: "main" });
  });

  it("checks the writing instructions", async () => {
    const t = await setup();
    await expect(t.backend.updateSettings({ commitInstructions: "x".repeat(4001) })).rejects.toThrow(/4000 characters/);
    await expect(t.backend.updateSettings({ commitInstructions: 5 as unknown as string })).rejects.toThrow(/4000 characters/);
    await t.backend.updateSettings({ commitInstructions: "x".repeat(4000) });
    expect(t.backend.getSettings().commitInstructions).toHaveLength(4000);
  });
});

describe("parseCommitPrReply", () => {
  it("reads each part, and leaves out what's missing", () => {
    expect(parseCommitPrReply("<commit>\nFix it\n\nBecause.\n</commit>\n<title>Fix it\nextra</title>\n<body>\n- one\n</body>")).toEqual({
      commitMessage: "Fix it\n\nBecause.",
      title: "Fix it",
      body: "- one",
    });
    expect(parseCommitPrReply("Sure! Here you go.")).toEqual({ commitMessage: "", title: "", body: "" });
  });
});
