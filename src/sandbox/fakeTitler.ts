import { PRIVATE_ASSISTANT_PROMPT, PRIVATE_PROMPT } from "../main/privateThreads";
import { SPOKEN_BRIEF_PROMPT } from "@shared/brief";
import { HEADLINE_PROMPT, readHeadline, replyHeadline } from "@shared/headline";
import { COMMIT_PR_PROMPT } from "../main/commitPr";
import { BRANCH_WORDS, type TitleContext, type TitleReply, type Titler } from "../main/titler";

export interface FakeTitlerOptions {
  /** Multiplies the delay; tests use a small value to run quickly. Default 1. */
  timeScale?: number;
  /** What each title reports it cost; null for a CLI that doesn't say. Default $0.002, about a real Haiku call. */
  costUsd?: number | null;
  /**
   * Also answer model headline calls (Settings.modelHeadlines): "Model: " and the reply's headline by
   * rule, or a failure when the reply says "noheadline". Any other one-shot call fails, as a model
   * that's unavailable would. Off by default,
   * so tests that expect no one-shot calls at all see none.
   */
  headlines?: boolean;
}

/** The fake agent's trigger words, which say nothing about what a thread is for. */
const TRIGGERS = new Set(["noheadline", "codeonly", "silent", "tool", "tools", "question", "agent", "slow", "fail", "apierror", "crash", "long", "notitle", "openpr", "mergepr", "closepr", "burn"]);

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
    if (options.headlines) this.complete = (system, prompt, signal) => this.headline(system, prompt, signal);
  }

  complete?: Titler["complete"];

  /** Every Commit & PR call it was given (the whole input), oldest first. */
  readonly commitPrRequests: string[] = [];

  /** Every headline call it was given (the reply as the prompt has it), oldest first. */
  readonly headlineRequests: string[] = [];

  private async headline(system: string, prompt: string, signal: AbortSignal): Promise<TitleReply> {
    if (system === PRIVATE_ASSISTANT_PROMPT) return { text: "Scripted reply to " + JSON.parse(prompt).messages.at(-1).text, costUsd: 0 };
    if (system === PRIVATE_PROMPT) return { text: "Scripted reply to " + JSON.parse(prompt).at(-1).text, costUsd: 0 };
    if (system === SPOKEN_BRIEF_PROMPT) {
      await this.wait(signal);
      const reply = JSON.parse(prompt) as string;
      if (reply.includes("noheadline")) throw new Error("Fake brief failed.");
      const text = reply.includes("Extract the parser") ? "I’d separate the parser, simplify retries and test the edge cases." : replyHeadline(reply);
      return { text, costUsd: this.costUsd };
    }
    if (system === COMMIT_PR_PROMPT) {
      // Commit & PR: a commit and PR named after the thread's first message, failing when it says "nocommitmodel".
      this.commitPrRequests.push(prompt);
      await this.wait(signal);
      if (/\bnocommitmodel\b/i.test(prompt)) throw new Error("The fake commit model failed, as asked.");
      const first = /<first_message>\n([^\n]*)/.exec(prompt)?.[1]?.trim() || "Update the project";
      const summary = first.charAt(0).toUpperCase() + first.slice(1).replace(/[.!]$/, "");
      const template = /<pr_template>/.test(prompt) ? "\n\n## Testing\n\nRan the fake checks." : "";
      return { text: `<commit>\n${summary}\n</commit>\n<title>${summary}</title>\n<body>\n## Summary\n\n${summary}.${template}\n</body>`, costUsd: this.costUsd };
    }
    if (system !== HEADLINE_PROMPT) throw new Error("The fake utility model only writes titles, headlines, commits and PRs.");
    this.headlineRequests.push(prompt);
    await this.wait(signal);
    const reply = prompt.replace(/^<reply>\n|\n<\/reply>$/g, "");
    if (/\bnoheadline\b/i.test(reply)) throw new Error("The fake headline model failed, as asked.");
    return { text: readHeadline(`Model: ${replyHeadline(reply)}`) ?? "Model headline", costUsd: this.costUsd };
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 1200 * this.timeScale);
      signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("Cancelled."))), { once: true });
    });
  }

  async generate(context: TitleContext, signal: AbortSignal): Promise<TitleReply> {
    return { text: await this.reply(context, signal), costUsd: this.costUsd };
  }

  private async reply(context: TitleContext, signal: AbortSignal): Promise<string> {
    this.requests.push(context);
    const latest = context.conversation.findLast((m) => m.role === "user")?.text ?? context.firstMessage;
    await this.wait(signal);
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
