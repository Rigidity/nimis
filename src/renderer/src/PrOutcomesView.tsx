import { modelLabel, type ProviderId, providerLabel } from "@shared/providers";
import { modelOutcomes, type PrAverage, type PrOutcome, type PrWork } from "@shared/prOutcomes";
import { Card } from "@/components/ui/card";
import { count } from "./activity";
import { useCodexModels } from "./codexModels";
import { formatMeasure } from "./usageHistory";

const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format;
const tokens = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format;

/** Dollars for Claude and tokens for Codex, which are measured differently and never added together. */
export function formatAmount(provider: ProviderId, amount: number): string {
  return provider === "codex" ? `${tokens(amount)} tokens` : formatMeasure(amount, { kind: "cost" });
}

const PARTIAL = "Some of its usage is from before Nimis recorded models and isn't shown.";

/** What merged PRs took: averages for each model that implemented some, then each PR. */
export function PrOutcomesView({ prs, days }: { prs: PrOutcome[]; days: number }) {
  if (!prs.length) {
    return (
      <Card className="gap-0 px-4.5 py-4">
        <p className="text-sm">No merged PRs recorded in these {days} days.</p>
        <p className="mt-1 text-xs text-muted-foreground">A PR shows here once Nimis sees it merge while it's linked to a thread. PRs merged before this was added aren't included.</p>
      </Card>
    );
  }
  return (
    <>
      <ByModel prs={prs} />
      <Card className="gap-0 py-0">
        <h2 className="px-4.5 pt-3.5 pb-2 text-sm font-medium">{count(prs.length, "merged PR")}</h2>
        {prs.map((pr) => <PrRow key={pr.ref} pr={pr} />)}
        <p className="border-t px-4.5 py-3 text-xs text-muted-foreground">
          Each turn's usage is split evenly between the PRs its thread had linked and open at the time. Work done with none open counts toward the thread's next PR.
          Claude usage is at API prices and Codex usage is in tokens, so they're never added together. Dates are when Nimis saw the merge.
        </p>
      </Card>
    </>
  );
}

function ByModel({ prs }: { prs: PrOutcome[] }) {
  const codexModels = useCodexModels();
  const models = modelOutcomes(prs);
  if (!models.length) return null;
  return (
    <Card className="gap-0 py-0">
      <h2 className="px-4.5 pt-3.5 pb-2 text-sm font-medium">By model</h2>
      <table className="w-full text-left text-sm tabular-nums">
        <thead className="text-xs text-muted-foreground">
          <tr className="*:px-2 *:pb-2 *:align-bottom *:font-normal *:first:pl-4.5 *:last:pr-4.5">
            <th scope="col">Implemented by</th>
            <th scope="col">Usage per PR</th>
            <th scope="col">Review rounds</th>
            <th scope="col">Fixed later</th>
          </tr>
        </thead>
        <tbody>
          {models.map((m) => (
            <tr key={JSON.stringify([m.provider, m.model])} className="border-t *:px-2 *:py-2.5 *:align-top *:first:pl-4.5 *:last:pr-4.5">
              <th scope="row" className="font-normal">
                {name(m, codexModels)}
                <Covers>{count(m.prs, "PR")}</Covers>
              </th>
              <td><Average of={m.usage} none="Unknown" format={(n) => formatAmount(m.provider, n)} /></td>
              <td><Average of={m.reviewRounds} none="Not reported" format={(n) => n.toFixed(1)} /></td>
              <td>
                {m.fixedLater}
                <Covers>of {count(m.prs, "PR")}</Covers>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t px-4.5 py-3 text-xs text-muted-foreground">
        Harder tasks go to stronger models, so a difference between models can come from the tasks. A PR counts under each model that implemented it, with only that model's usage.
        Agents report review rounds and fixes, so a bug nobody reported doesn't show.
      </p>
    </Card>
  );
}

const name = ({ provider, model }: Pick<PrWork, "provider" | "model">, codexModels: ReturnType<typeof useCodexModels>) =>
  model ? modelLabel(model, codexModels) : `Unknown ${providerLabel(provider)} model`;

const Covers = ({ children }: { children: React.ReactNode }) => <span className="block text-xs text-muted-foreground">{children}</span>;

function Average({ of, none, format }: { of: PrAverage | null; none: string; format: (n: number) => string }) {
  if (!of) return <span className="text-muted-foreground">{none}</span>;
  return (
    <>
      {format(of.average)}
      <Covers>over {count(of.prs, "PR")}</Covers>
    </>
  );
}

function PrRow({ pr }: { pr: PrOutcome }) {
  const codexModels = useCodexModels();
  const title = pr.title ?? pr.ref;
  return (
    <div className="space-y-1 border-t px-4.5 py-2.5 text-sm">
      <div className="flex items-baseline gap-2">
        {pr.url ? (
          <a href={pr.url} target="_blank" rel="noreferrer" title={title} className="min-w-0 truncate hover:underline">{title}</a>
        ) : <span className="min-w-0 truncate" title={title}>{title}</span>}
        {pr.title && <span className="shrink-0 text-xs text-muted-foreground max-sm:hidden">{pr.ref}</span>}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{date(pr.mergedAt)}</span>
      </div>
      <ul className="flex flex-wrap gap-x-4 tabular-nums">
        {pr.work.map((w) => (
          <li key={JSON.stringify([w.provider, w.model, w.role])}>
            {name(w, codexModels)} {formatAmount(w.provider, w.amount)}
            {w.role === "reviewing" && <span className="text-muted-foreground"> reviewing</span>}
          </li>
        ))}
        {!pr.work.length && !pr.partial && <li className="text-muted-foreground">Usage unknown</li>}
      </ul>
      <p className="text-xs text-muted-foreground">
        {pr.reviewRounds === null ? "Review rounds not reported" : count(pr.reviewRounds, "review round")}
        {pr.fixedBy.length > 0 && ` · Fixed later by ${pr.fixedBy.join(", ")}`}
        {pr.partial && ` · ${PARTIAL}`}
      </p>
    </div>
  );
}
