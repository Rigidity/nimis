// Threads referring to each other: chips that open the thread a message came from or a nimis tool
// call acted on, the "Started by" link in a thread's header, and the dialog that offers to settle
// the threads a thread started along with it. threadTree.ts and @shared/threadRefs hold the logic.

import { CornerLeftUp, MessagesSquare } from "lucide-react";
import { createContext, useContext, useRef } from "react";
import { isWorking } from "./activity";
import type { DesktopState } from "@shared/desktop";
import type { LimitedView } from "./Desktops";
import { isBusy, type Project, type TaskCounts, type Thread } from "@shared/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useReturnFocus } from "./returnFocus";
import { computerName } from "./sidebarLayout";
import { ThreadStatusIcon, threadIndicator } from "./ThreadStatusIcon";

/** Opens a thread, at a message if `seq` is given. */
type OpenThread = (threadId: string, seq?: number) => void;

/**
 * Threads on another Mac that chips can name (this one, when viewing a linked Mac's thread): where
 * they are and how to open one. `trustId` names a linked Mac. For one that is offline, only the
 * titles it last listed are `known`, and nothing opens.
 */
export type ElsewhereThreads = { where: string; trustId?: string } & (
  { threads: readonly Thread[]; tasks?: Readonly<Record<string, TaskCounts>>; open: OpenThread } | { known: readonly { id: string; title: string }[] }
);

/**
 * Every thread, and how to open one, for the chips in a thread's view. `elsewhere` holds the other
 * Macs' threads, since agents there send messages and answers here too.
 */
export const ThreadNavContext = createContext<{
  threads: readonly Thread[]; tasks: Readonly<Record<string, TaskCounts>>; projects: readonly Project[]; open: OpenThread;
  elsewhere?: readonly ElsewhereThreads[];
}>({ threads: [], tasks: {}, projects: [], open: () => {} });

/**
 * The linked Macs' threads: those a Mac online now lists, in full or as the basic list a phone gets (no
 * task counts), else the titles it last listed. `key` changes when anything shown does.
 */
export function linkedThreads(peers: readonly DesktopState[], limited: Readonly<Record<string, LimitedView>>, open: (threadId: string, trustId: string, seq?: number) => void) {
  const elsewhere = peers.flatMap((p): ElsewhereThreads[] => {
    const trustId = p.trustId!, where = computerName(p, peers), basic = limited[trustId];
    const list = !p.online ? undefined : p.directory ?? (basic?.stale ? undefined : basic?.view);
    if (list) return [{ where, trustId, threads: list.threads, tasks: p.directory?.tasks, open: (id, seq) => open(id, trustId, seq) }];
    // A basic list that couldn't be refreshed still names its threads.
    const known = p.known ?? (p.online ? basic?.view?.threads.map(({ id, title }) => ({ id, title })) : undefined);
    return known?.length ? [{ where, trustId, known }] : [];
  });
  const key = JSON.stringify(elsewhere.map((e) => [e.trustId, e.where, "known" in e ? e.known
    : [e.threads.map((t) => [t.id, t.title, t.status, t.settledAt !== null, t.snoozedUntil !== null]), e.tasks]]));
  return { key, elsewhere };
}

/** A thread by id, here first, else on a linked Mac (`where`), and how to open it. */
export function findThread(nav: Pick<React.ContextType<typeof ThreadNavContext>, "threads" | "tasks" | "open" | "elsewhere">, threadId: string):
  { thread: Thread; open: OpenThread; where?: string; tasks?: TaskCounts; tasksUnknown?: boolean } | { known: { id: string; title: string }; where: string } | undefined {
  const local = nav.threads.find((t) => t.id === threadId);
  if (local) return { thread: local, open: nav.open, tasks: nav.tasks[threadId] };
  for (const e of nav.elsewhere ?? []) {
    if ("known" in e) {
      const known = e.known.find((t) => t.id === threadId);
      if (known) return { known, where: e.where };
      continue;
    }
    const thread = e.threads.find((t) => t.id === threadId);
    if (thread) return { thread, open: e.open, where: e.where, tasks: e.tasks?.[threadId], tasksUnknown: !e.tasks };
  }
  return undefined;
}

/**
 * A thread by id, as a chip that opens it, here or on a linked Mac; on an offline Mac by its last
 * known title, which can't be opened; "a deleted thread" once it's gone, or "a hidden thread" where it's kept from this computer.
 */
export function ThreadChip({ threadId, className }: { threadId: string; className?: string }) {
  const found = findThread(useContext(ThreadNavContext), threadId);
  if (!found) {
    return (
      <span className={cn("inline-flex items-center gap-1 text-muted-foreground italic", className)} title={`Thread ${threadId}`}>
        {threadId === "hidden" ? "a hidden thread" : "a deleted thread"}
      </span>
    );
  }
  if ("known" in found) {
    const { known, where } = found;
    return (
      <span
        className={cn("inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-dashed px-1.5 leading-snug font-medium text-muted-foreground", className)}
        title={`"${known.title}" on ${where}, which is offline`}
      >
        <span className="truncate">{known.title}</span>
        <span className="truncate font-normal">on {where} (offline)</span>
      </span>
    );
  }
  const { thread, open, where } = found;
  return (
    <button
      type="button"
      className={cn(
        "no-drag inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border bg-muted/40 px-1.5 leading-snug font-medium text-foreground hover:bg-accent",
        className,
      )}
      title={where ? `Open "${thread.title}" on ${where}` : `Open "${thread.title}"`}
      onClick={() => open(thread.id)}
    >
      <ThreadStatusIcon indicator={threadIndicator(thread.status, false)} />
      <span className="truncate">{thread.title}</span>
      {/* Both give way in a narrow line, each in proportion to its length. */}
      {where && <span className="truncate font-normal text-muted-foreground">on {where}</span>}
    </button>
  );
}

/** Under a message another thread's agent sent: which thread sent it. */
export function SenderLine({ senderId }: { senderId?: string }) {
  return (
    <div className="ml-auto flex max-w-full min-w-0 items-center justify-end gap-1.5 text-xs text-muted-foreground">
      <MessagesSquare className="size-3.25 shrink-0" />
      <span className="shrink-0">From</span>
      {senderId ? <ThreadChip threadId={senderId} className="text-xs" /> : <span className="rounded-md border px-1.5">paired desktop lead</span>}
    </div>
  );
}

/** Under one of nimis's own tool calls that acted on another thread: that thread. */
export function ToolThreadLine({ threadId, label }: { threadId: string; label: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-3 pb-2 text-xs text-muted-foreground">
      <span className="shrink-0">{label}</span>
      <ThreadChip threadId={threadId} className="text-xs" />
    </div>
  );
}

/** In a thread's header: the thread whose agent started it. */
export function StartedBy({ parentId }: { parentId: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5" title="This thread was started by another thread's agent">
      <CornerLeftUp />
      <span className="shrink-0">Started by</span>
      <ThreadChip threadId={parentId} />
    </span>
  );
}

/**
 * Asks whether to settle the threads `thread` started along with it. `onSettle` gets whether to
 * settle them too; the dialog closes either way.
 */
export function SettleChildrenDialog({
  tasks,
  request,
  onSettle,
  onCancel,
}: {
  tasks?: Record<string, TaskCounts>;
  request: { thread: Thread; children: Thread[] } | null;
  onSettle: (withChildren: boolean) => void;
  onCancel: () => void;
}) {
  // The last request, kept while the dialog animates closed so its text doesn't empty out.
  const last = useRef(request);
  if (request) last.current = request;
  const shown = request ?? last.current;
  const n = shown?.children.length ?? 0;
  const returnFocus = useReturnFocus(() => document.querySelector<HTMLElement>(`[data-thread-row="${shown?.thread.id}"]`));
  const busy = shown?.children.filter((t) => isBusy(t.status) || isWorking(t, tasks?.[t.id])).length ?? 0;
  return (
    <AlertDialog open={request !== null} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent {...returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Settle the threads it started too?</AlertDialogTitle>
          <AlertDialogDescription>
            "{shown?.thread.title}" started {n === 1 ? "a thread that isn't" : `${n} threads that aren't`} settled yet.
            {busy > 0 && ` Settling all will interrupt work in ${busy} of those threads, including any background tasks.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="max-h-48 space-y-1 overflow-y-auto text-sm">
          {shown?.children.map((t) => (
            <li key={t.id} className="flex min-w-0 items-center gap-2">
              <ThreadStatusIcon indicator={threadIndicator(t.status, false, tasks?.[t.id])} />
              <span className="truncate">{t.title}</span>
            </li>
          ))}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="outline" onClick={() => onSettle(false)}>
            Only this thread
          </Button>
          <AlertDialogAction onClick={() => onSettle(true)}>Settle all {n + 1}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
