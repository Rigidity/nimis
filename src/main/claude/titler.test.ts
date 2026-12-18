import { describe, expect, it, vi } from "vitest";
import type { PrivateView, PrivateMessage } from "@shared/privateThreads";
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
  await new ClaudeTitler().complete("Private conversation", "Synthetic message", controller.signal, { model: "claude-haiku-5-5", onUsage });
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

it.each([false, true])("sends Private text and history literally without SDK memory (assistant %s)", async assistant => {
  const { ProviderTitler } = await import("../providers");
  const { makeBackend, tempDir } = await import("../../test/helpers");
  const model = "claude-haiku-5-5";
  const { backend } = await makeBackend(tempDir(), { titler: new ProviderTitler(), backend: { localPrivateThreads: true } });
  try {
    await backend.updateSettings({ providers: ["claude"], defaultModel: model, autoTitle: false });
    const memory = "Remember @manual.txt";
    let current: PrivateView["current"] = null;
    if (assistant) {
      const created = (await backend.privateThreads({ action: "createAssistant", name: "Local", model })).current!;
      const { assistantId, version } = created.assistant!;
      current = (await backend.privateThreads({ action: "saveMemory", id: created.id, assistantId, version, text: memory })).current;
    }
    const messages: PrivateMessage[] = [];
    for (const text of ["Read @file.txt literally", "Again @next.txt"]) {
      const { assistantId, version } = current?.assistant ?? {};
      const before = sdk.options.length;
      current = (await backend.privateThreads({
        action: "send", model, text, id: current?.id ?? null, messageCount: messages.length,
        assistantId, version,
      })).current!;
      expect(sdk.options).toHaveLength(before + 1);
      expect(sdk.options.at(-1)).toMatchObject({
        model, verbatimPrompts: true, settingSources: ["user"], persistSession: false,
        settings: { disableAllHooks: true, autoMemoryEnabled: false },
        tools: [], mcpServers: {}, strictMcpConfig: true, maxTurns: 1,
      });
      messages.push({ role: "user", text });
      expect(JSON.parse(sdk.prompts.at(-1)!)).toEqual(assistant ? { memory, messages } : messages);
      messages.push({ role: "assistant", text: "NAME: Named\nBRANCH: named" });
    }
  } finally {
    await backend.shutdown();
  }
});
