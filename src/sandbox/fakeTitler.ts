import type { TitleContext, Titler } from "../main/titler";

export interface FakeTitlerOptions {
  /** Multiplies the delay; tests use a small value to run quickly. Default 1. */
  timeScale?: number;
}

/** The fake agent's trigger words, which say nothing about what a thread is for. */
const TRIGGERS = new Set(["tool", "tools", "agent", "slow", "fail", "apierror", "crash", "long", "notitle"]);

/**
 * A stand-in for the title model, so naming can be exercised without spending tokens. It names a
 * thread after the first few words of the latest message (skipping the fake agent's trigger words),
 * answers KEEP when that's the current title, and fails when the message says "notitle".
 */
export class FakeTitler implements Titler {
  private timeScale: number;
  /** Every request it was given, oldest first. */
  readonly requests: TitleContext[] = [];

  constructor(options: FakeTitlerOptions = {}) {
    this.timeScale = options.timeScale ?? 1;
  }

  async generate(context: TitleContext, signal: AbortSignal): Promise<string> {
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
      .slice(0, 5);
    if (!words.length) return context.allowKeep ? "KEEP" : "Fake thread";
    const title = words.join(" ");
    const named = title[0].toUpperCase() + title.slice(1);
    return context.allowKeep && named === context.currentTitle ? "KEEP" : named;
  }
}
