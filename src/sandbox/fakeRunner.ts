import { randomUUID } from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionMode, Thread } from "@shared/types";
import type { AgentRunner, RunnerHooks } from "../main/runner";

/**
 * A scripted stand-in for a Claude Code session, so the UI can be exercised in a browser
 * without spending tokens. What it does depends on words in each message:
 *
 * - "tool"  calls a Bash tool; in "Ask before tools" mode this raises an approval request
 * - "slow"  takes about 8 seconds, so Stop can be tested
 * - "fail"  ends the turn with an error result
 * - "long"  replies with a long multi-paragraph answer, to test scrolling
 * - anything else gets a short echo reply
 */
export class FakeRunner implements AgentRunner {
  private sessionId: string;
  private mode: PermissionMode;
  private queue: string[] = [];
  private busy = false;
  private cancelTurn: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private totalCost = 0;

  constructor(
    thread: Thread,
    private hooks: RunnerHooks,
  ) {
    this.sessionId = thread.sessionId ?? randomUUID();
    this.mode = thread.permissionMode;
  }

  send(text: string): void {
    this.queue.push(text);
    void this.drain();
  }

  async interrupt(): Promise<void> {
    this.cancelTurn?.();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
  }

  stop(): void {
    this.stopped = true;
    this.cancelTurn?.();
    this.hooks.onExit(null);
  }

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length && !this.stopped) await this.turn(this.queue.shift()!);
    this.busy = false;
  }

  private emit(message: Record<string, unknown>): void {
    if (!this.stopped) this.hooks.onMessage({ uuid: randomUUID(), session_id: this.sessionId, ...message } as unknown as SDKMessage);
  }

  private assistant(content: Record<string, unknown>[]): void {
    this.emit({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content } });
  }

  private async turn(text: string): Promise<void> {
    const startedAt = Date.now();
    const abort = new AbortController();
    this.cancelTurn = () => abort.abort();
    const wait = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        abort.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("interrupted"))), { once: true });
      });
    const lower = text.toLowerCase();
    let steps = 1;

    try {
      if (!this.started) {
        this.started = true;
        this.emit({ type: "system", subtype: "init", model: "fake-agent", cwd: "", tools: [], mcp_servers: [] });
      }
      await wait(lower.includes("slow") ? 8000 : 400);

      if (lower.includes("tool")) {
        steps++;
        const id = `toolu_${randomUUID().slice(0, 8)}`;
        const input = { command: "ls -la", description: "List files in the working directory" };
        this.assistant([{ type: "text", text: "Let me look at the files first." }, { type: "tool_use", id, name: "Bash", input }]);
        let allowed = true;
        let denial = "";
        if (this.mode === "default") {
          const decision = await this.hooks.requestApproval("Bash", input, id, "Fake agent asks for every tool call in this mode.", abort.signal);
          allowed = decision.behavior === "allow";
          if (decision.behavior === "deny") denial = decision.message;
        }
        if (abort.signal.aborted) throw new Error("interrupted");
        await wait(300);
        this.emit({
          type: "user",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                is_error: !allowed,
                content: allowed ? "total 8\ndrwxr-xr-x  4 you  staff  128 .\n-rw-r--r--  1 you  staff   12 README.md" : denial,
              },
            ],
          },
        });
        await wait(300);
        this.assistant([{ type: "text", text: allowed ? "There's a README.md here and nothing else." : "OK, I won't run that." }]);
      } else if (lower.includes("long")) {
        // Stream it in chunks like the real SDK's partial messages, then send the finished block.
        this.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
        for (let i = 0; i < LONG_REPLY.length; i += 24) {
          await wait(30);
          const text = LONG_REPLY.slice(i, i + 24);
          this.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
        }
        this.assistant([{ type: "text", text: LONG_REPLY }]);
      } else if (!lower.includes("fail")) {
        this.assistant([{ type: "text", text: `You said: ${text}` }]);
      }

      this.totalCost += 0.01;
      const failed = lower.includes("fail");
      this.emit({
        type: "result",
        subtype: failed ? "error_during_execution" : "success",
        is_error: failed,
        duration_ms: Date.now() - startedAt,
        num_turns: steps,
        total_cost_usd: this.totalCost,
      });
    } catch {
      this.emit({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: Date.now() - startedAt, num_turns: steps, total_cost_usd: this.totalCost });
    } finally {
      this.cancelTurn = null;
    }
  }
}

/** A long, markdown-heavy reply for checking rendering and scrolling. */
const LONG_REPLY = [
  "## Plan",
  "I looked through the repository. Here's what I'd change, in order:",
  "1. **Extract the parser** into `src/parse.ts` so it can be tested on its own.",
  "2. Replace the hand-rolled retry loop with a small `withRetry()` helper.",
  "3. Add tests for the edge cases below.",
  "",
  "### Edge cases",
  "- Empty input returns an empty list rather than throwing.",
  "- Inputs over 1 MB are streamed instead of buffered.",
  "- Windows line endings (`\\r\\n`) are normalized first.",
  "",
  "```ts",
  "export async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {",
  "  for (let i = 1; ; i++) {",
  "    try {",
  "      return await fn();",
  "    } catch (err) {",
  "      if (i >= attempts) throw err;",
  "      await new Promise((r) => setTimeout(r, 2 ** i * 100));",
  "    }",
  "  }",
  "}",
  "```",
  "",
  "| File | Change | Risk |",
  "| --- | --- | --- |",
  "| `src/parse.ts` | New module | Low |",
  "| `src/client.ts` | Uses `withRetry()` | Medium |",
  "",
  "> The retry change alters timing under load, so it's worth a quick look before merging.",
  "",
  ...Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: filler text for checking scrolling and wrapping. `.repeat(4) + "\n"),
].join("\n");
