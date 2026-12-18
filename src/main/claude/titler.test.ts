import { describe, expect, it, vi } from "vitest";
import type { TitleContext } from "../titler";

// Pin what ClaudeTitler sends to Claude Code, with a stand-in SDK so no real model is called.
const sdk = vi.hoisted(() => ({ prompts: [] as string[], options: [] as Record<string, unknown>[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ options, prompt }: { prompt: string; options: Record<string, unknown> }) => {
    sdk.options.push(options);
    sdk.prompts.push(prompt);
    return (async function* () {
      yield { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.6, resetsAt: 100 } } } };
      yield { type: "result", subtype: "success", is_error: false, result: "NAME: Named\nBRANCH: named", total_cost_usd: 0.001 };
    })();
  },
}));

// The test setup file already loaded the backend (and the real SDK) through the test helpers.
vi.resetModules();
const { ClaudeTitler } = await import("./titler");
const { titleSystemPrompt } = await import("../titler");

describe("ClaudeTitler", () => {
  it("asks for names of the context's length", async () => {
    const context: TitleContext = {
      project: "p",
      maxWords: 6,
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
    expect(sdk.options[0].systemPrompt).toBe(titleSystemPrompt(6));
    expect(sdk.options[0]).not.toHaveProperty("verbatimPrompts");
    expect(sdk.options[0].settings).toEqual({ disableAllHooks: true });
    expect(sdk.options[0].model).toBe("claude-haiku-5-5");
    expect(titleSystemPrompt(6)).toContain("2 to 6 words");
  });
});

it("forwards account quota and cancels the isolated Claude request without tools or session history", async () => {
  const controller = new AbortController();
  const onUsage = vi.fn(() => controller.abort());
  await new ClaudeTitler().complete("Utility call", "Synthetic message", controller.signal, { model: "claude-haiku-5-5", onUsage });
  expect(sdk.options.at(-1)).not.toHaveProperty("verbatimPrompts");
  expect(sdk.options.at(-1)!.settings).toEqual({ disableAllHooks: true });
  expect(onUsage).toHaveBeenCalledWith({
    type: "plan-usage", complete: true,
    windows: [{ id: "seven_day", utilization: 0.6, resetsAt: 100000, status: "allowed" }],
  });
  expect(sdk.options.at(-1)).toMatchObject({
    tools: [], mcpServers: {}, strictMcpConfig: true, settings: { disableAllHooks: true },
    persistSession: false, maxTurns: 1,
  });
  expect((sdk.options.at(-1)!.abortController as AbortController).signal.aborted).toBe(true);
});
