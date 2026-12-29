import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { tempDir } from "../../test/helpers";
import { type AccountLogin, identityOf, NotSubscription } from "../accounts";
import { codexSignedIn, confirmCodexAccount } from "./account";
import { FakeCodexServer } from "./fakeServer";
import { CodexConnection } from "./rpc";
import { hiddenSignIns } from "./runner";
import { CodexTitler } from "./titler";
import { readCodexSignIn, readCodexUsage } from "./usageReader";

const HOME = "/accounts/codex-work";
const login: AccountLogin = { key: "codex:work", provider: "codex", label: "Work", home: HOME, identity: identityOf("user-1", "space-1") };
const account = { type: "chatgpt", email: "me@example.com", planType: "plus" };
const answer = { account, requiresOpenaiAuth: true, userId: "user-1", workspaceRouting: { chatgptAccountId: "space-1" } };

const file = { cli_auth_credentials_store: "file" };

/** An app server on the account's folder, answering `over`. */
function server({ codexHome = HOME, read = answer, config = { cli_auth_credentials_store: "file" }, limits = {} }: { codexHome?: unknown; read?: unknown; config?: unknown; limits?: Record<string, unknown> } = {}) {
  return new FakeCodexServer({
    initialize: () => ({ userAgent: "nimis/0.180.0 (fake)", codexHome }),
    "config/read": () => ({ config }),
    "account/read": () => read,
    "account/rateLimits/read": () => ({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 100 } }, ...limits }),
  });
}
async function who(options?: Parameters<typeof server>[0], home: string | null = HOME) {
  const conn = new CodexConnection(server(options));
  return codexSignedIn(conn, await conn.initialize(), home);
}

describe("who Codex is signed in as", () => {
  it("is told from its user and workspace", async () => {
    expect(await who()).toEqual({ identity: login.identity, email: "me@example.com", plan: "plus", workspace: null });
    expect((await who({ config: { ...file, model_provider: "openai", openai_base_url: null, chatgpt_base_url: "https://chatgpt.com/backend-api/" } })).identity).toEqual(login.identity);
    // It can still be finding out which workspace it uses.
    expect((await who({ read: { ...answer, workspaceRouting: null }, limits: { accountId: "space-2" } })).identity).toEqual(identityOf("user-1", "space-2"));
  });

  it.each([
    ["an API key", { read: { ...answer, account: { type: "apiKey" } } }, /API key or cloud provider/],
    ["its sign-in in the keyring", { config: { cli_auth_credentials_store: "keyring" } }, /own folder, so Nimis can't tell it from others.*cli_auth_credentials_store = "file"/],
    ["where its sign-in is not said", { config: {} }, /own folder/],
    ["no sign-in", { read: { ...answer, account: null } }, /isn't signed in here/],
    ["another model provider", { read: { account: null, requiresOpenaiAuth: false } }, /another model provider/],
    // With these, Codex still says it's on the subscription.
    ["a provider of the user's own", { config: { ...file, model_provider: "gw" } }, /somewhere other than ChatGPT/],
    ["another OpenAI address", { config: { ...file, openai_base_url: "https://gateway.example" } }, /somewhere other than ChatGPT/],
    ["another ChatGPT address", { config: { ...file, chatgpt_base_url: "https://gateway.example" } }, /somewhere other than ChatGPT/],
  ] as const)("is refused with %s", async (_what, options, why) => {
    await expect(who(options)).rejects.toThrow(why);
    await expect(who(options)).rejects.toThrow(NotSubscription);
  });

  it.each([
    ["the folder isn't confirmed", { codexHome: null }, /didn't confirm this account's folder/],
    ["it's another folder", { codexHome: "/accounts/codex-other" }, /didn't confirm this account's folder/],
    ["the user isn't said", { read: { ...answer, userId: null } }, /didn't say who is signed in/],
    ["the workspace isn't said", { read: { ...answer, workspaceRouting: null } }, /didn't say which ChatGPT workspace/],
  ] as const)("is unknown, rather than another account, when %s", async (_what, options, why) => {
    const found = who(options);
    await expect(found).rejects.toThrow(why);
    await expect(found).rejects.not.toThrow(NotSubscription);
  });

  it("is asked of the existing sign-in wherever that is kept", async () => {
    expect((await who({ codexHome: undefined, config: {} }, null)).email).toBe("me@example.com");
  });

  it("takes a link to the folder for the folder", async () => {
    const dir = realpathSync(tempDir());
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    expect((await who({ codexHome: join(dir, "real") }, join(dir, "link"))).email).toBe("me@example.com");
  });
});

describe("an added account's app server", () => {
  const signal = new AbortController().signal;

  it("is pointed at its folder, and has to be signed in as it", async () => {
    const transport = vi.fn((..._args: unknown[]) => server());
    expect(await readCodexUsage(signal, transport, login)).toMatchObject({ windows: [{ id: "five_hour" }] });
    expect((await readCodexSignIn(HOME, signal, transport)).identity).toEqual(login.identity);
    for (const [, , , env] of transport.mock.calls) expect(env).toMatchObject({ CODEX_HOME: HOME });

    const other = server({ read: { ...answer, userId: "user-2" } });
    await expect(readCodexUsage(signal, () => other, login)).rejects.toThrow(/Codex \(Work\): Someone else is signed in now/);
    expect(other.count("account/rateLimits/read")).toBe(0);
    expect(other.closed).toBe(true);
  });

  it("is refused for one project alone when that project's settings may be what's wrong", async () => {
    const refused = vi.fn();
    const confirm = async (cwd?: string) => {
      const conn = new CodexConnection(server({ config: { cli_auth_credentials_store: "keyring" } }));
      await confirmCodexAccount(conn, await conn.initialize(), { ...login, refused }, cwd);
    };
    await expect(confirm("/project")).rejects.toThrow(/This project's settings may be what does that/);
    expect(refused).not.toHaveBeenCalled();
    await expect(confirm()).rejects.toThrow(/Check its sign-in in Settings/);
    expect(refused).toHaveBeenCalledOnce();
  });

  it("isn't asked for a name as anyone else", async () => {
    const other = server({ read: { ...answer, workspaceRouting: { chatgptAccountId: "space-2" } } });
    await expect(new CodexTitler(() => other).complete("Name it", "hello", signal, { model: "gpt-6-luna", login })).rejects.toThrow(/Someone else/);
    expect(other.count("thread/start")).toBe(0);
  });

  it("isn't asked anything more on the existing sign-in", async () => {
    const s = server();
    const conn = new CodexConnection(s);
    await confirmCodexAccount(conn, await conn.initialize(), undefined);
    expect(s.requests.map((r) => r.method)).toEqual(["initialize"]);
  });
});

it("hides every sign-in from a sandbox, but lets a session read the rest of its own folder", () => {
  vi.stubEnv("CODEX_HOME", "");
  onTestFinished(() => void vi.unstubAllEnvs());
  const existing = [join(homedir(), ".codex", "auth.json"), "deny"];
  expect(hiddenSignIns(undefined, undefined)).toEqual(Object.fromEntries([existing]));
  expect(hiddenSignIns("/accounts", undefined)).toEqual(Object.fromEntries([existing, ["/accounts", "deny"]]));
  expect(hiddenSignIns("/accounts", login)).toEqual(Object.fromEntries([existing, ["/accounts", "deny"], [HOME, "read"], [join(HOME, "auth.json"), "deny"]]));
});
