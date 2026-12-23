import type { DatabaseSync } from "node:sqlite";
import { isProviderId, PROVIDERS, PROVIDER_IDS, type ProviderId } from "../shared/providers.ts";

type Provider = ProviderId | "unknown";

interface Merge {
  at: number;
  planResult: number | null;
}

interface Turn {
  thread: string;
  seq: number;
  ok: number;
  at: number;
  duration: number | null;
  requests: number | null;
  usd: number | null;
  plan: number;
  share: number | null;
  reported: number | null;
  utilization: number | null;
  reset: number | null;
  concurrent?: boolean;
}

// A thread can move between providers. Each switch names the one that did the work since the switch before.
// So does a rollback to before one. One that never got to work and went back (resumed) did none.
const switches = `switches AS MATERIALIZED (
    SELECT thread_id, seq, json_extract(json,'$.from.provider') provider, json_extract(json,'$.resumed') resumed
    FROM events WHERE json_extract(json,'$.kind') IN ('provider-switched','rolled-back') AND json_extract(json,'$.from.provider') IS NOT NULL
  )`;
const providerThen = `coalesce((SELECT s.provider FROM switches s WHERE s.thread_id=e.thread_id AND s.seq>e.seq ORDER BY s.seq LIMIT 1), t.provider)`;

// Project only accounting fields. A stopped result can have an interruption marker
// between the usage snapshot and the result. Never pair across another event.
const history = `
  WITH ${switches}
  SELECT e.thread_id thread, e.seq, t.assistant, ${providerThen} provider, e.at, json_extract(e.json,'$.ok') ok, json_extract(e.json,'$.kind') kind,
    json_extract(e.json,'$.provider') target, json_extract(e.json,'$.model') model,
    json_extract(e.json,'$.durationMs') duration, json_extract(e.json,'$.turns') requests,
    json_extract(e.json,'$.turnCostUsd') usd, u.seq IS NOT NULL plan,
    json_extract(u.json,'$.shares.seven_day') share, json_extract(u.json,'$.usage.at') reported,
    json_extract(w.value,'$.utilization') utilization, json_extract(w.value,'$.resetsAt') reset
  FROM events e JOIN threads t ON t.id=e.thread_id
  LEFT JOIN events p ON p.thread_id=e.thread_id AND p.seq=e.seq-1
  LEFT JOIN events u ON u.thread_id=e.thread_id
    AND u.seq=e.seq-CASE WHEN json_extract(p.json,'$.kind')='interrupted' THEN 2 ELSE 1 END
    AND json_extract(u.json,'$.kind')='usage'
  -- Ambiguous windows must not duplicate the turn or its cost.
  LEFT JOIN json_each(u.json,'$.usage.windows') w ON w.key=(
    SELECT min(key) FROM json_each(u.json,'$.usage.windows')
    WHERE json_extract(value,'$.id')='seven_day' HAVING count(*)=1
  )
  WHERE json_extract(e.json,'$.kind')='turn-end'
     OR (t.assistant=1 AND json_extract(e.json,'$.kind') IN ('new-session','session'))
  ORDER BY e.thread_id,e.seq`;

// A PR can appear on several threads. Keep its first observation only, excluding
// cross-provider duplicates from both providers' numerators. One from a thread
// that worked on both providers counts as such a duplicate.
const completions = `
  WITH ${switches}, observations AS (
    SELECT e.at, e.thread_id thread, e.seq, lower(json_extract(l.value,'$.ref')) ref,
      CASE WHEN EXISTS (SELECT 1 FROM switches s WHERE s.thread_id=e.thread_id AND s.seq<e.seq
        AND s.resumed IS NULL AND s.provider<>${providerThen}) THEN 'both' ELSE ${providerThen} END provider
    FROM events e JOIN threads t ON t.id=e.thread_id, json_each(e.json,'$.links') l
    WHERE json_extract(e.json,'$.kind')='auto-settled' AND t.assistant=0
      AND json_extract(l.value,'$.kind')='github-pr' AND json_extract(l.value,'$.role')='implementing'
      AND json_extract(l.value,'$.state')='merged' AND length(json_extract(l.value,'$.ref'))>0
  ), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY ref ORDER BY at, thread, seq) position,
      min(provider) OVER (PARTITION BY ref) firstProvider,
      max(provider) OVER (PARTITION BY ref) lastProvider
    FROM observations
  )
  SELECT at, thread, seq, CASE WHEN firstProvider=lastProvider THEN provider END provider
  FROM ranked WHERE position=1`;

const valid = (value: number | null): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const round = (n: number) => Number(n.toFixed(4));

function summarize(turns: Turn[]) {
  const costs = turns.filter((t) => valid(t.usd));
  const noPlanCosts = costs.filter((t) => !t.plan);
  const shares = turns.filter((t) => t.plan && valid(t.share));
  const requests = turns.filter((t) => valid(t.requests) && t.requests > 0);
  return {
    results: turns.length,
    reportedSteps: requests.length ? requests.reduce((sum, t) => sum + t.requests!, 0) : null,
    missingSteps: turns.length - requests.length,
    overlappingResults: turns.filter((t) => t.concurrent).length,
    unknownDuration: turns.filter((t) => !valid(t.duration) || !t.duration).length,
    withoutPlanSnapshot: turns.filter((t) => !t.plan).length,
    directListUsd: costs.length ? round(costs.reduce((sum, t) => sum + t.usd!, 0)) : null,
    ofWhichWithoutPlanUsd: noPlanCosts.length ? round(noPlanCosts.reduce((sum, t) => sum + t.usd!, 0)) : null,
    missingDirectCost: turns.length - costs.length,
    estimatedWeeklyPoints: shares.length ? round(100 * shares.reduce((sum, t) => sum + t.share!, 0)) : null,
    estimatedResults: shares.length,
  };
}

function weekly(turns: Turn[], merged: Merge[]) {
  const spans: { start: number; end: number; reset: number; first: number; last: number; reason: string }[] = [];
  let current: (typeof spans)[number] | undefined;
  let missing = 0;
  let latest = -1;
  for (const t of turns.toSorted((a, b) => a.at - b.at)) {
    const { reported, utilization, reset } = t;
    if (!valid(reported) || reported < latest || reported > t.at || !valid(reset) || reset <= t.at || !valid(utilization) || utilization > 1) {
      missing++;
      latest = Math.max(latest, t.at);
      current = undefined;
      continue;
    }
    // Never backdate a new span into an earlier one using a cached reading.
    if (!current && reported === latest) continue;
    latest = reported;
    if (!current || reset !== current.reset || utilization < current.last) {
      const reason = current ? (reset !== current.reset ? "reset time changed" : "meter fell") : missing ? "data gap" : "first reading";
      current = { start: reported, end: reported, reset, first: utilization, last: utilization, reason };
      spans.push(current);
    } else {
      current.end = reported;
      current.last = utilization;
    }
  }
  return {
    missingWeekly: missing,
    spans: spans.map(({ start, end, first, last, reason }) => {
      const points = round((last - first) * 100);
      const observed = merged.filter(({ at }) => start < at && at <= end);
      const eligible = observed.filter(({ planResult }) => planResult !== null && planResult > start).length;
      return {
        reason, from: new Date(start).toISOString(), to: new Date(end).toISOString(),
        sharedPlanPoints: points, observedMerges: observed.length, eligibleMerges: eligible,
        // As with calibration, avoid ratios dominated by a rounded meter tick.
        mergesPerPoint: end > start && points >= 3 ? round(eligible / points) : null,
      };
    }),
  };
}

export function efficiency(db: DatabaseSync) {
  const groups = new Map<Provider, { assistant: Turn[]; workers: Turn[]; merged: Merge[] }>();
  function group(provider: Provider) {
    if (!groups.has(provider)) groups.set(provider, { assistant: [], workers: [], merged: [] });
    return groups.get(provider)!;
  }
  // Assistant handoffs can change provider. Before the first handoff only
  // recognize a provider from a session's model, never from today's setting.
  let assistant: Provider = "unknown";
  let handoff = false;
  for (const row of db.prepare(history).iterate()) {
    if (row.kind === "new-session") {
      handoff = true;
      assistant = isProviderId(row.target) ? row.target : "unknown";
    } else if (row.kind === "session") {
      const model = row.model;
      if (!handoff && typeof model === "string") {
        assistant = PROVIDER_IDS.find((id) => PROVIDERS[id].modelPrefixes.some((prefix) => model.startsWith(prefix))) ?? "unknown";
      }
    } else {
      const provider = row.assistant ? assistant : isProviderId(row.provider) ? row.provider : "unknown";
      group(provider)[row.assistant ? "assistant" : "workers"].push(row as unknown as Turn);
    }
  }
  // Sequence breaks ties when a new turn ends in the same millisecond as settlement.
  for (const row of db.prepare(completions).iterate()) {
    const provider = group(isProviderId(row.provider) ? row.provider : "unknown");
    const at = Number(row.at);
    const last = provider.workers.findLast((t) => t.thread === row.thread && t.seq < Number(row.seq));
    provider.merged.push({ at, planResult: last?.plan && last.ok && last.at <= at ? last.at : null });
  }
  return Object.fromEntries(Array.from(groups, ([provider, { assistant, workers, merged }]) => {
    const turns = [...assistant, ...workers];
    // Mark both sides of an overlap, including nested turns.
    let longest: Turn | undefined;
    const start = (t: Turn) => t.at - t.duration!;
    for (const t of turns.filter((t) => valid(t.duration) && t.duration).sort((a, b) => start(a) - start(b))) {
      if (longest && start(t) < longest.at) longest.concurrent = t.concurrent = true;
      if (!longest || t.at > longest.at) longest = t;
    }
    const coordination = summarize(assistant);
    const work = summarize(workers);
    const steps = (coordination.reportedSteps ?? 0) + (work.reportedSteps ?? 0);
    return [provider, {
      assistant: coordination, workers: work,
      assistantPercentOfReportedSteps: steps && !coordination.missingSteps && !work.missingSteps ? round(100 * (coordination.reportedSteps ?? 0) / steps) : null,
      retainedMergedPRs: merged.length,
      ...(provider !== "unknown" && weekly(turns, merged)),
    }];
  }));
}
