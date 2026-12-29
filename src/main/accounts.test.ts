import { existsSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AccountKey } from "@shared/accounts";
import { fakeSignIn } from "../sandbox/fakeSignIn";
import { tempDir } from "../test/helpers";
import { accountEnv, Accounts, confirmAccount, type Identity, identityOf, NotSubscription, ownEnv, type SignInChecker } from "./accounts";

function setup(check: SignInChecker = fakeSignIn, root = join(tempDir(), "accounts"), onRefused?: ConstructorParameters<typeof Accounts>[3]) {
  const values = new Map<string, unknown>();
  const store = { getValue: <T,>(key: string) => values.get(key) as T | undefined, setSetting: (key: string, value: unknown) => void values.set(key, structuredClone(value)) };
  return { accounts: new Accounts(store as ConstructorParameters<typeof Accounts>[0], root, check, onRefused), root, values, store };
}
const mode = (path: string) => statSync(path).mode & 0o777;
/** Signs every home in as what `users` says, by account, or by provider for the existing sign-in. */
const signedIn = (users: Record<string, Identity | Error>): SignInChecker => async (provider, home) => {
  const found = users[home === null ? provider : home.split("/").at(-1)!.replace("-", ":")];
  if (!found || found instanceof Error) throw found ?? new NotSubscription("Not signed in.");
  return { identity: found, email: "a@example.com", plan: "pro", workspace: null };
};

describe("accounts", () => {
  it("are just each provider's existing sign-in at first, with nothing written", () => {
    const { accounts, root, values } = setup();
    expect(accounts.list().map((a) => [a.key, a.automatic, a.off, a.checked])).toEqual([["claude", true, false, true], ["codex", true, false, true]]);
    expect(accounts.login("claude")).toBeUndefined();
    expect(accountEnv(accounts.login("codex"))).toEqual({});
    expect(accounts.readable("claude")).toBeUndefined();
    expect([existsSync(root), values.size]).toEqual([false, 0]);
  });

  it("each get a folder only the user can open, which is all their CLI is pointed at", async () => {
    const { accounts, root } = setup();
    const claude = accounts.add("claude", "  Work\n account ");
    const codex = accounts.add("codex", "Work");
    expect(accounts.of("claude").map((a) => a.label)).toEqual(["Existing sign-in", "Work account"]);
    for (const key of [claude, codex]) expect(mode(accounts.readable(key)!)).toBe(0o700);
    expect(mode(root)).toBe(0o700);
    const config = join(accounts.readable(codex)!, "config.toml");
    expect(readFileSync(config, "utf8")).toBe('cli_auth_credentials_store = "file"\n');
    expect(mode(config)).toBe(0o600);

    // Nothing runs on one until its sign-in is checked, nor does Automatic get it before the user says.
    expect(() => accounts.login(claude)).toThrow(/needs its sign-in checked/);
    await accounts.verify(claude);
    await accounts.verify(codex);
    // Who it is stays here: the page and paired phones are only told that it's checked.
    expect(accounts.get(claude)).toEqual({ key: claude, provider: "claude", label: "Work account", automatic: false, off: false, checked: true });
    expect(accountEnv(accounts.login(claude))).toMatchObject({ CLAUDE_CONFIG_DIR: accounts.readable(claude) });
    expect(accountEnv(accounts.login(codex))).toMatchObject({ CODEX_HOME: accounts.readable(codex) });
    expect(accounts.readable(claude)!.startsWith(accounts.guarded())).toBe(true);
  });

  it("are kept from sandboxes where they'll be, before there are any", () => {
    const real = tempDir();
    const link = join(tempDir(), "link");
    symlinkSync(real, link);
    expect(setup(fakeSignIn, join(link, "accounts")).accounts.guarded()).toBe(join(realpathSync(real), "accounts"));
  });

  it("are signed in to with the provider's own command, quoted for a shell", () => {
    const { accounts } = setup(fakeSignIn, join(tempDir(), "it's here"));
    const claude = accounts.add("claude", "Work");
    const path = `'${accounts.readable(claude)!.replace("'", `'\\''`)}'`;
    expect(accounts.signIn(claude)).toBe(`CLAUDE_CONFIG_DIR=${path} CLAUDE_SECURESTORAGE_CONFIG_DIR=${path} claude auth login`);
    // The Codex that Nimis runs, as an app alone puts no codex command in a terminal.
    onTestFinished(() => void vi.unstubAllEnvs());
    vi.stubEnv("NIMIS_CODEX", process.execPath);
    expect(accounts.signIn(accounts.add("codex", "Work"))).toMatch(/^CODEX_HOME='.*' '.*' login$/);
    expect(accounts.signIn(accounts.of("codex")[1].key)).toContain(` '${process.execPath}' login`);
    expect(() => accounts.signIn("claude")).toThrow(/the way you already do/);
  });

  it("keep only hashes of who is signed in", async () => {
    const { accounts, values } = setup(async () => ({ identity: identityOf("Someone@Example.com ", "Org"), email: "Someone@Example.com", plan: "max", workspace: "Org" }));
    const key = accounts.add("claude", "Work");
    // The existing sign-in is the same person here.
    await expect(accounts.verify(key)).rejects.toThrow("This is the same account as Claude Code (Existing sign-in).");
    expect(accounts.get(key)!.checked).toBe(false);
    expect(identityOf("someone@example.com", "org")).toEqual(identityOf("Someone@Example.com ", "Org"));
    expect(JSON.stringify([...values])).not.toMatch(/someone|Org/i);
  });

  it("can't be one that's already here, even when a provider leaves out the workspace", async () => {
    const users: Record<string, Identity | Error> = { claude: identityOf("me", "home") };
    const { accounts } = setup(signedIn(users));
    const [a, b] = [accounts.add("claude", "A"), accounts.add("claude", "B")];
    users[a] = identityOf("me", null);
    await expect(accounts.verify(a)).rejects.toThrow(/same account as Claude Code \(Existing sign-in\)/);
    users[a] = identityOf("me", "work");
    expect(await accounts.verify(a)).toMatchObject({ plan: "pro" });
    users[b] = identityOf("me", "work");
    await expect(accounts.verify(b)).rejects.toThrow(/same account as Claude Code \(A\)/);
    users[b] = identityOf("someone else", "work");
    await accounts.verify(b);
    expect(accounts.of("claude").map((x) => x.checked)).toEqual([true, true, true]);
  });

  it("stay who they are when the existing sign-in becomes the same person", async () => {
    const users: Record<string, Identity | Error> = { claude: identityOf("me", "home") };
    const { accounts } = setup(signedIn(users));
    const key = accounts.add("claude", "Work");
    users[key] = identityOf("me", "work");
    await accounts.verify(key);
    for (const existing of [identityOf("me", "work"), new Error("Timed out.")]) {
      users.claude = existing;
      await accounts.verify(key);
      expect(accounts.get(key)).toMatchObject({ checked: true });
      expect(accounts.login(key)).toMatchObject({ key });
    }
    // Someone new is still refused.
    users.claude = identityOf("me", "home");
    users[key] = identityOf("me", "home");
    await expect(accounts.verify(key)).rejects.toThrow(/another account than the one you added/);
  });

  it("are only refused for the existing sign-in when it's a subscription, or can't be told", async () => {
    const users: Record<string, Identity | Error> = { claude: new NotSubscription("An API key.") };
    const { accounts } = setup(signedIn(users));
    const key = accounts.add("claude", "Work");
    users[key] = identityOf("me", "work");
    await accounts.verify(key);
    users.claude = new Error("Timed out.");
    const another = accounts.add("claude", "Client");
    users[another] = identityOf("me", "client");
    await expect(accounts.verify(another)).rejects.toThrow("Nimis couldn't tell this account from the existing sign-in. Timed out.");
  });

  it.each([
    ["claude", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL"],
    ["claude", "CLAUDE_CONFIG_DIR", "ANTHROPIC_UNIX_SOCKET"],
    ["claude", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    ["codex", "CODEX_HOME", "OPENAI_BASE_URL"],
    ["codex", "CODEX_HOME", "CODEX_REFRESH_TOKEN_URL_OVERRIDE"],
    ["codex", "CODEX_HOME", "CODEX_SQLITE_HOME"],
    ["codex", "CODEX_HOME", "CODEX_APP_SERVER_CHATGPT_BASE_URL"],
    ["codex", "CODEX_HOME", "CODEX_APP_SERVER_LOGIN_ISSUER"],
    ["codex", "CODEX_HOME", "CODEX_AUTHAPI_BASE_URL"],
  ] as const)("take the place of the user's own %s settings only for their sessions (%s, %s)", (provider, folder, server) => {
    onTestFinished(() => void vi.unstubAllEnvs());
    vi.stubEnv(folder, "/mine");
    vi.stubEnv(server, "https://gateway.example");
    const session = { ...process.env, ...accountEnv({ provider, home: "/accounts/work" }) };
    expect([session[folder], session[server]]).toEqual(["/accounts/work", undefined]);
    // A Nimis that the session starts is the user's again.
    expect(ownEnv(session)).toMatchObject({ [folder]: "/mine", [server]: "https://gateway.example" });
    vi.stubEnv(folder, undefined);
    vi.stubEnv(server, undefined);
    const own = ownEnv({ ...process.env, ...accountEnv({ provider, home: "/accounts/work" }), [server]: "https://api.example" });
    expect([folder in own, server in own]).toEqual([false, false]);
    expect(ownEnv(process.env)).toEqual(process.env);
  });

  it("don't pass on the user's own headers, which can hold a key", () => {
    onTestFinished(() => void vi.unstubAllEnvs());
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Api-Key: fern");
    const session = { ...process.env, ...accountEnv({ provider: "claude", home: "/accounts/work" }) };
    expect(session.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(JSON.stringify(session)).not.toContain("fern");
    expect(ownEnv(session)).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS", expect.anything());
  });

  it("are held to who was checked, and need another check once that isn't who's signed in", async () => {
    const users: Record<string, Identity | Error> = { claude: identityOf("me", "home") };
    const refused = vi.fn();
    const { accounts } = setup(signedIn(users), undefined, refused);
    const key = accounts.add("claude", "Work");
    users[key] = identityOf("me", "work");
    await accounts.verify(key);
    const login = accounts.login(key)!;
    const now = (identity: Identity) => confirmAccount(login, async () => ({ identity, email: null, plan: null, workspace: null }));
    await now(identityOf("me", "work"));
    // Not hearing back says nothing about the account.
    await expect(confirmAccount(login, async () => { throw new Error("Timed out."); })).rejects.toThrow(/^Timed out\.$/);
    // Nor does a key or server that may be the project's: only that session is refused.
    const overridden = async () => { throw new NotSubscription("An API key takes its place.", true); };
    await expect(confirmAccount(login, overridden, true)).rejects.toThrow("Claude Code (Work): An API key takes its place. This project's settings may be what does that.");
    expect(refused).not.toHaveBeenCalled();
    expect(accounts.get(key)!.checked).toBe(true);
    // A session is held to exactly what was checked: not another workspace, nor one that isn't named any more.
    for (const other of [identityOf("me", "other"), identityOf("me", null), identityOf("you", "work")]) await expect(now(other)).rejects.toThrow(/^Claude Code \(Work\): Someone else is signed in now/);
    await expect(confirmAccount(login, async () => { throw new NotSubscription("It isn't signed in."); })).rejects.toThrow("Claude Code (Work): It isn't signed in. Check its sign-in in Settings → General on the computer Nimis runs on.");
    expect(refused.mock.calls.map(([k]) => k)).toEqual([key, key, key, key]);

    expect(accounts.get(key)).toMatchObject({ checked: false, lost: true });
    // Work is only stopped the first time.
    expect(refused.mock.calls.map(([, , wasUsable]) => wasUsable)).toEqual([true, false, false, false]);

    // Outside a project, or signed out, it is the account's.
    await accounts.verify(key);
    for (const [found, inProject] of [[overridden, false], [async () => { throw new NotSubscription("It isn't signed in."); }, true]] as const) {
      await expect(confirmAccount(accounts.login(key)!, found, inProject)).rejects.toThrow(/Check its sign-in in Settings/);
      expect(accounts.get(key)).toMatchObject({ checked: false, lost: true });
      await accounts.verify(key);
    }

    // Once it's checked again, one asked before that has nothing more to say.
    await accounts.verify(key);
    expect(accounts.get(key)).not.toHaveProperty("lost");
    await expect(now(identityOf("you", "work"))).rejects.toThrow(/Someone else/);
    expect(accounts.get(key)!.checked).toBe(true);
    expect(refused).toHaveBeenCalledTimes(6);

    users[key] = new NotSubscription("An API key takes its place.");
    await expect(accounts.verify(key)).rejects.toThrow("An API key takes its place.");
    expect(accounts.get(key)!.checked).toBe(false);
    expect(() => accounts.login(key)).toThrow(/needs its sign-in checked/);
    users[key] = identityOf("me", "home");
    // One that's here already isn't one to add.
    await expect(accounts.verify(key)).rejects.toThrow(/another account than the one you added\. Sign in to that one again\. If the first sign-in was a mistake/);
    accounts.update(key, { label: "Office" });
    expect(accounts.get(key)!.checked).toBe(false);
    users[key] = new Error("Timed out.");
    await expect(accounts.verify(key)).rejects.toThrow("Timed out.");
    // Who it was is remembered, so the next check can tell.
    users[key] = identityOf("me", "work");
    await accounts.verify(key);
    expect(accounts.get(key)).not.toHaveProperty("lost");
    users[key] = new Error("Timed out.");
    await expect(accounts.verify(key)).rejects.toThrow("Timed out.");
    expect(accounts.login(key)).toMatchObject({ identity: login.identity });
    // It never becomes anyone else's, nor another workspace's, even when the user has it checked.
    for (const other of [identityOf("me", "other"), identityOf("me", null), identityOf("you", "work")]) {
      users[key] = other;
      await expect(accounts.verify(key)).rejects.toThrow("Claude Code (Office) is now signed in to another account than the one you added.");
      expect(accounts.get(key)).toMatchObject({ checked: false, lost: true });
    }
    users[key] = identityOf("me", "work");
    await accounts.verify(key);
    expect(accounts.login(key)).toMatchObject({ identity: login.identity });
  });

  it("are gone if removed during a check", async () => {
    let answer!: () => void;
    const { accounts } = setup((provider, home, signal) => (home ? new Promise((resolve) => (answer = () => resolve(fakeSignIn(provider, home, signal)))) : fakeSignIn(provider, home, signal)));
    const key = accounts.add("claude", "Work");
    const checked = accounts.verify(key);
    await vi.waitFor(() => expect(answer).toBeDefined());
    accounts.remove(key);
    answer();
    await expect(checked).rejects.toThrow("That account was removed.");
    expect(accounts.of("claude")).toHaveLength(1);
  });

  it("keep their folder when removed, and the existing sign-in can only be turned off", () => {
    const { accounts } = setup();
    const key = accounts.add("codex", "Work");
    const folder = accounts.readable(key)!;
    accounts.remove(key);
    expect(existsSync(folder)).toBe(true);
    expect(() => accounts.login(key)).toThrow(/was removed/);
    expect(() => accounts.remove("codex")).toThrow(/can't be removed/);
    accounts.update("codex", { off: true });
    expect(() => accounts.login("codex")).toThrow("Codex is turned off. Turn it on in Settings → General on the computer Nimis runs on.");
    accounts.update("codex", { off: false });
    expect(accounts.login("codex")).toBeUndefined();
  });

  it("have names that are short, plain and different", () => {
    const { accounts } = setup();
    const key = accounts.add("claude", "Work");
    for (const label of ["", "  ", "x".repeat(41), 3, "\u200b"]) expect(() => accounts.add("claude", label)).toThrow(/Give the account a name/);
    for (const label of ["work", " Work", "existing sign-in"]) expect(() => accounts.add("claude", label)).toThrow(/already a Claude Code account/);
    expect(() => accounts.add("codex", "Work")).not.toThrow();
    accounts.update(key, { label: "WORK" });
    expect(accounts.get(key)!.label).toBe("WORK");
    expect(() => accounts.update(key, { off: "yes" })).toThrow("Choose on or off.");
    expect(() => accounts.update("claude:nope" as AccountKey, { off: true })).toThrow("Unknown account.");
    expect(() => accounts.add("other" as "claude", "X")).toThrow("Unknown provider.");
  });

  it("are given the same path however their folder is reached, and survive a restart", async () => {
    const dir = tempDir();
    const real = join(dir, "real");
    const { accounts } = setup(fakeSignIn, real);
    accounts.add("claude", "First");
    symlinkSync(real, join(dir, "link"));
    const linked = setup(fakeSignIn, join(dir, "link"));
    const key = linked.accounts.add("claude", "Work");
    await linked.accounts.verify(key);
    expect(linked.accounts.login(key)!.home).toBe(join(realpathSync(real), key.replace(":", "-")));
    expect(linked.accounts.guarded()).toBe(realpathSync(real));
    expect(new Accounts(linked.store as ConstructorParameters<typeof Accounts>[0], linked.root, fakeSignIn).login(key)).toEqual({ ...linked.accounts.login(key), refused: expect.any(Function) });
  });

  it("ignores saved accounts of a provider it doesn't know", () => {
    const { accounts, values } = setup();
    values.set("providerAccounts", [{ key: "other:1", label: "X" }, null]);
    expect(accounts.list().map((a) => a.key)).toEqual(["claude", "codex"]);
    values.set("providerAccounts", "nonsense");
    expect(accounts.list()).toHaveLength(2);
  });
});
