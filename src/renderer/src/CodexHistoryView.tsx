import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { type CodexHistory, formatPercent, usageWindowLabel } from "@shared/types";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { codexDays, dayStart } from "./usageHistory";

const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format;
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format;
const rowClass = "grid grid-cols-[4rem_1fr_auto] items-center gap-3 py-2 text-xs tabular-nums";
const listClass = "mt-3 max-h-72 overflow-y-auto divide-y border-t";

interface CodexHistoryProps {
  history: CodexHistory;
  days: number;
  chosen: string | undefined;
  onChoose: (key: string) => void;
}

export function CodexHistoryView({ history, days, chosen, onChoose }: CodexHistoryProps) {
  const today = dayStart(Date.now());
  const { rows, windows } = useMemo(() => codexDays(history, days, today), [history, days, today]);
  const selected = windows.find((w) => w.key === chosen) ?? windows[0];
  const input = rows.reduce((sum, row) => sum + row.input, 0);
  const output = rows.reduce((sum, row) => sum + row.output, 0);
  const max = Math.max(...rows.map((row) => row.input + row.output));
  const day = (start: number) => start === today ? "Today" : date(start);

  return (
    <>
      <Card className="gap-0 px-4 py-4">
        <h2 className="text-sm font-medium">Token activity</h2>
        {max ? (
          <>
            <div className="mt-1 text-2xl font-semibold tabular-nums">{(input + output).toLocaleString()} tokens</div>
            <div className="mt-1 flex flex-wrap gap-x-4 text-xs tabular-nums">
              <span><span className="mr-1 inline-block size-2 rounded-sm bg-info" />{input.toLocaleString()} input</span>
              <span><span className="mr-1 inline-block size-2 rounded-sm bg-foreground/50" />{output.toLocaleString()} output</span>
            </div>
            <div className={listClass}>
              {rows.map(({ start, input, output }) => (
                <div className={rowClass} key={start}>
                  <span>{day(start)}</span>
                  <div className="flex h-2 overflow-hidden rounded-sm bg-muted">
                    <div className="bg-info" style={{ width: `${100 * input / max}%` }} />
                    <div className="bg-foreground/50" style={{ width: `${100 * output / max}%` }} />
                  </div>
                  <span className="min-w-16 text-right">{input + output ? (input + output).toLocaleString() : "—"}</span>
                </div>
              ))}
            </div>
          </>
        ) : <p className="mt-3 text-sm">No token counts recorded in these {days} days.</p>}
        <p className="mt-3 text-xs text-muted-foreground">
          {max ? "Input includes cached tokens. Output includes reasoning. A dash means no report. " : ""}
          Token counts start when Nimis begins tracking requests. Older turns can’t be reconstructed.
        </p>
      </Card>
      <Card className="gap-0 px-4 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Subscription usage</h2>
          {selected && (
            <Select value={selected.key} onValueChange={onChoose}>
              <SelectTrigger size="sm" aria-label="Plan window"><SelectValue /></SelectTrigger>
              <SelectContent>
                {windows.map(({ key, id, summary }) => (
                  <SelectItem key={key} value={key}>{usageWindowLabel(id)} {summary ? "summaries" : "limit"}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        {selected ? (
          <>
            <p className="mt-2 text-xs text-muted-foreground">
              {selected.summary
                ? "Older turn summaries may combine different limits. Times mark the last account update. The limit and its exact reading time are unverified."
                : "Last reading each day across your account, including usage outside Nimis. Expand a day to see readings and reset times."}
            </p>
            <div className={listClass} key={selected.key}>
              {rows.map(({ start, snapshots }) => {
                const samples = snapshots.get(selected.key);
                if (!samples?.length) return (
                  <div key={start} className={rowClass}><span>{day(start)}</span><span className="text-muted-foreground">No reading</span></div>
                );
                return <SnapshotDay key={start} day={day(start)} samples={samples} />;
              })}
            </div>
          </>
        ) : <p className="mt-3 text-sm">No subscription readings in these {days} days.</p>}
        <p className="mt-3 text-xs text-muted-foreground">
          Nimis keeps the last reading each minute. Usage can drop after a reset. Gaps mean no reading was saved.
        </p>
      </Card>
    </>
  );
}

/** Avoid rendering up to 90 days of minute readings inside collapsed rows. */
function SnapshotDay({ day, samples }: { day: string; samples: CodexHistory["snapshots"] }) {
  const [open, setOpen] = useState(false);
  const last = samples[samples.length - 1];
  return (
    <details className="group" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className={`${rowClass} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}>
        <span>{day}</span>
        <div className="h-2 overflow-hidden rounded-sm bg-muted">
          <div className="h-full bg-foreground/55" style={{ width: `${100 * last.utilization}%` }} />
        </div>
        <span className="flex min-w-16 items-center justify-end gap-2">
          {formatPercent(last.utilization)}
          <ChevronRight className="size-3 group-open:rotate-90" />
        </span>
      </summary>
      {open && <div className="max-h-48 overflow-y-auto pb-2 text-xs tabular-nums">
        {[...samples].reverse().map(({ at, utilization, resetsAt }) => (
          <div key={at} className="flex flex-wrap justify-between gap-1 py-1">
            <span>{time(at)} · {formatPercent(utilization)}</span>
            <span className="text-muted-foreground">{resetsAt === null ? "Reset unknown" : `Reset ${date(resetsAt)}, ${time(resetsAt)}`}</span>
          </div>
        ))}
      </div>}
    </details>
  );
}
