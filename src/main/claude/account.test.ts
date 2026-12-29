import type { AccountInfo, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { type AccountLogin, identityOf, NotSubscription, REDIRECTS } from "../accounts";
import { accountSettings, claudeSignedIn, confirmed } from "./account";

const info: AccountInfo = { email: "me@example.com", organization: "Org", subscriptionType: "Claude Max", tokenSource: "claude.ai", apiProvider: "firstParty" };
const login: AccountLogin = { key: "claude:work", provider: "claude", label: "Work", home: "/accounts/claude-work", identity: identityOf("me@example.com", "Org") };

it("a session's settings leave no file a say in where its requests go or whose sign-in they use", () => {
  const { env } = accountSettings(login) as { env: Record<string, string> };
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value));
  expect(set).toEqual({ ANTHROPIC_BASE_URL: "https://api.anthropic.com", CLAUDE_CODE_API_BASE_URL: "https://api.anthropic.com", CLAUDE_CONFIG_DIR: login.home, CLAUDE_SECURESTORAGE_CONFIG_DIR: login.home });
  expect(REDIRECTS.claude.filter((name) => !(name in env))).toEqual([]);
  expect(accountSettings(undefined)).toEqual({});
});

describe("who Claude Code is signed in as", () => {
  it("is told from its email and organization", () => {
    expect(claudeSignedIn(info)).toEqual({ identity: login.identity, email: "me@example.com", plan: "Claude Max", workspace: "Org" });
    expect(claudeSignedIn({ ...info, organization: undefined }).identity).toEqual(identityOf("me@example.com", null));
  });

  it("isn't settled when it doesn't say where its requests go", () => {
    expect(() => claudeSignedIn({ ...info, apiProvider: undefined })).toThrow(/didn't say where its requests go/);
  });

  it.each([
    ["an API key", { apiKeySource: "ANTHROPIC_API_KEY" }, /API key \(ANTHROPIC_API_KEY\) takes the place/],
    ["a token from the environment", { tokenSource: "ANTHROPIC_AUTH_TOKEN" }, /token from its environment or settings \(ANTHROPIC_AUTH_TOKEN\)/],
    ["a cloud provider", { apiProvider: "bedrock" }, /cloud provider or gateway/],
    ["no sign-in", { email: undefined, subscriptionType: undefined, tokenSource: "none" }, /isn't signed in/],
    ["no subscription", { subscriptionType: undefined }, /isn't signed in to a subscription/],
  ] as const)("is refused with %s", (_what, over, why) => {
    const refuse = () => claudeSignedIn({ ...info, ...over } as AccountInfo);
    expect(refuse).toThrow(why);
    expect(refuse).toThrow(NotSubscription);
    expect(refuse).toThrow(expect.objectContaining({ overridden: !/signed in/.test(why.source) }));
  });
});

describe("a question to an added account", () => {
  /** A session that answers once it gets a message, signed in as `who`. */
  function session(who: () => Promise<AccountInfo>) {
    const got: unknown[] = [];
    let closed!: () => void;
    const ended = new Promise<void>((resolve) => (closed = resolve));
    const close = vi.fn(() => closed());
    const ask = (prompt: string | AsyncIterable<SDKUserMessage>) => ({
      accountInfo: who,
      close,
      async *[Symbol.asyncIterator]() {
        const input = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
        const first = await Promise.race([input.next(), ended.then(() => ({ done: true as const, value: undefined }))]);
        if (first.done) return;
        got.push(first.value.message.content);
        yield { type: "result", subtype: "success" } as SDKMessage;
        await ended;
      },
    }) as never;
    return { ask, got, close };
  }
  const all = async (messages: AsyncIterable<SDKMessage>) => {
    const list: string[] = [];
    for await (const m of messages) list.push(m.type);
    return list;
  };

  it("is asked once the session says it's that account, and the session closed after the answer", async () => {
    let answer!: (found: AccountInfo) => void;
    const s = session(() => new Promise((resolve) => (answer = resolve)));
    const asked = all(confirmed(login, "why?", s.ask));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(s.got).toEqual([]);
    answer(info);
    expect(await asked).toEqual(["result"]);
    expect(s.got).toEqual(["why?"]);
    expect(s.close).toHaveBeenCalled();
  });

  it.each([
    ["someone else", async () => ({ ...info, email: "you@example.com" }), /Someone else is signed in now/],
    ["an API key", async () => ({ ...info, apiKeySource: "ANTHROPIC_API_KEY" }), /API key/],
    ["no answer", async () => { throw new Error("No account."); }, /No account/],
  ] as const)("isn't sent to %s", async (_who, found, why) => {
    const s = session(found as () => Promise<AccountInfo>);
    await expect(all(confirmed(login, "why?", s.ask))).rejects.toThrow(why);
    expect(s.got).toEqual([]);
    expect(s.close).toHaveBeenCalled();
  });

  it("goes straight to the existing sign-in, as it always did", () => {
    const ask = vi.fn(() => "session" as never);
    expect(confirmed(undefined, "why?", ask)).toBe("session");
    expect(ask).toHaveBeenCalledWith("why?");
  });
});
