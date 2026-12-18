// Picks each provider's implementation of what the backend needs: a thread's session, reading a
// session's transcript, and one-shot calls such as naming threads.

import type { Thread } from "@shared/types";
import type { ProviderId } from "@shared/providers";
import { ClaudeRunner, readClaudeTranscript } from "./claude/runner";
import { ClaudeTitler } from "./claude/titler";
import { readClaudeUsage } from "./claude/usageReader";
import { CodexRunner, readCodexTranscript } from "./codex/runner";
import { CodexTitler } from "./codex/titler";
import { readCodexUsage } from "./codex/usageReader";
import type { Transcript } from "./resume";
import type { AgentRunner, RunnerHooks } from "./runner";
import type { TitleContext, TitleReply, Titler } from "./titler";

export function createRunner(thread: Thread, hooks: RunnerHooks): AgentRunner {
  switch (thread.provider) {
    case "claude":
      return new ClaudeRunner(thread, hooks);
    case "codex":
      return new CodexRunner(thread, hooks);
  }
}

/** What the session's transcript shows it received. Without a session there's nothing to read. */
export async function readTranscript(thread: Pick<Thread, "provider" | "sessionId" | "cwd">): Promise<Transcript> {
  if (!thread.sessionId) return { received: new Set(), compactedAt: null };
  switch (thread.provider) {
    case "claude":
      return readClaudeTranscript(thread.sessionId, thread.cwd);
    case "codex":
      return readCodexTranscript(thread.sessionId, thread.cwd);
  }
}

/** Names threads with whichever provider the utility model belongs to. */
export class ProviderTitler implements Titler {
  private titlers = { claude: new ClaudeTitler(), codex: new CodexTitler() };

  complete(system: string, prompt: string, signal: AbortSignal, model: import("./titler").CompletionModel): Promise<TitleReply> {
    return this.titlers[model.provider].complete(system, prompt, signal, model);
  }

  generate(context: TitleContext, signal: AbortSignal, model: { provider: ProviderId; model: string }): Promise<TitleReply> {
    return this.titlers[model.provider].generate(context, signal, model);
  }
}

/** Reads a provider's plan usage without a turn (see UsageRefresher). */
export function readPlanUsage(provider: ProviderId, signal: AbortSignal): Promise<import("./usageRefresh").PlanUsageReport | null> {
  switch (provider) {
    case "claude":
      return readClaudeUsage(signal);
    case "codex":
      return readCodexUsage(signal);
  }
}
