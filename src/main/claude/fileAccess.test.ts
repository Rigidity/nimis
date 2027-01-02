import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { readAsClaude, wholeDisk } from "./fileAccess";

const hook = (matcher: string, more = {}) => ({ event: "PreToolUse", matcher, ...more });
const file = (contents: string) => ({ contents, absPath: "/x", encoding: "base64" });

/** A session that answers as Claude Code did when asked: about files in its folders, and what the helper then says. */
function setup({ inside = null as unknown, outside = file("outside") as unknown, hooks = [] as object[], blocked = false as boolean | undefined, rules = [] as object[], mode = "bypassPermissions" as string | null } = {}) {
  const live = {
    readFile: vi.fn(async () => inside), getHooksListing: vi.fn(async () => ({ hooks })),
    listPermissionRules: vi.fn(async () => ({ state: { rules } })),
    getSettings: vi.fn(async () => ({ applied: { outsideFileToolReadsBlocked: blocked } })),
  };
  const helper = { readFile: vi.fn(async () => outside), close: vi.fn() };
  const whole = vi.fn(() => helper as unknown as Query);
  const state = { mode };
  return { live, helper, whole, state, read: () => readAsClaude(live as unknown as Query, () => state.mode, "/out/a.png", 9, whole) };
}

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
  t.helper.readFile.mockImplementation(async () => (t.state.mode = "auto", file("outside")));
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
  const rule = (text: string, behavior = "deny", source = "userSettings") => ({ behavior, source, rule: text });
  const read = (rules: object[]) => setup({ inside: file("inside"), rules }).read();
  // A rule from no settings file, such as one a skill set, is one a helper doesn't have.
  for (const r of [rule("Read"), rule("Read", "ask"), rule("*"), rule("R*"), rule("*d", "ask"), rule("Read(./a/**)", "deny", "session")]) expect(await read([r]), JSON.stringify(r)).toBeNull();
  expect(await read([rule("Read", "allow"), rule("Read(./a/**)"), rule("Bash"), rule("Bash(Read *)"), rule("mcp__x__*"), rule("ReadMcpResource"), rule("Rea.")])).toBe("inside");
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

it("fails rather than guess when Claude Code lacks a question, and refuses text", async () => {
  const t = setup({ inside: { contents: "text", absPath: "/x" }, mode: "auto" });
  expect(await t.read()).toBeNull();
  // The SDK's types leave these out, so an update could drop them unseen.
  const sdk = readFileSync(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"), "utf8");
  for (const method of ["getHooksListing", "listPermissionRules", "getSettings", "readFile"]) expect(sdk, method).toMatch(new RegExp(`\\b${method}\\(`));
  await expect(readAsClaude({ readFile: t.live.readFile } as unknown as Query, () => null, "/a", 9, t.whole)).rejects.toThrow();
});

it("starts a helper that can only answer, keeping an added account's settings", () => {
  expect(wholeDisk({ cwd: "/repo", settings: { env: { A: "1" } } })).toMatchObject({
    cwd: "/repo", additionalDirectories: ["/"], permissionMode: "dontAsk", tools: ["Read"], mcpServers: {}, strictMcpConfig: true, persistSession: false,
    settingsDelivery: "argv", extraArgs: { "disable-slash-commands": null }, settings: { env: { A: "1" }, disableAllHooks: true, disableSkillShellExecution: true },
  });
});
