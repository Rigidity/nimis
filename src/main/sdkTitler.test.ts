import { describe, expect, it, vi } from "vitest";
import type { TitleContext } from "./titler";

// Pin what SdkTitler sends to Claude Code, with a stand-in SDK so no real model is called.
const sdk = vi.hoisted(() => ({ options: [] as Record<string, unknown>[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ options }: { options: Record<string, unknown> }) => {
    sdk.options.push(options);
    return (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "NAME: Named\nBRANCH: named", total_cost_usd: 0.001 };
    })();
  },
}));

// The test setup file already loaded the backend (and the real SDK) through the test helpers.
vi.resetModules();
const { SdkTitler, titleSystemPrompt } = await import("./titler");

describe("SdkTitler", () => {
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
    };
    const reply = await new SdkTitler().generate(context, new AbortController().signal);
    expect(reply.text).toBe("NAME: Named\nBRANCH: named");
    expect(sdk.options).toHaveLength(1);
    expect(sdk.options[0].systemPrompt).toBe(titleSystemPrompt(6));
    expect(titleSystemPrompt(6)).toContain("2 to 6 words");
  });
});
