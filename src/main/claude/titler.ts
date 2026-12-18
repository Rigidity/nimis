import { rateLimitWindows } from "./events";
import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { renderTitlePrompt, type TitleContext, type TitleReply, type Titler, titleSystemPrompt } from "../titler";

/** Names threads with a one-shot call through Claude Code, using the user's own login. */
export class ClaudeTitler implements Titler {
  async generate(context: TitleContext, signal: AbortSignal, utility: { model: string }): Promise<TitleReply> {
    return this.complete(titleSystemPrompt(context.maxWords), renderTitlePrompt(context), signal, utility);
  }

  async complete(system: string, prompt: string, signal: AbortSignal, utility: Pick<import("../titler").CompletionModel, "model" | "onUsage" | "privateConversation">): Promise<TitleReply> {
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    signal.addEventListener("abort", abort, { once: true });
    // A title isn't worth waiting long for.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, 60_000);
    try {
      const q = query({
        prompt,
        options: {
          model: utility.model,
          systemPrompt: system,
          thinking: { type: "disabled" },
          // No tools, no MCP servers, no hooks, no project settings, and nothing saved to the user's
          // session history: just one answer. Their user settings still load, so the call signs in
          // the way their threads do (an env block, an apiKeyHelper, a provider).
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: ["user"],
          // Private JSON contains literal messages, history and manual memory.
          // Keep user login settings but override auto-memory in the flag layer.
          ...(utility.privateConversation && { verbatimPrompts: true }),
          settings: { disableAllHooks: true, ...(utility.privateConversation && { autoMemoryEnabled: false }) },
          persistSession: false,
          maxTurns: 1,
          cwd: tmpdir(),
          abortController,
        },
      });
      for await (const message of q) {
        if (message.type === "rate_limit_event" && utility.onUsage) {
          const report = rateLimitWindows(message.rate_limit_info);
          if (report) utility.onUsage({ type: "plan-usage", ...report });
        }
        if (message.type !== "result") continue;
        if (message.subtype !== "success" || message.is_error) {
          throw new Error(`Couldn't generate a title: ${message.subtype === "success" ? message.result : message.subtype.replaceAll("_", " ")}`);
        }
        const cost = message.total_cost_usd;
        return { text: message.result, costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null };
      }
      throw new Error("Couldn't generate a title: the session ended without an answer.");
    } catch (err) {
      if (timedOut) throw new Error("Couldn't generate a title: the title model took too long to answer.");
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }
}
