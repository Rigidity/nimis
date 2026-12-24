import { LoaderCircle, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { BuildOutputThread, DiskSpace, Thread } from "@shared/types";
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
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { fileSize } from "./attachmentFiles";
import { SettledBadge } from "./DiskCleanup";
import { errorText } from "./errors";
import { useReturnFocus } from "./returnFocus";
import { sizeLabel, STORAGE_POLL_MS, withBuildOutput } from "./storageView";
import { timeAgoPhrase, useMinuteTick } from "./time";

/**
 * Settings' build output: the space left on the disk, and what builds left in each thread's worktree,
 * settled or not, to clear for one thread or for all that aren't in use.
 */
export function BuildOutputCard({ threads, onOpenThread, onCleared }: { threads: Thread[]; onOpenThread: (threadId: string) => void; onCleared: () => void }) {
  const [list, setList] = useState<BuildOutputThread[] | null>(null);
  const [space, setSpace] = useState<DiskSpace | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The threads being cleared, or waiting their turn. */
  const [clearing, setClearing] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const returnFocus = useReturnFocus();
  const latest = useRef(0);
  const minute = useMinuteTick();

  const ask = useCallback((refresh = false) => {
    const id = ++latest.current;
    Promise.all([window.nimis.getBuildOutput(refresh), window.nimis.getDiskSpace()]).then(
      ([found, left]) => {
        if (id !== latest.current) return;
        setList(found);
        setSpace(left);
        setError(null);
      },
      (err) => id === latest.current && setError(errorText(err)),
    );
  }, []);
  // Whether a thread can be cleared changes as it starts and stops working, with its servers, and with what doesn't show here.
  const states = threads.map((t) => `${t.id}:${t.status}:${t.worktreePath}:${t.listeningPorts}`).join();
  useEffect(() => {
    ask();
    return () => void latest.current++;
  }, [ask, states, minute]);

  // Not after a failed request, whose answer would have said it's done.
  const measuring = !error && (list?.some((t) => t.size.measuring) ?? false);
  useEffect(() => {
    if (!measuring) return;
    const timer = setTimeout(ask, STORAGE_POLL_MS);
    return () => clearTimeout(timer);
  }, [measuring, list, ask]);

  const clear = async (ids: string[]) => {
    setClearing(new Set(ids));
    let freed = 0;
    const failed: string[] = [];
    for (const id of ids) {
      try {
        freed += (await window.nimis.clearBuildOutput(id)).freedBytes;
      } catch (err) {
        failed.push(`${threads.find((t) => t.id === id)?.title ?? "Thread"}: ${errorText(err)}`);
      }
      setClearing((left) => new Set([...left].filter((t) => t !== id)));
    }
    if (failed.length < ids.length) toast.success(freed ? `Cleared about ${fileSize(freed)} of build output.` : "Cleared build output.");
    if (failed.length) toast.error(`Not cleared: ${failed.join(" ")}`);
    ask();
    if (failed.length < ids.length) onCleared();
  };

  const rows = withBuildOutput(list ?? []);
  const ready = rows.filter((t) => t.blocked === null);
  const bytes = ready.reduce((n, t) => n + t.size.bytes, 0);
  const busy = clearing.size > 0;
  return (
    <Card tabIndex={-1} className="@container gap-0 py-0">
      <div className="flex items-start gap-6 px-4.5 py-4 @max-lg:flex-col @max-lg:gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-medium">Build output</div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            What Cargo leaves in threads' worktrees. Your changes, finished programs and libraries, and other files are kept. The next build takes longer.
          </p>
          {space && (
            <p className={cn("mt-1.5 flex items-center gap-1.5 text-xs", space.low && "text-warning")}>
              {space.low && <TriangleAlert className="size-3.5 shrink-0" />}
              <span>
                <span className="font-medium">{fileSize(space.free)} free</span> of {fileSize(space.total)}
                {space.low && ". Space is running low."}
              </span>
            </p>
          )}
          {error && <p className="mt-1 text-xs text-destructive">Couldn't check build output: {error}</p>}
        </div>
        <div className="flex shrink-0 gap-2">
          <Button variant="outline" size="sm" disabled={busy || measuring} onClick={() => ask(true)}>
            <RefreshCw className={cn(measuring && "animate-spin")} /> Refresh
          </Button>
          <Button variant="outline" size="sm" disabled={busy || !ready.length} onClick={() => setConfirming(true)}>
            <Trash2 /> Clear all{ready.length ? ` (${ready.length})` : ""}
          </Button>
        </div>
      </div>
      {list && (
        <div className="border-t px-4.5 py-3">
          {rows.length === 0 ? (
            <p className="text-xs text-muted-foreground">{measuring ? "Calculating…" : "No thread has build output to clear."}</p>
          ) : (
            <ul className="flex flex-col divide-y rounded-md border">
              {rows.map((row) => {
                const thread = threads.find((t) => t.id === row.threadId);
                const title = thread?.title ?? "Thread";
                return (
                  <li key={row.threadId} className="flex items-center gap-3 px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <button type="button" className="truncate text-left hover:underline pointer-coarse:-my-2 pointer-coarse:py-2" onClick={() => onOpenThread(row.threadId)}>
                          {title}
                        </button>
                        {thread?.settledAt != null && <SettledBadge className="shrink-0" />}
                      </div>
                      <div className="text-muted-foreground">{row.blocked ?? `Last used ${timeAgoPhrase(row.idleSince)}`}</div>
                    </div>
                    <span className="shrink-0 tabular-nums">{sizeLabel(row.size)}</span>
                    <Button variant="outline" size="sm" aria-label={`Clear build output of ${title}`} disabled={busy || row.blocked !== null} onClick={() => void clear([row.threadId])}>
                      {clearing.has(row.threadId) && <LoaderCircle className="animate-spin" />} Clear
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent {...returnFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Clear build output from {ready.length} thread{ready.length === 1 ? "" : "s"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Frees about {fileSize(bytes)}. Worktrees, branches, changes, history, and finished programs and libraries are kept. Each thread's next build starts from scratch.
              {rows.length > ready.length && " Threads in use are left alone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void clear(ready.map((t) => t.threadId))}>Clear</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

const WARNING = "low-disk-space";

/** Shows the warning about low disk space until it's dismissed on any device, or space recovers. `open` shows where to clear build output. */
export function useDiskWarning(open: () => void) {
  useEffect(() => {
    let current = true;
    const dismiss = () => void window.nimis.dismissDiskWarning().catch(() => {});
    const ask = async () => {
      const space = await window.nimis.getDiskSpace().catch(() => null);
      if (!current || !space) return;
      if (!space.warn) return void toast.dismiss(WARNING);
      toast.warning("Disk space is running low", {
        id: WARNING,
        duration: Infinity,
        description: "Builds can fail when it runs out.",
        action: { label: "Free up space", onClick: () => (dismiss(), open()) },
        cancel: { label: "Dismiss", onClick: dismiss },
        // Swiped away.
        onDismiss: dismiss,
      });
    };
    void ask();
    const off = window.nimis.onEvent((e) => {
      if (e.type === "disk-warning-changed" || e.type === "resync") void ask();
    });
    return () => {
      current = false;
      off();
    };
  }, [open]);
}
