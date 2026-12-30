// Picks each provider's implementation of what the backend needs: a thread's session, reading a
// session's transcript, and one-shot calls such as naming threads.

import type { Thread } from "@shared/types";
import type { ForkPoint } from "@shared/forks";
import type { ProviderId } from "@shared/providers";
import { ClaudeRunner, readClaudeTranscript } from "./claude/runner";
import { copyClaudeSession } from "./claude/sessions";
import { askClaudeSide } from "./claude/side";
import { ClaudeTitler } from "./claude/titler";
import type { AccountLogin, SignInChecker } from "./accounts";
import { readClaudeSignIn, readClaudeUsage } from "./claude/usageReader";
import { CodexRunner, forkCodexSession, readCodexTranscript } from "./codex/runner";
import { askCodexSide } from "./codex/side";
import { CodexTitler } from "./codex/titler";
import { readCodexSignIn, readCodexUsage } from "./codex/usageReader";
import type { Transcript } from "./resume";
import type { SideAsker } from "./sideChat";
import type { AgentRunner, PlanUsageReport, RunnerHooks, SessionThread } from "./runner";
import type { CompletionModel, TitleContext, TitleReply, Titler } from "./titler";

export function createRunner(thread: SessionThread, hooks: RunnerHooks): AgentRunner {
  switch (thread.provider) {
    case "claude":
      return new ClaudeRunner(thread, hooks);
    case "codex":
      return new CodexRunner(thread, hooks);
  }
}

/** What the session's transcript shows it received. Without a session there's nothing to read. */
export async function readTranscript(thread: Pick<Thread, "provider" | "sessionId" | "cwd">, home?: string): Promise<Transcript> {
  if (!thread.sessionId) return { received: new Set(), compactedAt: null };
  switch (thread.provider) {
    case "claude":
      return readClaudeTranscript(thread.sessionId, thread.cwd, home);
    case "codex":
      return readCodexTranscript(thread.sessionId, thread.cwd, undefined, undefined, home);
  }
}

/**
 * Copies a session, up to the end of the turn that ended with the reply `uuid`, into a new one that a
 * thread can resume. Nothing runs, and the original stays as it is. Returns the new session's id.
 * `login` is the added account it's on, if it's on one.
 */
export async function forkSessionAt(provider: ProviderId, cwd: string, at: Pick<ForkPoint, "sessionId" | "uuid" | "codexTurnId">, login?: AccountLogin): Promise<string> {
  switch (provider) {
    case "claude":
      return copyClaudeSession(at.sessionId, cwd, at.uuid, undefined, login?.home);
    case "codex":
      return forkCodexSession(cwd, at, undefined, undefined, login);
  }
}

/** Asks a read-only copy of a session one question (see sideChat.ts). */
export const askSide: SideAsker = (request, hooks) => (request.provider === "claude" ? askClaudeSide : askCodexSide)(request, hooks);

/** Names threads with whichever provider the utility model belongs to. */
export class ProviderTitler implements Titler {
  private titlers = { claude: new ClaudeTitler(), codex: new CodexTitler() };

  complete(system: string, prompt: string, signal: AbortSignal, model: CompletionModel): Promise<TitleReply> {
    return this.titlers[model.provider].complete(system, prompt, signal, model);
  }

  generate(context: TitleContext, signal: AbortSignal, model: CompletionModel): Promise<TitleReply> {
    return this.titlers[model.provider].generate(context, signal, model);
  }
}

/** Reads a provider's plan usage without a turn (see UsageRefresher). */
export function readPlanUsage(provider: ProviderId, signal: AbortSignal, login?: AccountLogin): Promise<PlanUsageReport | null> {
  switch (provider) {
    case "claude":
      return readClaudeUsage(signal, login);
    case "codex":
      return readCodexUsage(signal, undefined, login);
  }
}

/** Asks a provider who is signed in, without a turn (see Accounts.verify). */
export const checkSignIn: SignInChecker = (provider, home, signal) => (provider === "claude" ? readClaudeSignIn : readCodexSignIn)(home, signal);
