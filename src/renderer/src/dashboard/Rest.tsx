// The folded parts at the end of the page: In progress and Done.

import { CircleCheck, GitMerge } from "lucide-react";
import type { ReactNode } from "react";
import type { TaskCounts, ThreadLink } from "@shared/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { shortRef } from "../linkView";
import { TONE } from "../status";
import { ThreadStatusIcon, threadIndicator } from "../ThreadStatusIcon";
import { sinceLabel, timeAgoPhrase } from "../time";
import { byProject, type DoneItem, type NameOf, type ProgressItem, projectSummary } from "./model";
import { fixConflict, type NextStep, resume, retry } from "./FollowUp";
import { Fold, Row } from "./parts";
import { ReadyNote } from "./ReadyNote";
import { Report, type ReportContext } from "./Report";

/** Every other open thread, by project. */
export function InProgress({ items, nameOf, tasks, reading, setReading, context }: {
  items: readonly ProgressItem[];
  nameOf: NameOf;
  tasks: Readonly<Record<string, TaskCounts>>;
  reading: string | null;
  setReading: (id: string | null) => void;
  context: ReportContext;
}) {
  if (!items.length) return null;
  return (
    <Fold id="progress" heading="h2" title="In progress" count={items.length} summary={projectSummary(items, nameOf)}>
      {byProject(items, nameOf).map((group) => (
        <ProjectRows key={group.key} label={group.label}>
          {group.items.map((item) => (
            <ProgressRow key={item.id} item={item} project={group.key === "others" ? nameOf(item.thread.projectId) : null} tasks={tasks[item.thread.id]} open={reading === item.id} onToggle={() => setReading(reading === item.id ? null : item.id)} context={context} />
          ))}
        </ProjectRows>
      ))}
    </Fold>
  );
}

function ProjectRows({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="bg-muted px-3.5 py-1.5 text-xs font-medium text-muted-foreground">{label}</h3>
      <div className="divide-y">{children}</div>
    </div>
  );
}

/** Ask the implementer to work on the blocker, without authorizing a merge or publishing a draft. */
export function prStep({ ref, pr, state }: ThreadLink): NextStep {
  if (pr?.conflicts) return fixConflict(ref);
  if (pr?.checks === "failing") return { label: "Fix checks", message: `Investigate and fix the failing checks on ${ref}.` };
  if (pr?.review === "changes-requested" || pr?.unresolved) return { label: "Address review", message: `Address outstanding review feedback on ${ref}.` };
  return { label: "Check readiness", message: `Check what remains on ${ref} and report back. ${state === "draft" ? "Keep it a draft." : "Update its dashboard readiness."}` };
}

function ProgressRow({ item, project, tasks, open, onToggle, context }: { item: ProgressItem; project: string | null; tasks: TaskCounts | undefined; open: boolean; onToggle: () => void; context: ReportContext }) {
  const { thread, tone, text, working, unread } = item;
  // A report comes once it stops. A note can be read and put away before that.
  const step = working ? undefined : thread.status === "error" ? retry : item.stopped ? resume : item.actionable ? prStep(item.actionable) : undefined;
  const opens = !working || item.notes.length > 0;
  return (
    <Row
      icon={<ThreadStatusIcon indicator={threadIndicator(thread.status, unread, tasks)} />}
      title={thread.title}
      detail={<>{project && `${project} · `}<span className={cn(tone && TONE[tone].text)}>{text}</span>{unread && " · not read yet"}</>}
      open={open && opens}
      onToggle={opens ? onToggle : undefined}
      toggleLabel={step && (open ? "Close" : step.label)}
      actions={!step && <Button size="sm" variant="ghost" className="text-muted-foreground" aria-label={`Open ${thread.title}`} onClick={() => context.onOpen(thread.id)}>Open</Button>}
    >
      {item.notes.map((note) => <ReadyNote key={note.id} note={note} pr={shortRef(note.pr!, context.repoOf(thread.projectId))} />)}
      {!working && <Report thread={thread} context={context} settle followUp={step} />}
    </Row>
  );
}

/** What was merged or settled since the user last looked. */
export function Done({ items, since, nameOf, context }: { items: readonly DoneItem[]; since: number; nameOf: NameOf; context: ReportContext }) {
  if (!items.length) return null;
  const merged = items.filter((i) => i.kind === "merged").length;
  const settled = items.length - merged;
  const summary = [merged && `${merged} merged`, settled && `${settled} settled`].filter(Boolean).join(" · ");
  return (
    <Fold id="done" heading="h2" title={`Done since ${sinceLabel(since)}`} count={items.length} summary={summary}>
      {items.map((item) => {
        const { thread, at } = item;
        const pr = item.kind === "merged" ? shortRef(item.link.ref, context.repoOf(thread.projectId)) : null;
        const title = (item.kind === "merged" && item.link.title) || thread.title;
        return (
          <Row
            key={item.id}
            icon={pr ? <GitMerge className="text-merged" /> : <CircleCheck className="text-muted-foreground" />}
            title={title}
            detail={`${nameOf(thread.projectId)}${pr ? ` ${pr} · merged` : " · settled"} ${timeAgoPhrase(at)}`}
            actions={<Button size="sm" variant="ghost" className="text-muted-foreground" aria-label={`Open ${thread.title}`} onClick={() => context.onOpen(thread.id)}>Open</Button>}
          />
        );
      })}
    </Fold>
  );
}
