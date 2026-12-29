import { FolderX, GitBranch, Lock, Trash2, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { DiskWorktree, Project, WorktreeSize } from "@shared/types";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { DiskPart } from "./DiskPart";
import { errorText, showError } from "./errors";
import { useReturnFocus } from "./returnFocus";
import { fileSize } from "./attachmentFiles";
import { type BulkKind, bulkTargets, byProject, missingWorktrees, removable, totalSize, worktreeCount } from "./diskView";
import { mapLimit } from "@shared/mapLimit";
import { STATUS, TONE } from "./status";

/** How many worktrees are asked for at once; the backend measures at most two at a time either way. */
const MEASURE_AT_ONCE = 3;

type Sizes = Record<string, WorktreeSize | "failed">;

/** What the confirm dialog is asking about. */
type Confirm = { kind: BulkKind | "one"; items: DiskWorktree[]; kept: number };

/**
 * The worktrees part of Settings' disk usage: the ones nimis made or looks after, by project, with their
 * size, their thread and whether they hold work, and actions to remove the ones no thread has or whose
 * thread is settled, and to prune the ones whose folders are gone. Scans once it's opened.
 */
export function WorktreesPart({
  projects,
  onOpenThread,
  onRemoved,
  cleared,
  refreshed,
}: {
  projects: Project[];
  onOpenThread: (threadId: string) => void;
  /** Changes when build output was cleared, so sizes are asked for again. */
  cleared: number;
  /** Goes up to list and measure them again, if they've been listed. */
  refreshed: number;
  /** After worktrees were removed or pruned, so the storage overview can measure again. */
  onRemoved: () => void;
}) {
  const [list, setList] = useState<DiskWorktree[] | null>(null);
  const [sizes, setSizes] = useState<Sizes>({});
  /** The latest sizes, for a scan that ends a removal the card was refreshed during. */
  const latestSizes = useRef(sizes);
  latestSizes.current = sizes;
  const [scanning, setScanning] = useState(false);
  const [working, setWorking] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  /** Bumped by each scan, so measuring from an older scan (or after the page closes) stops. */
  const scanId = useRef(0);
  useEffect(() => () => void scanId.current++, []);

  /** Gets the sizes of `items`, from what the storage report measured or is measuring where it has. */
  const measure = async (items: DiskWorktree[], id: number) => {
    await mapLimit(
      items.filter((w) => !w.missing),
      MEASURE_AT_ONCE,
      async ({ path }) => {
        if (id !== scanId.current) return;
        const size = await window.nimis.measureWorktree(path).catch(() => "failed" as const);
        if (id === scanId.current) setSizes((s) => ({ ...s, [path]: size }));
      },
    );
  };

  useEffect(() => {
    if (cleared && list) void measure(list, scanId.current);
  }, [cleared]);
  useEffect(() => {
    if (refreshed && list) void scan(true);
  }, [refreshed]);

  /** Lists the worktrees again; `afresh` gets all their sizes again too, not just ones not known yet. */
  const scan = async (afresh: boolean) => {
    const id = ++scanId.current;
    setScanning(true);
    try {
      const found = await window.nimis.listDiskWorktrees();
      if (id !== scanId.current) return;
      setList(found);
      // After a removal, the others' sizes haven't changed: keep them rather than measure them all again.
      const known: Sizes = afresh ? {} : Object.fromEntries(found.flatMap(({ path }) => (latestSizes.current[path] ? [[path, latestSizes.current[path]]] : [])));
      setSizes(known);
      void measure(
        found.filter((w) => !known[w.path]),
        id,
      );
    } catch (err) {
      showError(err);
    } finally {
      if (id === scanId.current) setScanning(false);
    }
  };

  const remove = async ({ items }: Confirm) => {
    setWorking(true);
    const kept: string[] = [];
    const failed: string[] = [];
    let removed = 0;
    for (const w of items) {
      try {
        const { keptBranch } = await window.nimis.removeDiskWorktree(w.path, null);
        removed++;
        if (keptBranch) kept.push(keptBranch);
      } catch (err) {
        failed.push(`${folderName(w.path)}: ${errorText(err)}`);
      }
    }
    if (removed) toast.success(`Removed ${worktreeCount(removed)}.`);
    if (kept.length) toast.info(`Kept ${kept.length === 1 ? "the branch" : "the branches"} ${kept.join(", ")}: ${kept.length === 1 ? "it has" : "they have"} commits that aren't merged.`);
    if (failed.length) toast.error(`Not removed: ${failed.join("; ")}`);
    setWorking(false);
    void scan(false);
    if (removed) onRemoved();
  };

  const prune = async () => {
    setWorking(true);
    try {
      const { pruned } = await window.nimis.pruneMissingWorktrees();
      toast.success(pruned ? `git forgot ${worktreeCount(pruned)} whose folders were gone.` : "There was nothing to prune.");
      if (pruned) onRemoved();
    } catch (err) {
      showError(err);
    }
    setWorking(false);
    void scan(false);
  };

  const returnFocus = useReturnFocus();
  const askBulk = (kind: BulkKind) => {
    if (!list) return;
    const { items, kept } = bulkTargets(list, kind);
    setConfirm({ kind, items, kept });
  };

  const busy = scanning || working;
  const orphaned = list ? bulkTargets(list, "orphaned") : null;
  const settled = list ? bulkTargets(list, "settled") : null;
  const missing = list ? missingWorktrees(list) : [];
  const total = list ? totalSize(list, sizes) : null;

  return (
    <>
      <DiskPart
        title="Worktrees"
        summary={
          list && total ? (
            <>
              {worktreeCount(list.length)} · {fileSize(total.bytes)}
              {total.buildBytes > 0 && `, ${fileSize(total.buildBytes)} of it build output and dependencies`}
              {total.measuring ? " · measuring…" : total.partial && " · some couldn't be measured"}
            </>
          ) : "Open to check which can go. Removing one never loses work."
        }
        onOpen={() => void (list || scanning || scan(false))}
      >
        {list ? (
          <>
            <p className="text-xs text-muted-foreground">Removing one never loses work: uncommitted changes and unmerged branches are kept.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={busy || !orphaned?.items.length} onClick={() => askBulk("orphaned")}>
                <Trash2 /> Remove worktrees without a thread{orphaned?.items.length ? ` (${orphaned.items.length})` : ""}
              </Button>
              <Button variant="outline" size="sm" disabled={busy || !settled?.items.length} onClick={() => askBulk("settled")}>
                <Trash2 /> Remove settled threads' worktrees{settled?.items.length ? ` (${settled.items.length})` : ""}
              </Button>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>
                    <Button variant="outline" size="sm" disabled={busy || !missing.length} onClick={() => void prune()}>
                      <FolderX /> Prune missing{missing.length ? ` (${missing.length})` : ""}
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent className="max-w-72">
                  Has git forget worktrees whose folders were deleted outside git (git worktree prune), in each project that has one. No files or branches are deleted.
                </TooltipContent>
              </Tooltip>
            </div>
            {list.length === 0 ? (
              <p className="text-xs text-muted-foreground">No worktrees on disk.</p>
            ) : (
              byProject(list, projects).map((group) => (
                <div key={group.projectId}>
                  <div className="mb-2 text-xs font-medium text-muted-foreground">{group.project?.name ?? "Removed project"}</div>
                  <ul className="flex flex-col divide-y rounded-md border">
                    {group.worktrees.map((w) => (
                      <WorktreeRow
                        key={w.path}
                        worktree={w}
                        size={sizes[w.path]}
                        busy={busy}
                        onOpenThread={onOpenThread}
                        onRemove={() => setConfirm({ kind: "one", items: [w], kept: 0 })}
                      />
                    ))}
                  </ul>
                </div>
              ))
            )}
          </>
        ) : scanning ? (
          <p className="text-xs text-muted-foreground">Checking…</p>
        ) : (
          <Button variant="outline" size="sm" className="self-start" onClick={() => void scan(false)}>Try again</Button>
        )}
      </DiskPart>

      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent {...returnFocus}>
          {confirm && <ConfirmText confirm={confirm} sizes={sizes} />}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => confirm && void remove(confirm)}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function folderName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/**
 * What removing worktrees does, for a confirm dialog: how much it frees, what happens to their
 * settled threads (`settledThreads` of them), and to their branches and ignored files.
 */
export function RemovalNotes({ bytes, partial, settledThreads }: { bytes: number; partial: boolean; settledThreads: number }) {
  return (
    <>
      {bytes > 0 && (
        <p>
          Frees {partial ? "at least " : "about "}
          {fileSize(bytes)}.
        </p>
      )}
      {settledThreads > 0 && (
        <p>
          {settledThreads === 1 ? "The thread stays" : "The threads stay"} settled, with {settledThreads === 1 ? "its" : "their"} history, but can't be replied to without a worktree.
        </p>
      )}
      <p>
        Removing never loses work: Nimis refuses if there are uncommitted changes. A branch is deleted with its worktree only if all its commits are merged; otherwise it's
        kept. Files the project's <code>.gitignore</code> covers, such as build output and <code>.env</code> files, are deleted with the worktree.
      </p>
    </>
  );
}

function ConfirmText({ confirm, sizes }: { confirm: Confirm; sizes: Sizes }) {
  const { kind, items, kept } = confirm;
  const { bytes, partial } = totalSize(items, sizes);
  const title =
    kind === "one"
      ? `Remove the worktree ${folderName(items[0].path)}?`
      : kind === "orphaned"
        ? `Remove ${worktreeCount(items.length)} without a thread?`
        : `Remove the worktrees of ${items.length} settled thread${items.length === 1 ? "" : "s"}?`;
  return (
    <AlertDialogHeader>
      <AlertDialogTitle>{title}</AlertDialogTitle>
      <AlertDialogDescription asChild>
        <div className="flex flex-col gap-2">
          <RemovalNotes bytes={bytes} partial={partial} settledThreads={items.filter((w) => w.thread).length} />
          {kept > 0 && (
            <p>
              {kept === 1 ? "1 other is" : `${kept} others are`} left alone: removing {kept === 1 ? "it" : "them"} would lose work, or {kept === 1 ? "it can't" : "they can't"} be
              removed right now.
            </p>
          )}
        </div>
      </AlertDialogDescription>
    </AlertDialogHeader>
  );
}

function WorktreeRow({
  worktree: w,
  size,
  busy,
  onOpenThread,
  onRemove,
}: {
  worktree: DiskWorktree;
  size: WorktreeSize | "failed" | undefined;
  busy: boolean;
  onOpenThread: (threadId: string) => void;
  onRemove: () => void;
}) {
  const canRemove = removable(w);
  const why = w.atRisk ? `Removing it would lose work: ${w.atRisk}.` : w.notRemovable;
  return (
    <li className="flex items-start gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-xs" title={w.path}>
            {folderName(w.path)}
          </span>
          {w.branch && (
            <span className="flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate">{w.branch}</span>
            </span>
          )}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
          {w.thread ? (
            <>
              <button type="button" className="max-w-64 truncate text-left hover:underline" onClick={() => onOpenThread(w.thread!.id)}>
                {w.thread.title}
              </button>
              {w.thread.settled ? (
                <SettledBadge />
              ) : (
                <Badge className={cn("rounded px-1.5 py-px text-[10px]", TONE[STATUS[w.thread.status].tone].badge)}>{STATUS[w.thread.status].label}</Badge>
              )}
            </>
          ) : (
            <Badge className={cn("rounded px-1.5 py-px text-[10px]", TONE.warning.badge)}>No thread</Badge>
          )}
          {w.missing && <Badge className={cn("rounded px-1.5 py-px text-[10px]", TONE.destructive.badge)}>Folder missing</Badge>}
          {w.locked && (
            <Badge className="rounded bg-muted px-1.5 py-px text-[10px] text-muted-foreground">
              <Lock /> Locked
            </Badge>
          )}
          {w.atRisk && (
            <span className="flex items-center gap-1 text-warning">
              <TriangleAlert className="size-3 shrink-0" />
              {capitalize(w.atRisk)}
            </span>
          )}
          {w.unpushed !== null && w.unpushed > 0 && (
            <span className="text-info">
              {w.unpushed} unpushed commit{w.unpushed === 1 ? "" : "s"}
            </span>
          )}
        </div>
      </div>
      <div className="shrink-0 pt-0.5 text-right text-xs tabular-nums">
        {w.missing ? null : size === undefined ? (
          <span className="text-muted-foreground">…</span>
        ) : size === "failed" ? (
          <span className="text-muted-foreground">Unknown</span>
        ) : (
          <>
            <div>{fileSize(size.bytes)}</div>
            {size.buildBytes > 0 && <div className="text-muted-foreground">{fileSize(size.buildBytes)} build</div>}
          </>
        )}
      </div>
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 text-muted-foreground hover:text-destructive"
              aria-label={`Remove ${folderName(w.path)}`}
              disabled={busy || !canRemove}
              onClick={onRemove}
            >
              <Trash2 />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-72">{canRemove ? "Remove this worktree" : why}</TooltipContent>
      </Tooltip>
    </li>
  );
}

/** The chip that marks a settled thread in the storage lists. */
export function SettledBadge({ className }: { className?: string }) {
  return <Badge className={cn("rounded bg-muted px-1.5 py-px text-[10px] text-muted-foreground", className)}>Settled</Badge>;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
