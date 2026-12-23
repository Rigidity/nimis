// The user's review queue, beside Needs you in the top bar: finished work that agents say is ready, in the
// order they gave it. What Nimis knows about a PR shows beside its entry and changes nothing about it.

import { ChevronRight, ClipboardCheck, FileDiff, X } from "lucide-react";
import { useState } from "react";
import { type ReviewEntry, reviewPrLink } from "@shared/reviewQueue";
import { NO_PROJECT, type Project, type Thread, type ThreadLink } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { showError } from "./errors";
import { LinkIcon, PrStatusIcons } from "./Links";
import { prStatus } from "./linkView";
import { openChanges } from "./openChanges";
import { useReviewQueue } from "./state";
import { prUrl } from "./turnTrigger";

/** The queue's button in the top bar, while there's anything in it. */
export function ReviewQueue(props: Omit<QueueProps, "entries">) {
  const entries = useReviewQueue();
  // Emptying the queue unmounts its popover, so one left open doesn't come back with the next entry.
  return entries.length ? <QueuePopover {...props} entries={entries} /> : null;
}

interface QueueProps {
  entries: readonly ReviewEntry[];
  threads: readonly Thread[];
  projects: readonly Project[];
  onOpen: (threadId: string) => void;
}

function QueuePopover({ entries, threads, projects, onOpen }: QueueProps) {
  const [open, setOpen] = useState(false);
  const openThread = (threadId: string) => {
    setOpen(false);
    onOpen(threadId);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="no-drag flex h-6 items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium tabular-nums hover:bg-accent">
        <ClipboardCheck className="size-3.5" />
        {entries.length} to review
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} aria-label="Ready for review"
        className="max-h-(--radix-popover-content-available-height) w-96 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain p-1.5">
        <ReviewList entries={entries} threads={threads} projects={projects} onOpen={openThread}
          onOpenChanges={(threadId) => { openThread(threadId); openChanges(threadId); }} />
      </PopoverContent>
    </Popover>
  );
}

/** The popover's contents. */
export function ReviewList({ entries, threads, projects, onOpen, onOpenChanges }: QueueProps & { onOpenChanges: (threadId: string) => void }) {
  const find = (id: string | null) => threads.find((t) => t.id === id);
  return (
    <>
      <h2 className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground">Ready for review</h2>
      <ol>
        {entries.map((entry, i) => {
          const thread = find(entry.threadId);
          return (
            <Entry key={entry.id} entry={entry} first={i === 0} thread={thread} author={find(entry.authorId)}
              project={projects.find((p) => p.id === thread?.projectId)?.name} link={entry.pr === null ? undefined : reviewPrLink(entry.pr, threads)}
              onOpen={onOpen} onOpenChanges={onOpenChanges} />
          );
        })}
      </ol>
      <p className="px-2 pt-1 pb-1.5 text-[11px] text-muted-foreground">Your agents keep this list. To change it, tell the assistant.</p>
    </>
  );
}

function Entry({ entry, first, thread, author, project, link, onOpen, onOpenChanges }: {
  entry: ReviewEntry;
  first: boolean;
  thread: Thread | undefined;
  author: Thread | undefined;
  project: string | undefined;
  link: ThreadLink | undefined;
  onOpen: (threadId: string) => void;
  onOpenChanges: (threadId: string) => void;
}) {
  const status = link && prStatus(link);
  // The first one shows its details, since it's the one to start with. Reordering doesn't close what's being read.
  const [expanded] = useState(first);
  return (
    <li className="flex items-start rounded-md hover:bg-accent/40">
      <details open={expanded} className="group min-w-0 flex-1 px-2 py-1.5">
        <summary className="flex cursor-pointer list-none items-start gap-1 rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight className="mt-0.5 size-3 shrink-0 text-muted-foreground group-open:rotate-90" />
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-medium wrap-anywhere">{entry.action}</span>
            <span className="block truncate text-[11px] text-muted-foreground">{[thread?.title ?? "Deleted thread", project].filter(Boolean).join(" · ")}</span>
          </span>
        </summary>
        <dl className="mt-1.5 ml-4 space-y-1.5 text-[11px]">
          <Detail label="Changed" text={entry.changed} />
          <Detail label="Tested" text={entry.tested} />
          {entry.unsure !== null && <Detail label="Look closely" text={entry.unsure} />}
        </dl>
        <p className="mt-1.5 ml-4 text-[11px] text-muted-foreground">Written by {!author ? "a deleted thread" : author === thread ? "this thread" : author.title}</p>
        <div className="mt-1.5 ml-4 flex flex-wrap gap-1.5">
          {thread && <Button size="xs" variant="outline" onClick={() => onOpen(thread.id)}>Open thread</Button>}
          {thread && !thread.assistant && thread.projectId !== NO_PROJECT && (
            <Button size="xs" variant="outline" onClick={() => onOpenChanges(thread.id)}><FileDiff /> Changes</Button>
          )}
          {entry.pr !== null && (
            <Button size="xs" variant="outline" className="max-w-full" asChild>
              <a href={prUrl(entry.pr)} target="_blank" rel="noreferrer">
                <LinkIcon kind="github-pr" state={link?.state} />
                <span className="truncate">{entry.pr}</span>
                {link?.state && <span className="text-muted-foreground">{link.state}</span>}
                {status && <PrStatusIcons pr={status} words />}
              </a>
            </Button>
          )}
        </div>
      </details>
      <Button size="icon-xs" variant="ghost" className="mt-1 mr-1 text-muted-foreground pointer-coarse:size-8" aria-label={`Dismiss “${entry.action}”`} title="Dismiss"
        onClick={() => void window.nimis.dismissReviewEntry(entry.id).catch(showError)}>
        <X />
      </Button>
    </li>
  );
}

function Detail({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="whitespace-pre-line wrap-anywhere">{text}</dd>
    </div>
  );
}
