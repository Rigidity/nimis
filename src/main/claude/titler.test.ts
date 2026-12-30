import { describe, expect, it, vi } from "vitest";
import { type AccountLogin, identityOf } from "../accounts";
import type { TitleContext } from "../titler";

// Pin what ClaudeTitler sends to Claude Code, with a stand-in SDK so no real model is called.
const sdk = vi.hoisted(() => ({ prompts: [] as unknown[], who: {} as Record<string, unknown>, options: [] as Record<string, unknown>[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ options, prompt }: { prompt: string; options: Record<string, unknown> }) => {
    sdk.options.push(options);
    sdk.prompts.push(prompt);
    const answers = (async function* () {
      // With streaming input, nothing is answered before there's a message.
      if (typeof prompt !== "string" && (await (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]().next()).done) return;
      yield { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.6, resetsAt: 100 } } } };
      yield { type: "result", subtype: "success", is_error: false, result: "NAME: Named\nBRANCH: named", total_cost_usd: 0.001 };
    })();
    return Object.assign(answers, { accountInfo: async () => sdk.who, close: () => {} });
  },
}));

// The test setup file already loaded the backend (and the real SDK) through the test helpers.
vi.resetModules();
const { ClaudeTitler } = await import("./titler");
const { TITLE_PROMPT } = await import("../titler");

describe("ClaudeTitler", () => {
  it("asks as the added account it's given, or not at all", async () => {
    const login: AccountLogin = { key: "claude:work", provider: "claude", label: "Work", home: "/accounts/work", identity: identityOf("me@example.com", null) };
    const complete = () => new ClaudeTitler().complete("Name it", "hello", new AbortController().signal, { model: "claude-haiku-5-5", login });
    sdk.who = { email: "me@example.com", subscriptionType: "max", apiProvider: "firstParty" };
    expect((await complete()).text).toContain("Named");
    expect(sdk.options.at(-1)).toMatchObject({ env: { CLAUDE_CONFIG_DIR: "/accounts/work" }, settings: { customHeadersHelper: "", env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_CUSTOM_HEADERS: "", CLAUDE_CONFIG_DIR: "/accounts/work", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/accounts/work" } } });
    sdk.who = { ...sdk.who, email: "you@example.com" };
    await expect(complete()).rejects.toThrow(/Someone else/);
    sdk.options.length = sdk.prompts.length = 0;
  });

  it("asks for a title and a branch", async () => {
    const context: TitleContext = {
      project: "p",
      branch: null,
      currentTitle: "",
      allowKeep: false,
      firstMessage: "hello",
      conversation: [],
      omitted: 0,
      filesEdited: [],
      filesRead: [],
      commands: [],
      tasks: [],
      lookups: [],
      todos: [],
      otherTools: [],
      implementing: [],
    };
    const reply = await new ClaudeTitler().generate(context, new AbortController().signal, { model: "claude-haiku-5-5" });
    expect(reply.text).toBe("NAME: Named\nBRANCH: named");
    expect(sdk.options).toHaveLength(1);
    expect(sdk.options[0].systemPrompt).toBe(TITLE_PROMPT);
    expect(sdk.options[0].verbatimPrompts).toBe(true);
    expect(sdk.options[0].settings).toEqual({ disableAllHooks: true });
    expect(sdk.options[0].model).toBe("claude-haiku-5-5");
    expect(TITLE_PROMPT).toContain("2 to 5 words");
  });
});

it("cancels the isolated Claude request without tools or session history", async () => {
  const controller = new AbortController();
  const call = new ClaudeTitler().complete("Utility call", "Synthetic message", controller.signal, { model: "claude-haiku-5-5" });
  controller.abort();
  await call;
  expect(sdk.options.at(-1)!.verbatimPrompts).toBe(true);
  expect(sdk.options.at(-1)!.settings).toEqual({ disableAllHooks: true });
  expect(sdk.options.at(-1)).toMatchObject({
    tools: [], mcpServers: {}, strictMcpConfig: true, settings: { disableAllHooks: true },
    persistSession: false, maxTurns: 1,
  });
  expect((sdk.options.at(-1)!.abortController as AbortController).signal.aborted).toBe(true);
});
