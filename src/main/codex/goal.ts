import { isObj, type Json } from "./events";
import type { CodexConnection } from "./rpc";
import type { AgentRecord } from "../runner";

type End = Extract<AgentRecord, { kind: "turn-end" }>;
const BUDGET = 50000;

// One fresh, non-resumable provider session. Codex owns continuation. Until the
// final result, Nimis sees one busy worker, including the gap between turns.
export class NativeGoal {
  private count = 0;
  private active = false;
  private ended = false;
  private waiting?: NodeJS.Timeout;
  private result?: End;
  private objective = "";
  private terminal = false;
  private turn?: string;
  private startedByUs = false;
  private status = "paused";

  constructor(
    private conn: CodexConnection,
    private id: string,
    private report: (message: string) => void,
    private release: (end: End) => void,
    private fail: (error: Error) => void,
  ) {}

  private async request(method: string, fields: Json = {}) {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.conn.request<Json>("thread/goal/" + method, { threadId: this.id, ...fields }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Codex goal request timed out.")), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async prepare(objective: string) {
    // No mutation until the capability probe has succeeded. A failed probe
    // permits a single ordinary turn. Never retry after an ambiguous write.
    const probe = await this.request("get").catch(() => null);
    if (this.ended) return false;
    if (!probe || !("goal" in probe)) {
      this.report("Standard (native goals unavailable)");
      return false;
    }
    if (probe.goal !== null) throw new Error("Unexpected existing Codex goal.");
    this.objective = objective;
    const { goal } = await this.request("set", { objective, status: "paused", tokenBudget: BUDGET, origin: "automatic" });
    if (!this.matches(goal) || goal.status !== "paused") throw new Error("Codex could not prepare a bounded goal.");
    if (this.ended || this.terminal) throw new Error("Goal stopped before activation.");
    this.startedByUs = true;
    this.report("Codex goal");
    return true;
  }

  private matches(goal: unknown): goal is Json {
    return isObj(goal) && goal.threadId === this.id && goal.objective === this.objective && goal.tokenBudget === BUDGET;
  }

  async activate() {
    if (this.ended || this.terminal || this.result) return;
    this.active = true;
    const { goal } = await this.request("set", { status: "active", origin: "automatic" });
    if (!this.ended && !this.terminal) this.update(goal);
  }

  update(goal: unknown) {
    if (this.ended) return;
    if (!this.matches(goal)) return this.fail(new Error("Codex goal scope or budget changed."));
    if (!this.active && goal.status === "paused") return;
    if (goal.status === "active" && (!this.active || this.terminal)) return this.fail(new Error("Unexpected Codex goal activation."));
    this.status = String(goal.status);
    if (goal.status !== "active") {
      this.terminal = true;
      this.report("Codex · " + String(goal.status));
      if (this.waiting) this.finish();
    }
  }

  started(id: string) {
    if (id === this.turn) return;
    if (!this.startedByUs || this.ended || (this.count && (!this.waiting || this.terminal)) || ++this.count > 3) {
      this.fail(new Error("Unexpected Codex goal continuation."));
      return;
    }
    this.turn = id;
    clearTimeout(this.waiting);
    this.waiting = undefined;
  }

  completed(end: End, id: unknown) {
    if (this.ended) return;
    if (this.waiting || !this.turn || id !== this.turn) return this.fail(new Error("Unexpected Codex goal result."));
    const previous = this.result;
    this.result = previous ? {
      ...end, answers: [...(previous.answers ?? []), ...(end.answers ?? [])],
      turns: previous.turns + end.turns, durationMs: previous.durationMs + end.durationMs,
    } : end;
    if (!this.active || !end.ok || this.terminal || this.count >= 3) this.finish();
    else this.waiting = setTimeout(() => this.finish(), 3000);
  }

  private finish() {
    if (this.ended || !this.result) return;
    const result = this.result;
    this.ended = true;
    clearTimeout(this.waiting);
    void this.request("clear", { origin: "automatic" }).then(response => {
      if (response.cleared !== true) return this.fail(new Error("Could not confirm Codex goal cleanup."));
      if (result.ok && this.status !== "complete" && this.status !== "blocked") {
        this.release({ ...result, ok: false, failure: "Codex goal stopped before completion (" + this.status + ")." });
      } else this.release(result);
    }, this.fail);
  }

  stop() {
    clearTimeout(this.waiting);
    if (!this.ended && this.objective) void this.request("set", { status: "paused", origin: "automatic" }).catch(() => {});
    this.ended = true;
  }
}
