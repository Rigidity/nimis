// What each merged PR took: the usage of the threads linked to it, by model, with the review rounds and
// later fixes that agents report. It's kept apart from thread_links, which go when cleanup deletes their
// thread.
//
// How usage is split: a turn counts toward the PRs its thread had linked that were still open while it
// ran, evenly. With none open, it counts toward the thread's next PR, since work comes before its PR. A
// thread with no PRs of its own counts as the thread that started it. A PR closed without merging is as
// if the thread never had it. Assistants' own turns aren't counted: they coordinate many things at once.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { PrOutcome } from "@shared/prOutcomes";
import { modelOutcomes } from "@shared/prOutcomes";
import type { ProviderId } from "@shared/providers";
import type { LinkRole } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import type { Backend } from "./backend";
import type { FoundLink, LinkRecord } from "./links";
import type { DefineTool } from "./mcp";

/** A PR a thread worked on. */
interface Linked {
  pr: string;
  threadId: string;
  role: LinkRole;
  linkedAt: number;
  /** When it was seen merged. */
  mergedAt: number | null;
}

/** One turn's usage. `threadId` is the thread whose PRs it counts toward. */
interface Turn {
  threadId: string;
  provider: ProviderId;
  /** Null when it wasn't recorded, as for turns from before this. */
  model: string | null;
  startedAt: number;
  at: number;
  amount: number;
}

/** Links to PRs a thread worked on. One made only after the PR merged is just a reference. */
const WORKED = "pr_threads JOIN prs USING (pr) WHERE state IS NOT 'closed' AND (merged_at IS NULL OR linked_at < merged_at)";

/** The PRs a turn counts toward, given its thread's in the order they were linked. */
export function prsOfTurn(turn: Pick<Turn, "startedAt" | "at">, linked: readonly Linked[]): Linked[] {
  const open = linked.filter((l) => l.linkedAt <= turn.at && (l.mergedAt === null || l.mergedAt > turn.startedAt));
  return open.length ? open : linked.filter((l) => l.linkedAt > turn.at).slice(0, 1);
}

export class PrOutcomes {
  constructor(private readonly db: DatabaseSync) {}

  /** Follows a thread's link. Call it just before the link is saved. */
  track(link: LinkRecord): void {
    if (link.kind !== "github-pr") return;
    const pr = prIdentity(link.ref)!;
    const before = this.db.prepare("SELECT state FROM thread_links WHERE id = ?").get(link.id)?.state;
    // It merged since the last look if it's tracked, and this link or one that's still checked had it unmerged.
    // If not, it may have merged long ago, so the link is a reference.
    const justMerged = () => this.db
      .prepare(`SELECT 1 FROM prs JOIN thread_links l ON pr_key(l.ref) = pr JOIN threads t ON t.id = l.thread_id
        WHERE pr = ? AND l.kind = 'github-pr' AND l.state <> 'merged' AND NOT l.dismissed AND (l.id = ? OR t.settled_at IS NULL)`)
      .get(pr, link.id) !== undefined;
    const mergedAt = link.state !== "merged" ? null : justMerged() ? link.updatedAt : link.createdAt;
    // A settled thread's link can be out of date, so only a change in it says anything new.
    this.db
      .prepare(`INSERT INTO prs (pr, ref, title, state, merged_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (pr) DO UPDATE SET title = coalesce(excluded.title, title), merged_at = coalesce(merged_at, excluded.merged_at),
          state = CASE WHEN ? THEN excluded.state ELSE state END`)
      .run(pr, link.ref, link.title, link.state, mergedAt, link.state && link.state !== before ? 1 : 0);
    if (link.dismissed) {
      this.db.prepare("DELETE FROM pr_threads WHERE pr = ? AND thread_id = ?").run(pr, link.threadId);
      return;
    }
    this.db
      .prepare(`INSERT INTO pr_threads (pr, thread_id, role, linked_at) SELECT ?1, id, ?3, ?4 FROM threads WHERE id = ?2 AND NOT assistant
        ON CONFLICT (pr, thread_id) DO UPDATE SET role = excluded.role`)
      .run(pr, link.threadId, link.role, link.createdAt);
  }

  /** A merge is final even after the thread that observed it goes away. */
  wasMerged(pr: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM prs WHERE pr = ? AND merged_at IS NOT NULL").get(pr);
  }

  /** When each PR a thread worked on was seen merged, for those at or after `since`. */
  mergedSince(since: number): Record<string, number> {
    const rows = this.db.prepare(`SELECT pr, merged_at FROM ${WORKED} AND merged_at >= ?`).all(since);
    return Object.fromEntries(rows.map((r) => [String(r.pr), Number(r.merged_at)]));
  }

  /** The PRs seen merged at or after `since` that a thread worked on, newest first. */
  list(since: number): PrOutcome[] {
    const outcomes = new Map<string, PrOutcome>();
    for (const r of this.db
      .prepare(`SELECT * FROM prs WHERE merged_at >= ? AND pr IN (SELECT pr FROM ${WORKED}) ORDER BY merged_at DESC, pr`)
      .all(since)) {
      const ref = String(r.ref);
      outcomes.set(String(r.pr), {
        ref, url: `https://github.com/${ref.replace("#", "/pull/")}`, title: r.title as string | null, mergedAt: Number(r.merged_at),
        work: [], partial: false, reviewRounds: r.review_rounds as number | null, fixedBy: [],
      });
    }
    if (!outcomes.size) return [];
    for (const r of this.db.prepare("SELECT f.ref, j.value AS pr FROM prs f, json_each(f.fixes) j WHERE f.merged_at IS NOT NULL ORDER BY f.merged_at").all()) {
      outcomes.get(String(r.pr))?.fixedBy.push(String(r.ref));
    }
    const linked = new Map<string, Linked[]>();
    for (const row of this.db
      .prepare(`SELECT pr, thread_id AS threadId, role, linked_at AS linkedAt, merged_at AS mergedAt FROM ${WORKED} ORDER BY linked_at, pr_threads.rowid`)
      .all() as unknown as Linked[]) {
      linked.set(row.threadId, [...(linked.get(row.threadId) ?? []), row]);
    }
    for (const turn of this.turns([...outcomes.keys()])) {
      const prs = prsOfTurn(turn, linked.get(turn.threadId)!);
      for (const { pr, role } of prs) {
        const outcome = outcomes.get(pr);
        if (!outcome) continue;
        if (turn.model === null) {
          outcome.partial = true;
          continue;
        }
        const work = outcome.work.find((w) => w.provider === turn.provider && w.model === turn.model && w.role === role);
        if (work) work.amount += turn.amount / prs.length;
        else outcome.work.push({ provider: turn.provider, model: turn.model, role, amount: turn.amount / prs.length });
      }
    }
    return [...outcomes.values()];
  }

  /** The turns of every thread linked to one of `prs`, and of the threads that count as one of those. */
  private turns(prs: string[]): Turn[] {
    return this.db
      .prepare(`WITH RECURSIVE counted(id, thread_id) AS (
          SELECT thread_id, thread_id FROM ${WORKED} AND pr IN (SELECT value FROM json_each(?))
          UNION SELECT l.thread_id, c.thread_id FROM thread_leads l JOIN counted c ON l.lead_id = c.id
            WHERE l.thread_id NOT IN (SELECT thread_id FROM ${WORKED})
        )
        SELECT c.thread_id AS threadId, u.provider, u.model, coalesce(u.started_at, u.at) AS startedAt, u.at, u.cost_usd AS amount
        FROM turn_usage u JOIN counted c ON c.id = u.thread_id WHERE u.provider <> 'codex'
        UNION ALL
        SELECT c.thread_id, 'codex', r.model, min(r.at), max(r.at), sum(r.input + r.output)
        FROM counted c JOIN codex_requests r ON r.thread_id = c.id GROUP BY c.id, r.turn_id, r.model`)
      .all(JSON.stringify(prs)) as unknown as Turn[];
  }

  /** The PRs a thread implements whose review rounds nobody has reported. */
  unreported(threadId: string): string[] {
    return this.db
      .prepare(`SELECT ref FROM ${WORKED} AND thread_id = ? AND role = 'implementing' AND review_rounds IS NULL ORDER BY linked_at`)
      .all(threadId)
      .map((r) => String(r.ref));
  }

  /** Saves what an agent reported about a PR, replacing what was reported before. `parse` reads a PR as `link` does. */
  record(report: OutcomeReport, parse: (target: string) => FoundLink): string {
    const { reviewRounds, fixes } = report;
    if (reviewRounds === undefined && fixes === undefined) throw new Error("Give reviewRounds, fixes or both.");
    const github = (target: string) => {
      const found = parse(target);
      if (found.kind === "jira") throw new Error(`${found.ref} is a Jira ticket, not a PR.`);
      return { ref: found.ref, pr: prIdentity(found.ref)! };
    };
    const { ref, pr } = github(report.pr);
    const known = (key: string) => this.db.prepare(`SELECT 1 FROM ${WORKED} AND pr = ?`).get(key) !== undefined;
    if (!known(pr)) throw new Error(`No thread on this computer has worked on ${ref}. Link a PR while it's open with link, or record this on the computer whose thread worked on it.`);
    const fixed = fixes && [...new Map(fixes.map(github).map((f) => [f.pr, f])).values()];
    if (fixed?.some((f) => f.pr === pr)) throw new Error("A PR can't fix itself. fixes lists earlier PRs.");
    if (reviewRounds !== undefined) this.db.prepare("UPDATE prs SET review_rounds = ? WHERE pr = ?").run(reviewRounds, pr);
    if (fixed) this.db.prepare("UPDATE prs SET fixes = ? WHERE pr = ?").run(JSON.stringify(fixed.map((f) => f.pr)), pr);
    const untracked = fixed?.filter((f) => !known(f.pr)).map((f) => f.ref) ?? [];
    return [
      `Recorded for ${ref}.`,
      ...(untracked.length ? [`No thread on this computer has worked on ${untracked.join(", ")}, so the fix won't show there. Check the number.`] : []),
    ].join(" ");
  }
}

const reportShape = {
  pr: z.string().describe("The PR this is about: a URL, owner/repo#12 or #12. A thread on this computer must have it linked."),
  reviewRounds: z.number().int().min(0).max(100).optional()
    .describe("Total review rounds so far. Reviewers working in parallel on the same revision are one round. 0 if it wasn't reviewed. Omit if you don't know."),
  fixes: z.array(z.string()).max(20).optional()
    .describe("Earlier PRs that introduced a bug this PR fixes. Only ones you traced the bug to. Replaces the list reported before, so [] clears it."),
};
export type OutcomeReport = z.infer<z.ZodObject<typeof reportShape>>;

export const outcomeTools = (def: DefineTool) => ({
  record_pr_outcome: def({
    description:
      "Record how many review rounds a PR took, or which earlier PRs' bugs it fixes, for the user's usage history and for choosing models (get_usage). Call it when a PR you made or coordinated is ready, and again if that changes. Report what happened. Never estimate from titles or dates.",
    shape: reportShape,
    run: ({ backend, self }, report) => backend.recordPrOutcome(self, report),
  }),
});

/** How far back get_usage looks. */
const SUMMARY_DAYS = 90;

/** What merged PRs took by the model that implemented them, for get_usage. */
export function outcomeSummary(backend: Backend) {
  const models = modelOutcomes(backend.getPrOutcomes(backend.now() - SUMMARY_DAYS * 86_400_000));
  if (!models.length) return { mergedPrs: `No usage by model recorded for PRs merged in the last ${SUMMARY_DAYS} days.` };
  const round = (n: number, places: number) => Number(n.toFixed(places));
  return {
    mergedPrs: {
      days: SUMMARY_DAYS,
      note: "By the model that implemented them. Harder tasks go to stronger models, so don't compare models directly. A reviewer that wasn't linked to the PR counts as implementing it. Claude sub-agents count under their thread's model. Codex sub-agents and turns that ended without a cost aren't included.",
      models: models.map((m) => ({
        model: m.model,
        prs: m.prs,
        usagePerPr: m.usage ? { [m.provider === "codex" ? "tokens" : "usd"]: round(m.usage.average, m.provider === "codex" ? 0 : 2), prs: m.usage.prs } : "unknown",
        reviewRounds: m.reviewRounds ? { average: round(m.reviewRounds.average, 1), prs: m.reviewRounds.prs } : "not reported",
        prsWithReportedFix: m.fixedLater,
      })),
    },
  };
}
