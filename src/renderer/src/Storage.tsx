import { NO_PROJECT } from "@shared/types";
import { HardDrive, LoaderCircle, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { DiskSpace, Project, StorageBucketId, StorageReport, StorageScope, StorageSize, Thread, ThreadStorage } from "@shared/types";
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { fileSize } from "./attachmentFiles";
import { BuildOutputPart } from "./BuildOutput";
import { RemovalNotes, SettledBadge, WorktreesPart } from "./DiskCleanup";
import { DiskPart } from "./DiskPart";
import { errorText, showError } from "./errors";
import { machineOf } from "./pairedApi";
import { bucketShares, buildLabel, largestThreads, measuredLabel, projectTotals, sizeLabel, STORAGE_POLL_MS, stopMeasuring, visibleBuckets } from "./storageView";
import { useMinuteTick } from "./time";

/**
 * Each bucket's color in the bar and its key: the theme's nine series colors. Every bucket is labeled
 * too, so color is never the only cue.
 */
const BUCKET_COLORS: Record<StorageBucketId, string> = {
  worktrees: "bg-chart-1",
  orphans: "bg-chart-2",
  images: "bg-chart-3",
  database: "bg-chart-4",
  voice: "bg-chart-5",
  "read-aloud": "bg-chart-6",
  relaunch: "bg-chart-7",
  assistant: "bg-chart-8",
  app: "bg-chart-9",
};

/** How many threads the lists show. */
const LARGEST = 8;

/** A storage report as a view has it (see useStorage). */
interface StorageState {
  /** The latest report, or null before the first arrives. */
  report: StorageReport | null;
  /** Why the latest request failed, or null. */
  error: string | null;
  /** Measures everything in the scope again. */
  refresh: () => void;
  /** Asks again without measuring again: what's measured lately comes from the cache, and removed folders drop out. */
  reload: () => void;
}

/**
 * The storage report for `scope`, asked for while `enabled`: again every STORAGE_POLL_MS while some
 * of it is being measured. A failed request stops the asking, until Refresh.
 */
export function useStorage(scope: StorageScope, enabled = true): StorageState {
  const [report, setReport] = useState<StorageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = JSON.stringify(scope);
  /** Bumped by each request, so an older answer (or one after the scope changed) is dropped. */
  const latest = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  // "Measured 5m ago" moves on while the view stays open.
  useMinuteTick();

  const ask = useCallback((refresh: boolean) => {
    const id = ++latest.current;
    window.nimis
      .getStorage(scopeRef.current, refresh)
      .then((r) => {
        if (id !== latest.current) return;
        setReport(r);
        setError(null);
      })
      .catch((err) => {
        if (id !== latest.current) return;
        setError(errorText(err));
        // What's on screen can't be on its way any more: no spinners, and no more polling.
        setReport((r) => r && stopMeasuring(r));
      });
  }, []);

  useEffect(() => {
    setReport(null);
    setError(null);
    if (!enabled) return;
    ask(false);
    return () => void latest.current++;
  }, [key, enabled, ask]);

  // Each answer while measuring schedules the next question.
  useEffect(() => {
    if (!enabled || !report?.total.measuring) return;
    const timer = setTimeout(() => ask(false), STORAGE_POLL_MS);
    return () => clearTimeout(timer);
  }, [enabled, report, ask]);

  return { report, error, refresh: useCallback(() => ask(true), [ask]), reload: useCallback(() => ask(false), [ask]) };
}

/** Asks for the report again when a thread is added or deleted, so the lists don't keep a deleted one. */
function useReloadWhenThreadsChange(threads: Thread[], reload: () => void) {
  const ids = threads.map((t) => t.id).sort().join(",");
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    reload();
  }, [ids, reload]);
}

/** Refresh, spinning while anything is being measured; it can't be used until the first answer or a failure. */
function RefreshButton({ storage: { report, error, refresh } }: { storage: StorageState }) {
  const measuring = report?.total.measuring ?? false;
  return (
    <Button variant="outline" size="sm" onClick={refresh} disabled={measuring || (!report && !error)}>
      <RefreshCw className={cn(measuring && "animate-spin")} /> Refresh
    </Button>
  );
}

/** Before the first report: "Calculating…", or why it couldn't be had. */
function Placeholder({ error, className }: { error: string | null; className?: string }) {
  return error ? (
    <p className={cn("text-sm text-destructive", className)}>Couldn't get disk usage: {error}</p>
  ) : (
    <p className={cn("flex items-center gap-2 text-sm text-muted-foreground", className)}>
      <LoaderCircle className="size-4 animate-spin" /> Calculating…
    </p>
  );
}

/** A size, with a spinner while it's being measured; with `build`, how much is build output below it. */
function Size({ size, build, className }: { size: StorageSize; build?: boolean; className?: string }) {
  return (
    <span className={cn("shrink-0 text-right tabular-nums", className)}>
      <span className="inline-flex items-center gap-1" title={size.failed ? "Some of it couldn't be measured the last time it was tried." : undefined}>
        {size.measuring && <LoaderCircle className="size-3 animate-spin text-muted-foreground" aria-hidden />}
        {sizeLabel(size)}
      </span>
      {build && size.buildBytes > 0 && <span className="block text-muted-foreground">{fileSize(size.buildBytes)} build</span>}
    </span>
  );
}

/** The card's header: what it's for, the total, when it was measured, `children`, and Refresh. */
function StorageHeader({ description, storage, children }: { description: string; storage: StorageState; children?: ReactNode }) {
  const { report, error } = storage;
  const measured = report && measuredLabel(report.total);
  return (
    <div className="flex items-start gap-6 px-4.5 py-4">
      <div className="min-w-0 flex-1">
        <h3 className="font-medium">Disk usage</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        {report && (
          <p className="mt-1.5 text-xs">
            <Size size={report.total} className="font-medium" />
            {buildLabel(report.total) && <span className="text-muted-foreground">, {buildLabel(report.total)}</span>}
            {measured && <span className="text-muted-foreground"> · {measured}</span>}
          </p>
        )}
        {children}
        {report && error && <p className="mt-1 text-xs text-destructive">Couldn't update: {error}</p>}
      </div>
      <RefreshButton storage={storage} />
    </div>
  );
}

/** A list of threads with their sizes, each opening its thread. */
function ThreadList({ items, threads, onOpenThread }: { items: ThreadStorage[]; threads: Thread[]; onOpenThread: (threadId: string) => void }) {
  return (
    <ul className="flex flex-col divide-y rounded-md border">
      {items.map((s) => {
        const thread = threads.find((t) => t.id === s.threadId);
        return (
          <li key={s.threadId} className="flex items-center gap-3 px-3 py-2 text-xs">
            <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpenThread(s.threadId)}>
              {thread?.title ?? "Thread"}
            </button>
            {thread?.settledAt != null && <SettledBadge className="shrink-0" />}
            <Size size={s.total} build />
          </li>
        );
      })}
    </ul>
  );
}

/** How much room the disk has left, asked for again each minute and when `changed` does. */
function FreeSpace({ changed }: { changed: unknown }) {
  const [space, setSpace] = useState<DiskSpace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const minute = useMinuteTick();
  useEffect(() => {
    let current = true;
    window.nimis.getDiskSpace().then(
      (left) => { if (current) setSpace(left), setError(null); },
      (err) => { if (current) setError(errorText(err)); },
    );
    return () => { current = false; };
  }, [changed, minute]);
  if (error) return <p className="mt-1 text-xs text-destructive">Couldn't check free space: {error}</p>;
  if (!space) return null;
  return (
    <p className={cn("mt-1 flex items-center gap-1.5 text-xs", space.low && "text-warning")}>
      {space.low && <TriangleAlert className="size-3.5 shrink-0" />}
      <span>
        <span className="font-medium">{fileSize(space.free)} free</span> of {fileSize(space.total)}
        {space.low && ". Space is running low."}
      </span>
    </p>
  );
}

/**
 * Everything Nimis keeps on disk, in one card for Settings: what can be cleared or removed first, then
 * a bar and a key of what there is, and what takes the most. Lists open under their headings. Measures when shown, in the background.
 */
export function StorageSettings({
  projects,
  threads,
  onOpenThread,
  onOpenProject,
}: {
  projects: Project[];
  threads: Thread[];
  onOpenThread: (threadId: string) => void;
  onOpenProject: (projectId: string) => void;
}) {
  const all = useStorage({ all: true });
  /** How often build output was cleared, which changes the worktrees' sizes. */
  const [cleared, setCleared] = useState(0);
  const [refreshed, setRefreshed] = useState(0);
  // Asked for first, so the parts find what they share with it being measured already.
  const storage = { ...all, refresh: () => (all.refresh(), setRefreshed((n) => n + 1)) };
  useReloadWhenThreadsChange(threads, storage.reload);
  const { report } = storage;
  const shares = report ? bucketShares(report.buckets) : [];
  const perProject = report ? projectTotals(report.threads, projects) : [];
  const largest = report ? largestThreads(report.threads, LARGEST) : [];
  return (
    <Card data-setting="Disk usage" tabIndex={-1} className="gap-0 py-0">
      <StorageHeader description="What Nimis keeps on this computer. Measured in the background and kept for 10 minutes." storage={storage}>
        <FreeSpace changed={report} />
      </StorageHeader>
      <BuildOutputPart threads={threads} refreshed={refreshed} onOpenThread={onOpenThread} onCleared={() => (storage.reload(), setCleared((n) => n + 1))} />
      <WorktreesPart cleared={cleared} refreshed={refreshed} projects={projects} onOpenThread={onOpenThread} onRemoved={storage.reload} />
      {!report ? (
        <Placeholder error={storage.error} className="border-t px-4.5 py-4" />
      ) : (
        <div className="border-t px-4.5 py-3">
          <div className="mb-3 flex h-2.5 overflow-hidden rounded-full bg-muted" role="img" aria-label="Storage by part">
            {shares.map(({ bucket, percent }) => (
              <div key={bucket.id} className={cn("h-full", BUCKET_COLORS[bucket.id])} style={{ width: `${percent}%` }} title={`${bucket.label}: ${sizeLabel(bucket.size)}`} />
            ))}
          </div>
          <ul className="flex flex-col gap-2.5">
            {visibleBuckets(report.buckets).map((b) => (
              <li key={b.id} className="flex items-start gap-2.5 text-xs">
                <span className={cn("mt-1 size-2.5 shrink-0 rounded-sm", BUCKET_COLORS[b.id])} aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{b.label}</div>
                  <div className="text-muted-foreground">{b.description}</div>
                  {b.path && (
                    <div className="truncate font-mono text-[11px] text-muted-foreground" title={b.path}>
                      {b.path}
                    </div>
                  )}
                </div>
                <Size size={b.size} build />
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-muted-foreground">
            Not counted: your projects' own folders, and the transcripts Claude Code and Codex keep in ~/.claude and ~/.codex.
          </p>
        </div>
      )}
      {largest.length > 0 && (
        <DiskPart title="Largest threads" summary="Including dependencies, images and attachments">
          <ThreadList items={largest} threads={threads} onOpenThread={onOpenThread} />
        </DiskPart>
      )}
      {perProject.length > 0 && (
        <DiskPart title="By project" summary={`${perProject.length} project${perProject.length === 1 ? "" : "s"} with threads`}>
          <ul className="flex flex-col divide-y rounded-md border">
            {perProject.map(({ project, threads: count, size }) => (
              <li key={project.id} className="flex items-center gap-3 px-3 py-2 text-xs">
                <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpenProject(project.id)}>
                  {project.name}
                </button>
                <span className="shrink-0 text-muted-foreground">
                  {count} thread{count === 1 ? "" : "s"}
                </span>
                <Size size={size} className="min-w-20" />
              </li>
            ))}
          </ul>
        </DiskPart>
      )}
    </Card>
  );
}

/** Project settings' storage: what its threads keep, the largest first, and where to free space. */
export function ProjectStorageCard({
  project,
  threads,
  onOpenThread,
  onOpenStorage,
}: {
  project: Project;
  threads: Thread[];
  onOpenThread: (threadId: string) => void;
  onOpenStorage: () => void;
}) {
  const storage = useStorage({ projectId: project.id });
  useReloadWhenThreadsChange(threads, storage.reload);
  const largest = storage.report ? largestThreads(storage.report.threads, LARGEST) : [];
  return (
    <Card className="gap-0 py-0">
      <StorageHeader
        description="This project's threads: their worktrees, with dependencies and build output, and their images. The project's own folder isn't counted."
        storage={storage}
      />
      {!storage.report && storage.error && <Placeholder error={storage.error} className="border-t px-4.5 py-3" />}
      {largest.length > 0 && (
        <div className="border-t px-4.5 py-3">
          <ThreadList items={largest} threads={threads} onOpenThread={onOpenThread} />
        </div>
      )}
      <div className="flex items-center gap-3 border-t px-4.5 py-3">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">Settled threads' worktrees, and worktrees no thread uses, can be removed in Settings.</p>
        <Button variant="outline" size="sm" onClick={onOpenStorage}>
          <HardDrive /> Free up space
        </Button>
      </div>
    </Card>
  );
}

/**
 * What one thread keeps on disk, from its More menu: its worktree and images. A settled thread's
 * worktree can be removed here, as in Settings (nothing is lost: the backend refuses if it would be).
 */
export function ThreadStorageDialog({
  thread,
  open,
  onOpenChange,
  onOpenStorage,
}: {
  thread: Thread;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opens Settings' storage section; undefined for a linked computer's thread, whose settings are there. */
  onOpenStorage?: () => void;
}) {
  const machine = machineOf(thread.id);
  const storage = useStorage({ threadId: thread.id }, open);
  const { report } = storage;
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const own = report?.threads[0];
  const worktreePath = thread.worktreePath;
  const canRemove = thread.settledAt !== null && !!own?.worktree && !!worktreePath && !thread.assistant;

  const remove = async () => {
    if (!worktreePath) return;
    setRemoving(true);
    try {
      const { keptBranch } = await window.nimis.removeDiskWorktree(worktreePath, thread.id);
      toast.success(keptBranch ? `Removed the worktree. Kept the branch ${keptBranch}: it has commits that aren't merged.` : "Removed the worktree.");
      storage.reload();
    } catch (err) {
      showError(err);
    }
    setRemoving(false);
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Storage</DialogTitle>
            <DialogDescription>What this thread keeps on {machine ? `${machine}’s disk` : "disk"}. Measured in the background and kept for 10 minutes.</DialogDescription>
          </DialogHeader>
          {!own ? (
            <Placeholder error={storage.error} />
          ) : (
            <dl className="grid grid-cols-[1fr_auto] gap-y-2.5 text-sm [&>dd]:pl-4">
              <dt>
                <div>Worktree</div>
                <div className="text-xs text-muted-foreground">
                  {own.worktree
                    ? (buildLabel(own.worktree) ?? "No build output or dependencies")
                    : thread.projectId === NO_PROJECT
                      ? "Its folder is excluded from this total. Saved files remain after deletion."
                    : thread.workspace === "local"
                      ? "Has no worktree of its own. The folder it runs in isn't counted"
                      : "None: it was removed"}
                </div>
              </dt>
              <dd className="text-right">{own.worktree ? <Size size={own.worktree} /> : <span className="text-muted-foreground">—</span>}</dd>
              <dt>
                <div>Images and attachments</div>
                <div className="text-xs text-muted-foreground">From tool calls and messages; deleted with the thread</div>
              </dt>
              <dd className="text-right">
                <Size size={own.images} />
              </dd>
              <dt className="border-t pt-2.5 font-medium">Total</dt>
              <dd className="border-t pt-2.5 text-right font-medium">
                <Size size={own.total} />
              </dd>
            </dl>
          )}
          {own && (
            <p className="text-xs text-muted-foreground">
              {[measuredLabel(own.total), own.worktree && thread.settledAt === null && "Settle the thread to be able to remove its worktree."].filter(Boolean).join(" · ")}
            </p>
          )}
          {own && storage.error && <p className="text-xs text-destructive">Couldn't update: {storage.error}</p>}
          <DialogFooter className="gap-2 sm:justify-between">
            {onOpenStorage ? <Button variant="ghost" size="sm" onClick={() => (onOpenChange(false), onOpenStorage())}>
              <HardDrive /> All storage
            </Button> : <span />}
            <div className="flex gap-2 max-sm:*:flex-1">
              <RefreshButton storage={storage} />
              {canRemove && (
                <Button variant="outline" size="sm" className="text-destructive" disabled={removing} onClick={() => setConfirming(true)}>
                  <Trash2 /> Remove worktree…
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this thread's worktree{machine && ` on ${machine}`}?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2">
                <RemovalNotes bytes={own?.worktree?.bytes ?? 0} partial={own?.worktree?.partial ?? true} settledThreads={1} />
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void remove()}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
