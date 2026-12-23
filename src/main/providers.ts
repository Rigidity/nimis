// Picks each provider's implementation of what the backend needs: a thread's session, reading a
// session's transcript, and one-shot calls such as naming threads.

import { forkSession } from "@anthropic-ai/claude-agent-sdk";
import type { Thread } from "@shared/types";
import type { ForkPoint } from "@shared/forks";
import type { ProviderId } from "@shared/providers";
import { ClaudeRunner, readClaudeTranscript } from "./claude/runner";
import { askClaudeSide } from "./claude/side";
import { ClaudeTitler } from "./claude/titler";
import { readClaudeUsage } from "./claude/usageReader";
import { CodexRunner, forkCodexSession, readCodexTranscript } from "./codex/runner";
import { askCodexSide } from "./codex/side";
import { CodexTitler } from "./codex/titler";
import { readCodexUsage } from "./codex/usageReader";
import type { Transcript } from "./resume";
import type { SideAsker } from "./sideChat";
import type { AgentRunner, PlanUsageReport, RunnerHooks } from "./runner";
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

/**
 * Copies a session, up to the end of the turn that ended with the reply `uuid`, into a new one that a
 * thread can resume. Nothing runs, and the original stays as it is. Returns the new session's id.
 */
export async function forkSessionAt(provider: ProviderId, cwd: string, at: Pick<ForkPoint, "sessionId" | "uuid" | "codexTurnId">): Promise<string> {
  switch (provider) {
    case "claude":
      return (await forkSession(at.sessionId, { dir: cwd, upToMessageId: at.uuid })).sessionId;
    case "codex":
      return forkCodexSession(cwd, at);
  }
}

/** Asks a read-only copy of a session one question (see sideChat.ts). */
export const askSide: SideAsker = (request, hooks) => (request.provider === "claude" ? askClaudeSide : askCodexSide)(request, hooks);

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
export function readPlanUsage(provider: ProviderId, signal: AbortSignal): Promise<PlanUsageReport | null> {
  switch (provider) {
    case "claude":
      return readClaudeUsage(signal);
    case "codex":
      return readCodexUsage(signal);
  }
}
