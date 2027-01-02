// What Codex is asked before nimis uses a file its agent named. The fake runs the command it's given, without a sandbox.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { PermissionMode } from "@shared/types";
import { makeProject, waitFor } from "../../test/helpers";
import { type AccountLogin, identityOf } from "../accounts";
import { FakeCodexServer } from "./fakeServer";
import { type CodexAccess, readAsCodex } from "./fileAccess";
import { CodexRunner } from "./runner";

const run = ([command, ...args]: string[]) => new Promise((resolve) =>
  execFile(command, args, { maxBuffer: 1e9 }, (err, stdout, stderr) => resolve({ exitCode: err ? 1 : 0, stdout, stderr })));
const hook = (more = {}) => ({ eventName: "preToolUse", matcher: "Bash", enabled: true, trustStatus: "trusted", ...more });

function folder() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "nimis-codex-read-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup({ hooks = [] as object[], requirements = null as unknown, listed = undefined as unknown } = {}) {
  const request = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
    if (method === "configRequirements/read") return { requirements };
    if (method === "hooks/list") return listed ?? { data: [{ hooks, errors: [] }] };
    return run((params as { command: string[] }).command);
  });
  const dir = folder();
  writeFileSync(join(dir, "a b.png"), "contents");
  const read = (path = join(dir, "a b.png"), over: Partial<CodexAccess> = {}, max = 100) =>
    readAsCodex({ request } as never, { threadId: "c", cwd: dir, sandboxPolicy: { type: "readOnly" }, hidden: {}, ...over }, path, max);
  return { dir, request, read };
}
const text = (data: string | null) => data && Buffer.from(data, "base64").toString();

it("reads the file with a command in the turn's sandbox", async () => {
  const t = setup();
  expect(text(await t.read())).toBe("contents");
  expect(t.request).toHaveBeenLastCalledWith("command/exec", expect.objectContaining({ cwd: t.dir, sandboxPolicy: { type: "readOnly" } }));
  expect(t.request).toHaveBeenCalledWith("hooks/list", { threadId: "c" });
  // Room for all of it as base64.
  expect((t.request.mock.calls.at(-1)![1] as { outputBytesCap: number }).outputBytesCap).toBeGreaterThan(Math.ceil(100 / 3) * 4);
  expect(text(await t.read(undefined, {}, 4))).toBe("cont");
  expect(await t.read(join(t.dir, "gone.png"))).toBeNull();
  // Long enough that some systems break the base64 into lines.
  writeFileSync(join(t.dir, "long.png"), "x".repeat(5000));
  expect(text(await t.read(join(t.dir, "long.png"), {}, 9000))).toHaveLength(5000);
});

it("can't tell when a hook could stop the agent's commands, or an administrator set rules", async () => {
  for (const no of [{ hooks: [hook()] }, { hooks: [hook({ matcher: null })] }, { hooks: [hook({ matcher: "^view_" })] }, { hooks: [hook({ matcher: "(" })] }, { hooks: [hook({ trustStatus: "managed" })] }, { requirements: {} }, { requirements: undefined }, { listed: {} }, { listed: { data: [{ hooks: [], errors: [{ message: "bad" }] }] } }]) {
    const t = setup(no);
    if ("requirements" in no && no.requirements === undefined) t.request.mockImplementation(async () => ({ data: [] }));
    expect(await t.read(), JSON.stringify(no)).toBeNull();
    expect(t.request).not.toHaveBeenCalledWith("command/exec", expect.anything());
  }
  for (const matcher of ["Bash", "shell", "shell_command", "local_shell", "exec_command", "unified_exec", "view_image"]) expect(await setup({ hooks: [hook({ matcher })] }).read(), matcher).toBeNull();
  const harmless = [hook({ matcher: "apply_patch|Edit" }), hook({ matcher: "mcp__.*" }), hook({ enabled: false }), hook({ trustStatus: "untrusted" }), hook({ trustStatus: "modified" }), hook({ async: true }), hook({ eventName: "postToolUse" })];
  expect(text(await setup({ hooks: harmless }).read())).toBe("contents");
});

it("keeps to what the turn's profile hides, by any name, where the most specific folder wins", async () => {
  const t = setup();
  for (const d of ["accounts/mine", "accounts/other"]) mkdirSync(join(t.dir, d), { recursive: true });
  const at = (path: string) => join(t.dir, path);
  for (const f of ["accounts/other/a.png", "accounts/mine/a.png", "accounts/mine/auth.json", "accounts-2.png"]) writeFileSync(at(f), "x");
  symlinkSync(at("accounts/other"), at("way"));
  const hidden = { [at("accounts")]: "deny", [at("accounts/mine")]: "read", [at("accounts/mine/auth.json")]: "deny" } as const;
  const may = async (path: string) => (await t.read(at(path), { hidden })) !== null;
  // A Mac's folders go by any case.
  if (process.platform === "darwin") expect(await may("ACCOUNTS/other/a.png")).toBe(false);
  expect(await Promise.all(["accounts/other/a.png", "way/a.png", "accounts/mine/auth.json", "accounts/mine/a.png", "accounts-2.png"].map(may))).toEqual([false, false, false, true, true]);
});

it("goes by the mode of the turn that's running", async () => {
  let turnsStarted = 0;
  const server = new FakeCodexServer({
    "turn/start": () => ({ turn: { id: `turn-${++turnsStarted}`, status: "inProgress" } }),
    "configRequirements/read": () => ({ requirements: null }), "hooks/list": () => ({ data: [{ hooks: [], errors: [] }] }),
    "command/exec": (p) => run(p.command as string[]),
  });
  const t = await makeProject({ backend: { findAgent: () => "/opt/codex" }, runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []) });
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const path = join(folder(), "a.png");
  writeFileSync(path, "x");
  const policy = async (permissionMode: PermissionMode) => {
    const turns = server.count("turn/start");
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "go", workspace: "local", provider: "codex", permissionMode });
    await waitFor(() => server.count("turn/start") > turns, "a turn");
    expect(text(await t.backend.readAsAgent(id, path, 9))).toBe("x");
    return { id, type: (server.last("command/exec")!.sandboxPolicy as { type: string }).type };
  };
  expect((await policy("bypassPermissions")).type).toBe("dangerFullAccess");
  const auto = await policy("auto");
  expect(auto.type).toBe("workspaceWrite");
  // The running turn keeps its sandbox.
  await t.backend.setPermissionMode(auto.id, "plan");
  await t.backend.readAsAgent(auto.id, path, 9);
  expect(server.last("command/exec")!.sandboxPolicy).toMatchObject({ type: "workspaceWrite" });
  // Once it's over, the mode chosen since counts.
  const at = { threadId: "codex-thread", turnId: `turn-${turnsStarted}` };
  server.notify("turn/started", { ...at, turn: { id: at.turnId } });
  server.notify("item/started", { ...at, item: { type: "userMessage", id: "m", clientId: server.last("turn/start")!.clientUserMessageId } });
  server.notify("turn/completed", { threadId: "codex-thread", turn: { id: at.turnId, status: "completed" } });
  await waitFor(() => t.statusOf(auto.id) === "idle", "the end of the turn");
  await t.backend.readAsAgent(auto.id, path, 9);
  expect(server.last("command/exec")!.sandboxPolicy).toMatchObject({ type: "readOnly" });
  const plan = await policy("plan");
  expect(plan.type).toBe("readOnly");
  // Its profile hides every added account, which the plain sandbox wouldn't.
  const asked = server.count("command/exec");
  const accounts = join(t.dir, "accounts");
  mkdirSync(accounts, { recursive: true });
  writeFileSync(join(accounts, "a.png"), "x");
  expect(await t.backend.readAsAgent(plan.id, join(accounts, "a.png"), 9)).toBeNull();
  expect(server.count("command/exec")).toBe(asked);
  server.handle("hooks/list", () => { throw new Error("unknown method"); });
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(t.backend.readAsAgent(plan.id, path, 9)).rejects.toThrow("unknown method");
  expect(warned).toHaveBeenCalledWith(expect.stringContaining("unknown method"));
  expect(await t.backend.readAsAgent("nobody", path, 9)).toBeNull();
});

it("leaves an added account's agent its own folder in Plan, except its sign-in", async () => {
  const dir = folder();
  const home = join(dir, "accounts", "mine");
  mkdirSync(home, { recursive: true });
  for (const f of ["a.png", "auth.json"]) writeFileSync(join(home, f), "x");
  const server = new FakeCodexServer({
    initialize: () => ({ userAgent: "nimis/0.180.0 (fake)", codexHome: home }),
    "config/read": () => ({ config: { cli_auth_credentials_store: "file" } }),
    "account/read": () => ({ account: { type: "chatgpt", email: "me@example.com" }, requiresOpenaiAuth: true, userId: "user-1", workspaceRouting: { chatgptAccountId: "space-1" } }),
    "configRequirements/read": () => ({ requirements: null }), "hooks/list": () => ({ data: [{ hooks: [], errors: [] }] }),
    "command/exec": (p) => run(p.command as string[]),
  });
  const account: AccountLogin = { key: "codex:mine", provider: "codex", label: "Mine", home, identity: identityOf("user-1", "space-1") };
  const t = await makeProject({ backend: { findAgent: () => "/opt/codex" }, runner: (th, hooks) => new CodexRunner(th, { ...hooks, account, accountsRoot: join(dir, "accounts") }, () => server, async () => []) });
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "go", workspace: "local", provider: "codex", permissionMode: "plan" });
  await waitFor(() => server.count("turn/start") > 0, "a turn");
  expect(text(await t.backend.readAsAgent(id, join(home, "a.png"), 9))).toBe("x");
  expect(await t.backend.readAsAgent(id, join(home, "auth.json"), 9)).toBeNull();
});
