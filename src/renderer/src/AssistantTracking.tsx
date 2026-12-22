// In the assistant's header: what it's keeping track of, its checklist and the threads it watches here
// and on linked Macs. Read-only: the user changes it by telling the assistant.

import { ChevronDown, ListChecks } from "lucide-react";
import { type ContextType, type ReactNode, useContext, useState } from "react";
import type { AssistantTracking as Tracking } from "@shared/checklist";
import type { TaskCounts, Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { watchedWork } from "./activity";
import { useAssistantTracking } from "./state";
import { findThread, ThreadNavContext } from "./ThreadRefs";
import { ThreadStatusIcon, threadIndicator } from "./ThreadStatusIcon";

type Nav = ContextType<typeof ThreadNavContext>;
interface WatchedRow {
  thread: Thread;
  tasks?: TaskCounts;
  /** Its project, or the linked Mac it's on. */
  place?: string;
  open: (threadId: string) => void;
}

/** The threads to list as watched, by state. Those on a linked Mac that can't be read now are `away`, with their last known title. */
export function watchedRows(local: readonly string[], paired: Tracking["paired"], nav: Nav) {
  const threads = new Map(nav.threads.map((t) => [t.id, t]));
  const projects = new Map(nav.projects.map((p) => [p.id, p.name]));
  const rows = local.flatMap((id): WatchedRow[] => {
    const thread = threads.get(id);
    return thread ? [{ thread, tasks: nav.tasks[id], place: projects.get(thread.projectId), open: nav.open }] : [];
  });
  const away: { id: string; title?: string; device: string }[] = [];
  for (const { threadId: id, device } of paired) {
    const found = findThread({ ...nav, threads: [] }, id);
    if (found && "thread" in found) rows.push({ thread: found.thread, tasks: found.tasks, place: `on ${found.where}`, open: found.open });
    else away.push({ id, title: found?.known.title, device });
  }
  const groups = watchedWork(rows);
  return { groups, away, count: groups.reduce((total, [, in_]) => total + in_.length, away.length) };
}

export function AssistantTracking({ thread }: { thread: Thread }) {
  const nav = useContext(ThreadNavContext);
  const { tracking, failed, retry } = useAssistantTracking(thread.id);
  const [open, setOpen] = useState(false);
  const watched = watchedRows(thread.watchedThreadIds ?? [], tracking?.paired ?? [], nav);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="no-drag flex items-center gap-1.5 tabular-nums hover:text-foreground" title="What the assistant is keeping track of">
        <ListChecks />
        Checklist{tracking && ` ${tracking.checklist.length}`} · Watching {watched.count}
        <ChevronDown className="size-3!" />
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} aria-label="What the assistant is keeping track of"
        className="max-h-[min(32rem,var(--radix-popover-content-available-height))] w-88 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain p-0 pb-2 text-sm">
        <TrackingLists checklist={tracking?.checklist ?? null} failed={failed} watched={watched} retry={retry} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

/** The popover's contents. `checklist` is null until it's read. */
export function TrackingLists({ checklist, failed, watched, retry, close }: {
  checklist: Tracking["checklist"] | null; failed: boolean; watched: ReturnType<typeof watchedRows>; retry: () => void; close: () => void;
}) {
  return (
    <>
      <Section title="Checklist">
        {failed ? (
          <div className="flex items-center justify-between gap-2 px-3 text-muted-foreground" role="alert">
            Couldn't load all of this.
            <Button size="xs" variant="outline" onClick={retry}>Try again</Button>
          </div>
        ) : !checklist ? <Empty>Loading…</Empty> : checklist.length ? (
          <ul className="ml-7 list-disc space-y-1.5 pr-3 marker:text-muted-foreground">
            {checklist.map((item) => <li key={item.id} className="wrap-anywhere whitespace-pre-line">{item.text}</li>)}
          </ul>
        ) : <Empty>Nothing on its checklist.</Empty>}
        {!!checklist?.length && <p className="px-3 pt-2 text-xs text-muted-foreground">To change an item, tell the assistant.</p>}
      </Section>
      <Section title="Watching">
        {!watched.count && <Empty>Not watching any threads.</Empty>}
        {watched.groups.map(([label, rows]) => (
          <Group key={label} label={label}>
            {rows.map(({ thread, tasks, place, open }) => (
              <li key={thread.id}>
                <button type="button" title={thread.title} onClick={() => { close(); open(thread.id); }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left outline-hidden hover:bg-accent focus-visible:bg-accent">
                  <ThreadStatusIcon indicator={threadIndicator(thread.status, false, tasks)} />
                  <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                  <span className="max-w-28 truncate text-xs text-muted-foreground">{place}</span>
                </button>
              </li>
            ))}
          </Group>
        ))}
        {!!watched.away.length && (
          <Group label="Status unavailable">
            {watched.away.map(({ id, title, device }) => (
              <li key={id} className="flex items-center gap-2 px-3 py-1.5 text-muted-foreground" title={title}>
                <span className="min-w-0 flex-1 truncate">{title ?? "A thread"}</span>
                <span className="max-w-28 truncate text-xs">on {device}</span>
              </li>
            ))}
          </Group>
        )}
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="not-first:mt-2 not-first:border-t">
      <h2 className="sticky top-0 bg-popover px-3 pt-2.5 pb-1.5 font-medium">{title}</h2>
      {children}
    </section>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <h3 className="px-3 pt-1.5 pb-0.5 text-xs text-muted-foreground">{label}</h3>
      <ul>{children}</ul>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-3 text-muted-foreground">{children}</p>;
}
