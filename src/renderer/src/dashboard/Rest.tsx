// The folded parts at the end of the page: In progress and Done.

import { CircleCheck, CircleDashed, GitMerge } from "lucide-react";
import type { ReactNode } from "react";
import type { TaskCounts } from "@shared/types";
import { cn } from "@/lib/utils";
import { shortRef } from "../linkView";
import type { Suggestion } from "./notes";
import type { CardActions } from "../QuestionCard";
import { SavedQuestion } from "./Questions";
import { TONE } from "../status";
import { ThreadStatusIcon, threadIndicator } from "../ThreadStatusIcon";
import { sinceLabel, timeAgoPhrase } from "../time";
import { byProject, type DoneItem, type NameOf, type ProgressItem, projectSummary } from "./model";
import { Fold, Row } from "./parts";
import { ReadyNote } from "./ReadyNote";
import { Report, type ReportContext } from "./Report";

/** What agents are working on, or what waits for GitHub, by project. */
export function InProgress({ starting = [], actions, items, nameOf, tasks, reading, setReading, context }: {
  items: readonly ProgressItem[];
  actions?: CardActions;
  starting?: readonly Suggestion[];
  nameOf: NameOf;
  tasks: Readonly<Record<string, TaskCounts>>;
  reading: string | null;
  setReading: (id: string | null) => void;
  context: ReportContext;
}) {
  if (!items.length && !starting.length) return null;
  return (
    <Fold id="progress" icon={<CircleDashed className="text-muted-foreground" />} heading="h2" title="In progress" count={items.length + starting.length} summary={projectSummary(items, nameOf)}>
      {starting.map(item => <Row key={item.id} icon={<CircleDashed className="text-info" />} title={item.body.title} detail={`${item.projectName} · Starting thread…`} />)}
      {byProject(items, nameOf).map((group) => (
        <ProjectRows key={group.key} label={group.label}>
          {group.items.map((item) => item.question && actions
            ? <SavedQuestion key={item.id} item={item.question} open={reading === item.id} onToggle={() => setReading(reading === item.id ? null : item.id)} actions={actions} />
            : (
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

function ProgressRow({ item, project, tasks, open, onToggle, context }: { item: ProgressItem; project: string | null; tasks: TaskCounts | undefined; open: boolean; onToggle: () => void; context: ReportContext }) {
  const { thread, tone, text, working, unread, prTitle } = item;
  // Only how it stands is coloured.
  const prs = item.prs && ` · ${item.prs}`;
  // A report comes once it stops. A note can be read before that.
  const opens = !item.action && (!working || item.notes.length > 0);
  return (
    <Row
      icon={<ThreadStatusIcon indicator={threadIndicator(thread.status, unread, tasks)} />}
      title={prTitle ?? thread.title}
      detail={<>{project && `${project} · `}{prTitle && prTitle !== thread.title && `${thread.title} · `}<span className={cn(tone && TONE[tone].text)}>{text.slice(0, text.length - prs.length)}</span>{prs}{unread && " · not read yet"}</>}
      open={open && opens}
      onToggle={opens ? onToggle : undefined}
      onOpen={() => context.onOpen(thread.id)}
    >
      {item.notes.map((note) => <ReadyNote key={note.id} note={note} pr={shortRef(note.pr!, context.repoOf(thread.projectId))} />)}
      {!working && <Report thread={thread} context={context} canReply={thread.status === "idle"} />}
    </Row>
  );
}

/** What was merged or settled since the user last looked. */
export function Done({ items, since, nameOf, context }: { items: readonly DoneItem[]; since: number; nameOf: NameOf; context: ReportContext }) {
  if (!items.length && !starting.length) return null;
  const merged = items.filter((i) => i.kind === "merged").length;
  const settled = items.length - merged;
  const summary = [merged && `${merged} merged`, settled && `${settled} settled`].filter(Boolean).join(" · ");
  return (
    <Fold id="done" icon={<CircleCheck className="text-muted-foreground" />} heading="h2" title={`Done since ${sinceLabel(since)}`} count={items.length} summary={summary}>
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
            onOpen={() => context.onOpen(thread.id)}
          />
        );
      })}
    </Fold>
  );
}
