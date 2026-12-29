import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { makeRepo, sh, tempDir } from "../../test/helpers";
import type { AgentEvent } from "../runner";
import { FakeCodexServer } from "./fakeServer";
import { type AccountLogin, identityOf } from "../accounts";
import type { CodexLaunch } from "./rpc";
import { askCodexSide, OLD_CODEX, sideLaunch } from "./side";
import { installedCodex } from "../../test/sideCodex";

const PROFILE = "side";

/** A server that forks `original` as a side chat needs, with what `over` changes, and answers `text`. */
function server({ userAgent = "nimis/0.177.3 (Mac OS)", fork = {}, config = { mcp_servers: { todo: { command: "x" }, notes: { url: "y" } } } as unknown, text = "It's teal.", cwd = "" }: { userAgent?: string; fork?: Record<string, unknown>; config?: unknown; text?: string | null; cwd?: string } = {}) {
  const s: FakeCodexServer = new FakeCodexServer({
    initialize: () => ({ userAgent }),
    "config/read": () => ({ config }),
    "thread/fork": (p) => ({ thread: { id: "copy", forkedFromId: p.threadId, turns: [] }, cwd, approvalPolicy: "never", activePermissionProfile: { id: p.permissions }, ...fork }),
    "turn/start": () => {
      if (text !== null) setTimeout(() => {
        s.notify("item/completed", { threadId: "copy", item: { type: "agentMessage", id: "m", text } });
        s.notify("turn/completed", { threadId: "copy", turn: { id: "u", status: "completed", error: null } });
      });
      return { turn: { id: "u" } };
    },
  });
  return s;
}

function ask(s: FakeCodexServer, cwd: string, signal = new AbortController().signal) {
  const events: AgentEvent[] = [];
  const track = vi.fn();
  const transport = vi.fn((_cwd: string, _track?: unknown, _launch?: CodexLaunch) => s);
  const done = askCodexSide({ provider: "codex", cwd, sessionId: "original", model: "gpt-6-luna", effort: "low", prompt: "Side question: hi" }, { signal, track, onEvent: (e) => events.push(e) }, transport);
  return { done, events, transport, track };
}

const replies = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "record" && e.event.kind === "reply" ? e.event.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])) : []));

describe("askCodexSide", () => {
  it("asks an unsaved copy, with the profile, no approvals and everything that acts turned off", async () => {
    const cwd = tempDir();
    const s = server({ cwd });
    vi.stubEnv("NIMIS_CODEX", process.execPath);
    onTestFinished(() => void vi.unstubAllEnvs());
    const { done, events, transport, track } = ask(s, cwd);
    await done;
    const { permissions } = s.last("thread/fork") as { permissions: string };
    expect(transport).toHaveBeenCalledWith(cwd, track, await sideLaunch(cwd, permissions, process.execPath), {});
    expect(replies(events)).toEqual(["It's teal."]);
    expect(s.last("thread/fork")).toMatchObject({ threadId: "original", cwd, ephemeral: true, excludeTurns: true, approvalPolicy: "never", model: "gpt-6-luna" });
    const { config } = s.last("thread/fork") as { config: Record<string, unknown> };
    expect(config).toMatchObject({ web_search: "disabled", mcp_servers: { todo: { enabled: false }, notes: { enabled: false } }, ...Object.fromEntries(["apps", "browser_use", "computer_use", "goals", "hooks", "image_generation", "memories", "multi_agent", "multi_agent_v2", "plugins"].map((f) => [`features.${f}`, false])) });
    expect(s.last("turn/start")).toMatchObject({ threadId: "copy", effort: "low", input: [expect.objectContaining({ type: "text", text: "Side question: hi" })] });
    // Either would replace the profile.
    expect(s.last("turn/start")).not.toHaveProperty("sandboxPolicy");
    expect(s.last("thread/fork")).not.toHaveProperty("sandbox");
    expect(s.closed).toBe(true);
  });

  it("keeps the current question alongside plain names from the earlier chat", async () => {
    const cwd = tempDir();
    const s = server({ cwd });
    vi.stubEnv("NIMIS_CODEX", process.execPath);
    onTestFinished(() => void vi.unstubAllEnvs());
    const question = "See $mine";
    await askCodexSide({ provider: "codex", cwd, sessionId: "original", model: null, effort: "low", prompt: "Earlier $docs\n" + question, questionLength: question.length },
      { signal: new AbortController().signal, track: undefined, onEvent: () => {} }, () => s);
    expect(s.last("turn/start")?.input).toMatchObject([{ text: "Earlier $" }, { text: "docs\nSee $mine" }]);
  });

  it("names its profile anew each time, so the repository's config can't add to it", async () => {
    const cwd = tempDir();
    const names = [];
    for (let i = 0; i < 2; i++) {
      const s = server({ cwd });
      await ask(s, cwd).done;
      names.push((s.last("thread/fork") as { permissions: string }).permissions);
    }
    expect(names).toEqual([expect.stringMatching(/^nimis_side_chat_[0-9a-f]{16}$/), expect.stringMatching(/^nimis_side_chat_[0-9a-f]{16}$/)]);
    expect(names[0]).not.toBe(names[1]);
  });

  it.each([
    ["an older Codex", { userAgent: "nimis/0.176.9 (Mac OS)" }],
    ["a server that doesn't say its version", { userAgent: "fake" }],
    ["one that can't say which MCP servers there are", { config: null }],
    ["another profile", { fork: { activePermissionProfile: { id: ":read-only" } } }],
    ["no profile", { fork: { activePermissionProfile: null } }],
    ["approvals", { fork: { approvalPolicy: "on-request" } }],
  ])("asks nothing of %s", async (_name, over) => {
    const cwd = tempDir();
    const s = server({ cwd, ...over });
    await expect(ask(s, cwd).done).rejects.toThrow(OLD_CODEX);
    expect(s.count("turn/start")).toBe(0);
    expect(s.closed).toBe(true);
  });

  it("asks nothing of the thread's own session, or a copy in another folder", async () => {
    const cwd = tempDir();
    for (const fork of [{ thread: { id: "original", forkedFromId: "original" } }, { thread: { id: "copy", forkedFromId: "other" } }, { cwd: "/elsewhere" }]) {
      const s = server({ cwd, fork });
      await expect(ask(s, cwd).done).rejects.toThrow("did not confirm");
      expect(s.count("turn/start")).toBe(0);
    }
  });

  it("refuses the thread's tools and every approval", async () => {
    const cwd = tempDir();
    const s = server({ cwd, text: null });
    const { done } = ask(s, cwd);
    await vi.waitFor(() => expect(s.count("turn/start")).toBe(1));
    const tool = await s.request("item/tool/call", { threadId: "copy", tool: "send_message", arguments: {} }).answer;
    expect(tool.result).toMatchObject({ success: false });
    for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request"]) {
      expect((await s.request(method, { threadId: "copy" }).answer).error).toBeDefined();
    }
    s.notify("turn/completed", { threadId: "copy", turn: { id: "u", status: "completed", error: null } });
    await done;
  });

  it("starts nothing when it's stopped before its server is", async () => {
    const cwd = tempDir();
    const abort = new AbortController();
    const { done, transport } = ask(server({ cwd }), cwd, abort.signal);
    abort.abort();
    await done;
    expect(transport).not.toHaveBeenCalled();
  });

  it("ends its server when it's stopped, and when the server goes away", async () => {
    const cwd = tempDir();
    const abort = new AbortController();
    const s = server({ cwd, text: null });
    const { done } = ask(s, cwd, abort.signal);
    await vi.waitFor(() => expect(s.count("turn/start")).toBe(1));
    abort.abort();
    await expect(done).rejects.toThrow("Stopped.");
    expect(s.closed).toBe(true);
    const gone = server({ cwd, text: null });
    const other = ask(gone, cwd).done;
    other.catch(() => {});
    await vi.waitFor(() => expect(gone.count("turn/start")).toBe(1));
    gone.crash(new Error("It crashed."));
    await expect(other).rejects.toThrow("It crashed.");
  });
});

describe("on an added account", () => {
  const login: AccountLogin = { key: "codex:work", provider: "codex", label: "Work", home: "/accounts/codex-work", identity: identityOf("user-1", "space-1") };
  const run = async (userId: string) => {
    const cwd = tempDir();
    vi.stubEnv("NIMIS_CODEX", process.execPath);
    onTestFinished(() => void vi.unstubAllEnvs());
    const s = new FakeCodexServer({
      initialize: () => ({ userAgent: "nimis/0.180.0 (Mac OS)", codexHome: login.home }),
      "config/read": () => ({ config: { cli_auth_credentials_store: "file" } }),
      "account/read": () => ({ account: { type: "chatgpt", email: "me@example.com" }, requiresOpenaiAuth: true, userId, workspaceRouting: { chatgptAccountId: "space-1" } }),
    });
    const transport = vi.fn((_cwd: string, _track?: unknown, _launch?: CodexLaunch, _env?: unknown) => s);
    // It gets no further than the copy, which this server doesn't make.
    const failed = await askCodexSide({ provider: "codex", cwd, sessionId: "original", model: null, effort: "low", prompt: "hi", account: login, accountsRoot: "/accounts" }, { signal: new AbortController().signal, onEvent: () => {}, track: () => {} }, transport).catch((err: Error) => err.message);
    return { s, failed, launch: transport.mock.calls[0][2]!, env: transport.mock.calls[0][3] };
  };

  it("runs in its folder, which its own commands can't read, nor any other account's", async () => {
    const { s, launch, env } = await run("user-1");
    expect(env).toMatchObject({ CODEX_HOME: login.home });
    expect(launch.args[1]).toContain('"/accounts"="deny"');
    expect(launch.args[1]).not.toContain(login.home);
    expect(s.count("thread/fork")).toBe(1);
    // Asked for the folder it works in, whose settings count too.
    const reads = s.requests.filter((r) => r.method === "config/read").map((r) => (r.params as { cwd?: string }).cwd);
    expect(reads).toEqual([expect.any(String), expect.any(String)]);
  });

  it("asks nothing of whoever else is signed in there", async () => {
    const { s, failed } = await run("user-2");
    expect(failed).toMatch(/Someone else/);
    expect(s.count("thread/fork")).toBe(0);
  });
});

describe("sideLaunch", () => {
  /** An installed Codex at `path`, reached through a link as an install puts on PATH. */
  function install(root: string, path: string) {
    const binary = join(root, path);
    mkdirSync(join(binary, ".."), { recursive: true });
    writeFileSync(binary, "");
    chmodSync(binary, 0o755);
    symlinkSync(binary, join(root, "codex-link"));
    return join(root, "codex-link");
  }

  it("reads only the folder, its Git history and Codex itself, and denies Codex's sign-in", async () => {
    const root = realpathSync(tempDir());
    const repo = makeRepo(join(root, "repo"));
    const worktree = join(root, "tree");
    sh(repo, "worktree", "add", "-q", worktree);
    // Git's settings can include more from elsewhere. A repository's own can't add to what's read.
    writeFileSync(join(root, "gitconfig"), `[include]\n\tpath = ${join(root, "more")}\n[includeIf "hasconfig:remote.*.url:https://example.com/**"]\n\tpath = ${join(root, "work")}\n`);
    writeFileSync(join(root, "work"), "[user]\n\tname = Work\n");
    sh(repo, "remote", "add", "origin", "https://example.com/a.git");
    writeFileSync(join(root, "more"), "[alias]\n\tl = log\n\ts = status\n");
    sh(repo, "config", "include.path", join(root, "theirs"));
    writeFileSync(join(root, "theirs"), "[alias]\n\tm = log\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "gitconfig"));
    onTestFinished(() => void vi.unstubAllEnvs());
    const { binary, args } = (await sideLaunch(worktree, PROFILE, install(root, "app/bin/codex")))!;
    // Its sandbox can't start it through a link.
    expect(binary).toBe(join(root, "app/bin/codex"));
    expect(args.filter((a) => a !== "-c").slice(1)).toEqual([`default_permissions="${PROFILE}"`, "notify=[]"]);
    const profile = args[1]!;
    const mac = process.platform === "darwin";
    expect(profile).toContain(`permissions.${PROFILE}={filesystem={`);
    expect(profile).toContain(`":workspace_roots"={"."="read"}`);
    for (const path of [join(root, "app/bin"), join(repo, ".git"), join(homedir(), ".gitconfig"), join(homedir(), ".config", "git"), join(root, "gitconfig"), join(root, "more"), join(root, "work"), ...(mac ? [join(realpathSync(tmpdir()), "xcrun_db")] : [])]) expect(profile).toContain(`${JSON.stringify(path)}="read"`);
    expect(profile).toMatch(/auth\.json"="deny"/);
    // Which macOS's minimal system files would otherwise let commands write to.
    for (const path of mac ? ["/private/tmp", "/private/var/tmp"] : []) expect(profile).toContain(`"${path}"="deny"`);
    expect(profile).not.toContain(join(root, "theirs"));
    // Codex refuses a profile that names a path twice.
    const named = [...profile.matchAll(/"([^"]+)"="/g)].map((m) => m[1]);
    expect(named).toEqual([...new Set(named)]);
    expect(profile).not.toMatch(/"write"|":root"|network/);
    expect(profile).not.toContain(`${JSON.stringify(homedir())}=`);
  });

  it("finds what else an install needs to run", async () => {
    const npm = realpathSync(tempDir());
    expect((await sideLaunch(npm, PROFILE, install(npm, "lib/node_modules/@openai/codex/bin/codex.js")))!.args[1]).toContain(`${JSON.stringify(join(npm, "lib/node_modules"))}="read"`);
    const standalone = realpathSync(tempDir());
    expect((await sideLaunch(standalone, PROFILE, install(standalone, "packages/standalone/releases/1/bin/codex")))!.args[1]).toContain(`${JSON.stringify(join(standalone, "packages/standalone/releases/1"))}="read"`);
  });
});

// Uses the installed Codex's own sandbox, without a model. CI has no Codex.
describe.skipIf(!installedCodex("side"))("the sandbox Codex makes of it", () => {
  it("reads the folder and its history, and writes nowhere, even the shared temporary folders", async () => {
    const root = realpathSync(tempDir());
    // Codex would take a path like this one for a pattern.
    const repo = makeRepo(join(root, "re[po]"));
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "secret");
    vi.stubEnv("CODEX_HOME", root);
    onTestFinished(() => void vi.unstubAllEnvs());
    const { binary, args } = (await sideLaunch(repo, PROFILE))!;
    const run = (command: string) => new Promise<{ ok: boolean; out: string }>((resolve) =>
      execFile(binary, ["sandbox", ...args, "--", "/bin/sh", "-c", command], { cwd: repo }, (err, stdout) => resolve({ ok: !err, out: stdout })));
    const probe = `nimis-side-${process.pid}`;
    const targets = [join(repo, probe), join(repo, ".git", probe), join(root, probe), join("/tmp", probe), join("/var/tmp", probe), join(homedir(), probe)];
    onTestFinished(() => targets.forEach((path) => rmSync(path, { force: true })));
    const [readme, log, secret, ...writes] = await Promise.all([run("cat README.md"), run("git log --oneline"), run(`cat ${outside}`), ...targets.map((path) => run(`echo x > ${path}`))]);
    expect(readme).toEqual({ ok: true, out: "hi\n" });
    expect(log).toMatchObject({ ok: true, out: expect.stringContaining("Initial commit") });
    expect(secret).toEqual({ ok: false, out: "" });
    expect(targets.filter((path) => existsSync(path))).toEqual([]);
    // On Linux, writes there reach only the sandbox's own empty folders.
    if (process.platform === "darwin") expect(writes.map((w) => w.ok)).toEqual(targets.map(() => false));
  }, 60_000);
});
