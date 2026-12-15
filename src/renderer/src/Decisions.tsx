import { useState } from "react";
import { showError } from "./errors";
import { CircleCheck } from "lucide-react";
import type { Project } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { isHidden, type Decision, type Hidden } from "./decisionView";
import { FormPage } from "./FormParts";
import { clockTime, timeAgoPhrase, useMinuteTick } from "./time";

export function DecisionsView(props: {
  decisions: readonly Decision[];
  projects: readonly Project[];
  openThread: (threadId: string) => void;
  hidden: Hidden;
  setHidden: (next: Hidden) => void;
  trackedWorkError: string;
}) {
  useMinuteTick();
  const { decisions, hidden, openThread } = props;
  const projects = new Map(props.projects.map(p => [p.id, p]));
  const visible = decisions.filter(d => !isHidden(d, hidden));
  const later = decisions.filter(d => isHidden(d, hidden));

  function hide(d: Decision, until?: number) {
    const next: Hidden = {};
    for (const row of later) next[row.visibilityKey!] = hidden[row.visibilityKey!];
    if (until) next[d.visibilityKey!] = until;
    else delete next[d.visibilityKey!];
    props.setHidden(next);
  }

  return (
    <FormPage title="Decisions" subtitle="Snooze or dismiss to hide a decision on this device. Neither approves anything or closes work.">
      {props.trackedWorkError && <p className="text-sm text-destructive">Couldn't refresh decisions. {props.trackedWorkError}</p>}
      {!visible.length ? (
        <Card className="items-center gap-2 py-8 text-muted-foreground">
          <CircleCheck className="size-6" />
          <p>Nothing waiting right now.</p>
        </Card>
      ) : (
        <Card className="gap-0 py-0">
          {visible.map((d) => {
            if (d.work) {
              const { worker, ship } = d.work;
              return <WorkRow key={JSON.stringify([d.visibilityKey, ship])} work={d.work}
                project={worker && projects.get(worker.projectId)?.name}
                review={() => openThread(worker?.id ?? d.thread.id)}
                discuss={() => openThread(d.thread.id)}
                hide={until => hide(d, until)} stale={!!props.trackedWorkError} />;
            }
            const KIND = { approval: "Approval", question: "Question", work: "Work" };
            const project = projects.get(d.thread.projectId);
            return (
              <div key={d.key} className="flex wrap-anywhere items-start gap-3 border-b px-4.5 py-3.5 last:border-b-0">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">{KIND[d.kind]}</Badge>
                    <span className="text-sm font-medium">{d.action}</span>
                  </div>
                  {d.detail && <p className="text-sm break-words text-foreground/80">{d.detail}</p>}
                  <p className="text-xs text-muted-foreground">
                    {[d.thread.title, project?.name === d.thread.title ? null : project?.name, d.since === null ? null : `asked ${timeAgoPhrase(d.since)}`, d.deadline === null ? null : `due ${clockTime(d.deadline)}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="flex shrink-0 flex-col gap-1.5">
                  <Button size="sm" variant="outline" onClick={() => openThread(d.thread.id)}>Open</Button>
                </div>
              </div>
            );
          })}
        </Card>
      )}
      {!!later.length && (
        <details>
          <summary className="cursor-pointer text-sm font-medium">Snoozed and dismissed ({later.length})</summary>
          {later.map(d => {
            const until = hidden[d.visibilityKey!];
            return (
              <div key={d.key} className="flex items-center justify-between gap-2 border-b py-3 text-sm wrap-anywhere">
                <div>{d.action}<p className="text-xs text-muted-foreground">{until === -1 ? "Dismissed" : `Snoozed until ${clockTime(until)}`}</p></div>
                <Button size="sm" variant="outline" onClick={() => hide(d)}>Restore</Button>
              </div>
            );
          })}
        </details>
      )}
    </FormPage>
  );
}

function WorkRow({ work, project, review, discuss, hide, stale }: {
  work: NonNullable<Decision["work"]>;
  project?: string;
  review: () => void;
  discuss: () => void;
  hide: (until: number) => void;
  stale: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const { ship, pr, worker } = work;

  async function authorize() {
    if (!ship || busy || stale) return;
    setBusy(true);
    try {
      await window.nimis.shipDecision(ship);
      discuss();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  return (
    <article className="space-y-2 border-b p-4 text-sm wrap-anywhere last:border-b-0">
      <h2 className="text-base font-semibold tracking-tight">{work.title}</h2>
      {work.summary && <p className="text-foreground/80">{work.summary}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {project && <span>{project}</span>}
        {pr && <a className="underline underline-offset-2" href={pr.url} target="_blank" rel="noreferrer">{pr.ref}</a>}
        {work.state && <span className="font-medium text-foreground">{work.state}</span>}
      </div>
      {confirm && ship && !stale ? (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p className="font-semibold">Ship {ship.pr}?</p>
          <p>Authorize the assistant to take this PR through merge after review and checks. All holds still apply.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
            <Button size="sm" disabled={busy} onClick={authorize}>Confirm Ship</Button>
          </div>
        </div>
      ) : (
        <>
          <p className="font-medium">{work.prompt}</p>
          <div className="flex flex-wrap gap-2">
            {!worker && pr ? (
              <Button size="sm" variant="outline" asChild><a href={pr.url} target="_blank" rel="noreferrer">Review</a></Button>
            ) : <Button size="sm" variant="outline" onClick={review}>Review</Button>}
            {ship && !stale && <Button size="sm" onClick={() => setConfirm(true)}>Ship</Button>}
            {(worker || pr) && <Button size="sm" variant="ghost" onClick={discuss}>Discuss</Button>}
            <Button size="sm" variant="ghost" onClick={() => hide(Date.now() + 3_600_000)}>Snooze 1h</Button>
            <Button size="sm" variant="ghost" onClick={() => hide(-1)}>Dismiss</Button>
          </div>
        </>
      )}
    </article>
  );
}
