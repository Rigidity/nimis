import type { ProviderId } from "./providers";
import type { LinkRole } from "./types";

/** What one model used on a PR in one role. */
export interface PrWork {
  provider: ProviderId;
  /** Null when Nimis couldn't tell. */
  model: string | null;
  role: LinkRole;
  /** Dollars at API prices for Claude, tokens for Codex. The two are never added together. */
  amount: number;
}

/** What a PR that Nimis saw merge took (see src/main/prOutcomes.ts for how usage is split). */
export interface PrOutcome {
  /** "owner/repo#12". */
  ref: string;
  url: string | null;
  title: string | null;
  /** When Nimis saw it merged. */
  mergedAt: number;
  work: PrWork[];
  /** Some of its usage is from before Nimis recorded models, and isn't in `work`. */
  partial: boolean;
  /** As agents reported it. Null when none did. */
  reviewRounds: number | null;
  /** Merged PRs that agents reported as fixing a bug this one introduced. */
  fixedBy: string[];
}

/** An average, with how many PRs it's over. */
export interface PrAverage {
  average: number;
  prs: number;
}

/** The merged PRs a model implemented. One that several models worked on counts under each. */
export interface ModelOutcome {
  provider: ProviderId;
  model: string | null;
  prs: number;
  /** The model's own usage per PR, over the PRs whose usage was all recorded. Null when there are none. */
  usage: PrAverage | null;
  /** Null when nobody reported any. */
  reviewRounds: PrAverage | null;
  /** How many of the PRs have a reported fix. */
  fixedLater: number;
}

const average = (values: number[]): PrAverage | null =>
  values.length ? { average: values.reduce((a, b) => a + b, 0) / values.length, prs: values.length } : null;

/** Per model that implemented any of the PRs, those with the most PRs first within each provider. */
export function modelOutcomes(prs: readonly PrOutcome[]): ModelOutcome[] {
  const byModel = new Map<string, { work: PrWork; pr: PrOutcome }[]>();
  for (const pr of prs) {
    for (const work of pr.work) {
      if (work.role !== "implementing") continue;
      const key = JSON.stringify([work.provider, work.model]);
      byModel.set(key, [...(byModel.get(key) ?? []), { work, pr }]);
    }
  }
  return [...byModel.values()]
    .map((rows): ModelOutcome => ({
      provider: rows[0].work.provider,
      model: rows[0].work.model,
      prs: rows.length,
      usage: average(rows.filter((r) => !r.pr.partial).map((r) => r.work.amount)),
      reviewRounds: average(rows.flatMap((r) => r.pr.reviewRounds ?? [])),
      fixedLater: rows.filter((r) => r.pr.fixedBy.length).length,
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || b.prs - a.prs || (a.model ?? "").localeCompare(b.model ?? ""));
}
