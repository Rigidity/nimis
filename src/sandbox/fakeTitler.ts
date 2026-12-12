import { BRANCH_WORDS, type TitleContext, type TitleReply, type Titler } from "../main/titler";

export interface FakeTitlerOptions {
  /** Multiplies the delay; tests use a small value to run quickly. Default 1. */
  timeScale?: number;
  /** What each title reports it cost; null for a CLI that doesn't say. Default $0.002, about a real Haiku call. */
  costUsd?: number | null;
}

/** The fake agent's trigger words, which say nothing about what a thread is for. */
const TRIGGERS = new Set(["tool", "tools", "question", "agent", "slow", "fail", "apierror", "crash", "long", "notitle", "openpr", "mergepr", "closepr", "burn"]);

/**
 * A stand-in for the title model, so naming can be exercised without spending tokens. It names a
 * thread after the first few words (up to the length setting) of the latest message, skipping the
 * fake agent's trigger words, and its branch after the first BRANCH_WORDS of them. It
 * answers KEEP when that's the current title, and fails when the message says "notitle".
 */
export class FakeTitler implements Titler {
  private timeScale: number;
  private costUsd: number | null;
  /** Every request it was given, oldest first. */
  readonly requests: TitleContext[] = [];

  constructor(options: FakeTitlerOptions = {}) {
    this.timeScale = options.timeScale ?? 1;
    this.costUsd = options.costUsd === undefined ? 0.002 : options.costUsd;
  }

  async generate(context: TitleContext, signal: AbortSignal): Promise<TitleReply> {
    return { text: await this.reply(context, signal), costUsd: this.costUsd };
  }

  private async reply(context: TitleContext, signal: AbortSignal): Promise<string> {
    this.requests.push(context);
    const latest = context.conversation.findLast((m) => m.role === "user")?.text ?? context.firstMessage;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 1200 * this.timeScale);
      signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("Title generation was cancelled."))), { once: true });
    });
    if (/\bnotitle\b/i.test(latest)) throw new Error("The fake title model failed, as asked.");
    const words = latest
      .split(/\s+/)
      .map((w) => w.replace(/[^\p{L}\p{N}_-]/gu, ""))
      .filter((w) => w && !TRIGGERS.has(w.toLowerCase()))
      .slice(0, context.maxWords);
    if (!words.length) return context.allowKeep ? "KEEP" : "Fake thread";
    const title = words.join(" ");
    const named = title[0].toUpperCase() + title.slice(1);
    const branch = words.slice(0, BRANCH_WORDS).join("-").toLowerCase();
    return `NAME: ${context.allowKeep && named === context.currentTitle ? "KEEP" : named}\nBRANCH: ${branch}`;
  }
}
