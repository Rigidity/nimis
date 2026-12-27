import { Timestamp } from "./Timestamp";
import type { WatchDisplay } from "@shared/watchUpdate";
import { githubLink, parseGitHubRef } from "@shared/links";
import { Bell, ChevronRight } from "lucide-react";
import { useContext, type ReactNode } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { TextWithLinks } from "./Links";
import { ThreadNavContext } from "./ThreadRefs";
import { groupThreadUpdates, type ThreadUpdate, type UpdateRowData } from "./parseThreadNews";

function UpdateRow({ update }: { update: UpdateRowData }) {
  const { threads, projects, open } = useContext(ThreadNavContext);
  if (update.goal) {
    return (
      <li className="py-1 [overflow-wrap:anywhere]">
        <span className={cn("font-medium", update.warning && "text-warning-strong")}>
          {update.count > 1 && "Latest · "}{update.status}
        </span>
        {update.title && ` · ${update.title}`}
      </li>
    );
  }
  const thread = threads.find((t) => t.id === update.id);
  const project = projects.find((p) => p.id === thread?.projectId)?.name ?? update.project;
  const name = [project, thread?.title || update.title].filter(Boolean).join(" / ");
  const ref = update.rollup?.ref ?? update.pr;
  const head = update.rollup?.head;
  const parsed = ref && parseGitHubRef(ref);
  const url = parsed ? githubLink(parsed.repo, "github-pr", parsed.number).url : ref;
  const link = thread?.links.find((l) => l.ref === ref);
  const pr = link?.url ?? url?.replace(/\[[^\]]+\]\((https:\/\/github\.com\/[^)]+)\)/g, "$1");

  return (
    <li className="min-w-0 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className={cn("font-medium", update.request ? "text-warning-strong" : update.warning ? "text-destructive-strong" : "text-foreground/75")}>
          {update.status.replace("CI rollup ", "CI ").replace("Review decision ", "Review · ")}{update.count > 1 && ` ×${update.count}`}
        </span>
        {thread ? (
          <button
            type="button"
            className="min-h-7 min-w-0 rounded-sm text-left font-medium underline decoration-border underline-offset-2 hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => open(thread.id)}
            aria-label={`Open thread ${name}`}
          >
            {name}
          </button>
        ) : (
          <span className="py-1">{name} (deleted)</span>
        )}
      </div>
      {update.error && <div className="line-clamp-2 pb-0.5">{update.error}</div>}
      {update.request && <div className="pb-1 text-sm">{update.request}</div>}
      {pr && (
        <div className="text-foreground/75">
          <TextWithLinks text={`PR · ${link?.title ? link.title + " · " : ""}${pr}${head ? " · " + head.slice(0, 7) : ""}`} />
        </div>
      )}
    </li>
  );
}

export function ThreadNews({ seq, at, sentAt, updates, text, children }: {
  seq: string; at?: number; sentAt?: number; updates: (ThreadUpdate | WatchDisplay)[]; text: string; children?: ReactNode;
}) {
  const workers = updates.filter((update): update is ThreadUpdate => !("github" in update));
  if (workers.length !== updates.length) {
    return (
      <NoticeCard seq={seq} at={at} sentAt={sentAt} text={text} heading={`${updates.length} ${updates.length === 1 ? "update" : "updates"}`}
        warning={updates.some(update => update.warning || ("request" in update && !!update.request))}>
        <ul>{updates.map((update, i) => "github" in update
          ? <li key={i} className="py-0.5"><TextWithLinks text={update.github} /></li>
          : <UpdateRow key={i} update={{ ...update, count: 1 }} />)}</ul>
        {children}
      </NoticeCard>
    );
  }
  const { urgent, visible, rest } = groupThreadUpdates(workers);
  const subject = workers.every(u => u.goal) ? "goal " : workers.some(u => u.goal) ? "" : "thread ";
  return (
    <NoticeCard seq={seq} at={at} sentAt={sentAt} text={text} warning={!!urgent.length}
      heading={`${updates.length} ${subject}${updates.length === 1 ? "update" : "updates"}`}
      more={rest.length} overflow={rest.length > 0 && <ul>{rest.map((update, i) => <UpdateRow key={i} update={update} />)}</ul>}>
      <ul>{visible.map((update, i) => <UpdateRow key={i} update={update} />)}</ul>
      {children}
    </NoticeCard>
  );
}

/**
 * How the timeline shows anything that started a turn without the user writing it: updates, notes
 * from Nimis, messages from schedules and other threads, handoffs and turns the session took itself.
 * `text` is the message as the agent got it, under Details; cards with none have no Details.
 */
export function NoticeCard({ seq, at, sentAt, text, heading, warning, more, overflow, children }: {
  seq: string;
  /** When it happened, shown in its header. */
  at?: number;
  /** When it was sent, for one that waited in the queue. */
  sentAt?: number;
  text?: string;
  heading: string;
  warning?: boolean;
  more?: number;
  overflow?: ReactNode;
  children?: ReactNode;
}) {
  const details = text !== undefined || !!overflow;
  const title = <><Bell className="size-3.5" />{heading}</>;
  return (
    <div data-seq={seq} className="w-full min-w-0">
      <Collapsible className={cn("rounded-lg border border-l-3 bg-muted/30 px-3 pb-2 text-xs [overflow-wrap:anywhere]", warning ? "border-l-warning" : "border-l-info", !children && !details && "pb-0")}>
        {details ? (
          <CollapsibleTrigger className="group flex min-h-9 w-full items-center gap-2 rounded-sm font-medium text-foreground/75 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            {title}
            <span className="ml-auto flex items-center gap-2">
              <Timestamp at={at} sentAt={sentAt} />
              <span className="group-data-[state=open]:hidden">{more ? `+${more} more` : "Details"}</span>
              <span className="group-data-[state=closed]:hidden">Hide details</span>
            </span>
            <ChevronRight className="size-4 group-data-[state=open]:rotate-90" />
          </CollapsibleTrigger>
        ) : <div className="flex min-h-9 items-center gap-2 font-medium text-foreground/75">{title}<Timestamp at={at} sentAt={sentAt} className="ml-auto" /></div>}
        {children}
        {details && (
          <CollapsibleContent>
            {overflow}
            {text !== undefined && <div className="mt-2 border-t pt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>}
          </CollapsibleContent>
        )}
      </Collapsible>
    </div>
  );
}
