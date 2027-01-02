import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { hasHooksModule, readAsClaude, wholeDisk } from "./fileAccess";

const hook = (matcher: string, more = {}) => ({ event: "PreToolUse", matcher, ...more });
const file = (contents: string) => ({ contents, absPath: "/x", encoding: "base64" });

/** A session that answers as Claude Code did when asked: about files in its folders, and what the helper then says. */
function setup({ inside = null as unknown, outside = file("outside") as unknown, hooks = [] as object[], blocked = false as boolean | undefined, rules = [] as object[], known = undefined as object[] | undefined, state = {}, policy = {} as object | undefined, mode = "bypassPermissions" as string | null, codedHooks = false as boolean | null, asAgent = false as boolean | null } = {}) {
  const live = {
    readFile: vi.fn(async () => inside), getHooksListing: vi.fn(async () => ({ hooks, policy })),
    listPermissionRules: vi.fn(async () => ({ state: { rules, originalCwd: "/repo/worktree", ...state } })),
    getSettings: vi.fn(async () => ({ applied: { outsideFileToolReadsBlocked: blocked } })),
  };
  const helper = { readFile: vi.fn(async () => outside), listPermissionRules: vi.fn(async () => ({ state: { rules: known ?? rules } })), close: vi.fn() };
  const whole = vi.fn((_cwd: string) => helper as unknown as Query);
  const said = { mode, codedHooks, asAgent };
  return { live, helper, whole, said, read: () => readAsClaude(live as unknown as Query, said, "/out/a.png", 9, whole) };
}
const rule = (text: string, behavior = "deny", source = "userSettings", more = {}) => ({ behavior, source, rule: text, ...more });

it("takes the session's own answer, in any mode", async () => {
  for (const mode of ["auto", "plan", "bypassPermissions", null]) {
    const t = setup({ inside: file("inside"), mode });
    expect(await t.read()).toBe("inside");
    expect(t.live.readFile).toHaveBeenCalledWith("/out/a.png", { encoding: "base64", maxBytes: 9 });
    expect(t.whole).not.toHaveBeenCalled();
  }
});

it("looks outside the session's folders only in bypass, by the user's rules", async () => {
  const t = setup();
  expect(await t.read()).toBe("outside");
  expect(t.helper.close).toHaveBeenCalledOnce();
  const denied = setup({ outside: null });
  expect(await denied.read()).toBeNull();
  expect(denied.helper.close).toHaveBeenCalledOnce();
  for (const no of [{ mode: "auto" }, { mode: "plan" }, { mode: null }, { blocked: true }, { blocked: null as never }]) {
    const other = setup(no);
    expect(await other.read(), JSON.stringify(no)).toBeNull();
    expect(other.whole).not.toHaveBeenCalled();
  }
});

it("drops what the helper read if the session left bypass meanwhile, and closes it if it fails", async () => {
  const t = setup();
  t.helper.readFile.mockImplementation(async () => (t.said.mode = "auto", file("outside")));
  expect(await t.read()).toBeNull();
  const failing = setup();
  failing.helper.readFile.mockRejectedValue(new Error("gone"));
  await expect(failing.read()).rejects.toThrow("gone");
  expect(failing.helper.close).toHaveBeenCalledOnce();
});

it("can't tell when a hook could stop a Read", async () => {
  const read = (hooks: object[]) => setup({ inside: file("inside"), hooks }).read();
  for (const h of [hook(""), hook("*"), hook("Read"), hook("Bash|Read"), hook("Edit, Read"), hook("Re.*"), hook("^(Read|Grep)$"), hook("("), hook("Read", { condition: "Read(./a)" })])
    expect(await read([h]), h.matcher).toBeNull();
  const harmless = [hook("Bash"), hook("ReadMcpResource"), hook("^mcp__"), hook("Read", { disabled: true }), hook("", { runsInBackground: true }), { event: "PostToolUse", matcher: "" }];
  expect(await read(harmless)).toBe("inside");
});

it("goes by rules about the whole tool, which Claude Code's answer leaves out", async () => {
  const read = (rules: object[], state = {}) => setup({ inside: file("inside"), rules, state }).read();
  for (const r of [rule("Read"), rule("Read", "ask"), rule("*"), rule("R*"), rule("*d", "ask", "session")]) expect(await read([r]), JSON.stringify(r)).toBeNull();
  expect(await read([rule("Read", "allow"), rule("Read", "deny", "userSettings", { notInEffect: true }), rule("Read(./a/**)"), rule("Read(./a/**)", "deny", "session"), rule("Bash"), rule("Bash(Read *)"), rule("mcp__x__*"), rule("ReadMcpResource"), rule("Rea.")])).toBe("inside");
  // Some were left out of the list.
  expect(await read([], { withheld: true })).toBeNull();
});

it("asks a helper only in the folder the session's rules go by, with all of them", async () => {
  const rules = [rule("Read(/secret/**)", "deny", "projectSettings"), rule("Read(//b/**)", "ask")];
  const t = setup({ rules, known: [...rules, rule("Bash")] });
  expect(await t.read()).toBe("outside");
  expect(t.whole).toHaveBeenCalledWith("/repo/worktree");
  for (const known of [[], rules.slice(1), [{ ...rules[0], source: "session" }, rules[1]]]) {
    const other = setup({ rules, known });
    expect(await other.read(), JSON.stringify(known)).toBeNull();
    expect(other.helper.readFile).not.toHaveBeenCalled();
    expect(other.helper.close).toHaveBeenCalled();
  }
});

it("can't tell with a plugin whose hooks are code, or before the session has named its plugins", async () => {
  for (const codedHooks of [true, null]) expect(await setup({ inside: file("inside"), codedHooks }).read(), String(codedHooks)).toBeNull();
});

it("finds a plugin's hooks written as code, which the listing leaves out", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimis-plugins-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = (name: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name, file)), { recursive: true });
      writeFileSync(join(dir, name, file), text);
    }
    return { path: join(dir, name) };
  };
  const manifest = ".claude-plugin/plugin.json";
  const modules = '{"modules":["./mod.ts"]}';
  for (const p of [
    plugin("usual", { "hooks/hooks.json": modules }), plugin("inline", { [manifest]: `{"hooks":${modules}}` }),
    plugin("elsewhere", { [manifest]: '{"hooks":["./other.json"]}', "other.json": modules }), plugin("broken", { [manifest]: "{" }),
    // Gone, so it can't be told.
    { path: join(dir, "gone") },
  ]) expect(hasHooksModule(p), p.path).toBe(true);
  for (const p of [{ path: "builtin" }, plugin("plain", { "hooks/hooks.json": '{"hooks":{"PostToolUse":[]}}', [manifest]: '{"name":"a"}' }), plugin("bare", { "README.md": "" })]) expect(hasHooksModule(p), p.path).toBe(false);
});

it("can't tell for a session that runs as an agent of its own, or hasn't said", async () => {
  for (const asAgent of [true, null]) for (const mode of ["auto", "bypassPermissions"]) {
    const t = setup({ inside: file("inside"), asAgent, mode });
    expect(await t.read(), `${asAgent} ${mode}`).toBeNull();
    expect(t.whole).not.toHaveBeenCalled();
  }
});

it("closes a helper that doesn't answer", async () => {
  vi.useFakeTimers();
  try {
    const t = setup();
    t.helper.readFile.mockReturnValue(new Promise(() => {}));
    void t.read();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(t.helper.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("can't tell when an administrator's hooks are left out of the list", async () => {
  const read = (policy?: object) => setup({ inside: file("inside"), ...(policy ? { policy } : {}) }).read();
  expect(await read({ managedOnly: false, policyHookCount: 0 })).toBe("inside");
  for (const policy of [{ managedOnly: true, policyHookCount: 1 }, { policyUnreadable: "parse" }]) expect(await read(policy), JSON.stringify(policy)).toBeNull();
  const older = setup({ inside: file("inside") });
  older.live.getHooksListing.mockResolvedValue({ hooks: [] } as never);
  expect(await older.read()).toBeNull();
});

it("fails rather than guess when Claude Code lacks a question, and refuses text", async () => {
  const t = setup({ inside: { contents: "text", absPath: "/x" }, mode: "auto" });
  expect(await t.read()).toBeNull();
  // The SDK's types leave these out, so an update could drop them unseen.
  const sdk = readFileSync(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"), "utf8");
  for (const method of ["getHooksListing", "listPermissionRules", "getSettings", "readFile"]) expect(sdk, method).toMatch(new RegExp(`\\b${method}\\(`));
  await expect(readAsClaude({ readFile: t.live.readFile } as unknown as Query, { mode: null, codedHooks: false, asAgent: false }, "/a", 9, t.whole)).rejects.toThrow();
});

it("doesn't leave a project's own rules out of the helper, as Nimis's other helpers do", () => {
  expect(wholeDisk({})).not.toHaveProperty("settingSources");
});

it("starts a helper that can only answer, keeping an added account's settings", () => {
  expect(wholeDisk({ cwd: "/repo", settings: { env: { A: "1" } } })).toMatchObject({
    cwd: "/repo", additionalDirectories: ["/"], permissionMode: "dontAsk", tools: ["Read"], mcpServers: {}, strictMcpConfig: true, persistSession: false,
    settingsDelivery: "argv", extraArgs: { "disable-slash-commands": null }, settings: { env: { A: "1" }, disableAllHooks: true, disableSkillShellExecution: true },
  });
});
