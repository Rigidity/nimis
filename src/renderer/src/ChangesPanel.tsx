// What a thread has changed, next to the chat: its worktree's commits since its base and what isn't
// committed yet, file by file, with each file's diff on demand.

import { ChevronRight, FileDiff, Loader2, PanelRightClose, RotateCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ChangeSection, type ChangeTotals, type FileChange, type FileChangeStatus, sameTotals, type Thread, type ThreadChanges } from "@shared/types";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { errorText } from "./errors";
import { PanelButton, PanelNotice, SidePanel } from "./SidePanel";

const WIDTH_KEY = "nimis.changesPanelWidth";
/** How often an open panel looks again, to catch changes made outside a turn (by the user, say). */
const POLL_MS = 5000;
/** Diffs longer than this are shown without highlighting, which would take too long. */
const MAX_HIGHLIGHTED = 150_000;

/** Threads whose changes panel is open, kept while the app runs so switching threads doesn't lose it. */
const openPanels = new Set<string>();

/** Whether the thread's changes panel is open. ThreadView is keyed by thread, so the id never changes under it. */
export function useChangesPanel(threadId: string) {
  const [open, setOpenState] = useState(() => openPanels.has(threadId));
  const setOpen = (value: boolean) => {
    if (value) openPanels.add(threadId);
    else openPanels.delete(threadId);
    setOpenState(value);
  };
  return [open, setOpen] as const;
}

/** Lines added and removed, as "+12 −3" in the theme's colours. */
export function ChangeCounts({ totals, className }: { totals: Pick<ChangeTotals, "added" | "removed">; className?: string }) {
  return (
    <span className={cn("flex shrink-0 items-center gap-1 font-mono tabular-nums", className)}>
      <span className="text-success">+{totals.added}</span>
      <span className="text-destructive">−{totals.removed}</span>
    </span>
  );
}

/**
 * The thread's changes, loaded when the panel opens and again when its totals change, when its status
 * does (a turn ending, say), every few seconds while the window is visible, and on `refresh`.
 */
function useThreadChanges(thread: Thread) {
  const [changes, setChanges] = useState<ThreadChanges | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** Moves on with each load, so open diffs load again too (an edit can change a file without changing its counts). */
  const [version, setVersion] = useState(0);
  const threadId = thread.id;
  const seq = useRef(0);
  /** The totals of the last load, so the changes-updated event that load itself caused doesn't load again. */
  const lastTotals = useRef<ChangeTotals | null>(null);
  /**
   * Whether a load is on its way, and the totals of the last changes-updated event that came meanwhile
   * (`undefined` for none). A load's own event can arrive before its answer, so events wait for it.
   */
  const inFlight = useRef(false);
  const heldEvent = useRef<ChangeTotals | null | undefined>(undefined);

  /** Loads them again; `visibly` shows the spinner (the background checks don't). */
  const refresh = useCallback((visibly = false) => {
    const mine = ++seq.current;
    inFlight.current = true;
    if (visibly) setLoading(true);
    const settle = (totals: ChangeTotals | null) => {
      inFlight.current = false;
      const held = heldEvent.current;
      heldEvent.current = undefined;
      // Something changed again after this load counted.
      if (held !== undefined && !sameTotals(held, totals)) refresh();
    };
    window.nimis.getChanges(threadId).then(
      (c) => {
        if (mine !== seq.current) return;
        lastTotals.current = c?.totals ?? null;
        settle(lastTotals.current);
        setVersion((v) => v + 1);
        setChanges(c);
        setError(null);
        setLoading(false);
      },
      (err: unknown) => {
        if (mine !== seq.current) return;
        settle(lastTotals.current);
        setError(errorText(err));
        setLoading(false);
      },
    );
  }, [threadId]);

  useEffect(() => {
    const off = window.nimis.onEvent((e) => {
      if (e.type !== "changes-updated" || e.threadId !== threadId) return;
      if (inFlight.current) heldEvent.current = e.totals;
      // Not the totals this panel's own load just counted.
      else if (!sameTotals(e.totals, lastTotals.current)) refresh();
    });
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, POLL_MS);
    return () => {
      off();
      clearInterval(poll);
      seq.current++;
      inFlight.current = false;
    };
  }, [threadId, refresh]);

  // On opening, and when a turn ends or setup finishes, which can commit work without changing the net totals.
  useEffect(() => {
    refresh();
  }, [thread.status, thread.worktreePath, refresh]);

  return { changes, error, loading, version, refresh };
}

export function ChangesPanel({ thread, onHide }: { thread: Thread; onHide: () => void }) {
  const { changes, error, loading, version, refresh } = useThreadChanges(thread);
  const worktree = thread.worktreePath !== null;

  const empty = changes && changes.committed.length === 0 && changes.uncommitted.length === 0;
  return (
    <SidePanel widthKey={WIDTH_KEY} label="Resize the changes">
      <div className="flex items-center gap-2 border-b py-1.5 pr-2 pl-3 text-sm">
        <span className="font-medium">Changes</span>
        {changes && changes.totals.files > 0 && (
          <>
            <ChangeCounts totals={changes.totals} className="text-xs" />
            <span className="text-xs text-muted-foreground">
              {changes.totals.files} {changes.totals.files === 1 ? "file" : "files"}
            </span>
          </>
        )}
        <span className="flex-1" />
        <PanelButton label="Refresh" onClick={() => refresh(true)}>
          {loading ? <Loader2 className="animate-spin" /> : <RotateCw />}
        </PanelButton>
        <PanelButton label="Hide changes" onClick={onHide}>
          <PanelRightClose />
        </PanelButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {changes && (
          <p className="px-3 pt-2.5 pb-1 text-xs text-muted-foreground">
            {changes.base ? (
              <>
                Since this branch left <span className="font-mono">{changes.base.ref}</span> at{" "}
                <span className="font-mono">{changes.base.commit.slice(0, 7)}</span>.
              </>
            ) : worktree ? (
              "This branch has no base to compare its commits with, so only what isn't committed is shown."
            ) : (
              "This thread runs in the project folder, so these are the folder's uncommitted changes, whoever made them."
            )}
          </p>
        )}
        {error ? (
          <PanelNotice className="px-6 py-16" icon={<TriangleAlert className="text-warning" />} title="Couldn't read the changes">
            <span className="break-all">{error}</span>
          </PanelNotice>
        ) : !changes ? (
          loading ? (
            <PanelNotice className="px-6 py-16" icon={<Loader2 className="animate-spin" />} title="Reading the changes…" />
          ) : (
            <PanelNotice className="px-6 py-16" icon={<FileDiff />} title="Nothing to show yet">
              {worktree ? "The worktree folder isn't there any more." : thread.workspace === "local" ? "The project folder isn't there." : "The worktree is still being set up."}
            </PanelNotice>
          )
        ) : empty ? (
          <PanelNotice className="px-6 py-16" icon={<FileDiff />} title="No changes yet">
            {worktree ? "Nothing has changed since the branch started." : "The project folder has no uncommitted changes."}
          </PanelNotice>
        ) : (
          <>
            {worktree && changes.base && (
              <Section threadId={thread.id} section="committed" title="Committed" files={changes.committed} version={version} />
            )}
            <Section threadId={thread.id} section="uncommitted" title="Uncommitted" files={changes.uncommitted} version={version} />
            {changes.untrackedOmitted > 0 && (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                {changes.untrackedOmitted} more untracked {changes.untrackedOmitted === 1 ? "file isn't" : "files aren't"} listed or counted.
              </p>
            )}
          </>
        )}
      </div>
    </SidePanel>
  );
}

function Section({ threadId, section, title, files, version }: { threadId: string; section: ChangeSection; title: string; files: FileChange[]; version: number }) {
  return (
    <section className="pb-2">
      <h3 className="sticky top-0 z-10 flex items-center gap-2 bg-background px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
        {title}
        <span className="tabular-nums">{files.length}</span>
      </h3>
      {files.length === 0 ? (
        <p className="px-3 py-1 text-xs text-muted-foreground/70">None</p>
      ) : (
        files.map((file) => <FileRow key={`${file.untracked ? "u" : "t"}\0${file.oldPath ?? ""}\0${file.path}`} threadId={threadId} section={section} file={file} version={version} />)
      )}
    </section>
  );
}

const STATUS: Record<FileChangeStatus, { letter: string; label: string; className: string }> = {
  added: { letter: "A", label: "Added", className: "text-success" },
  modified: { letter: "M", label: "Modified", className: "text-warning" },
  deleted: { letter: "D", label: "Deleted", className: "text-destructive" },
  renamed: { letter: "R", label: "Renamed", className: "text-info" },
};

function FileRow({ threadId, section, file, version }: { threadId: string; section: ChangeSection; file: FileChange; version: number }) {
  const [open, setOpen] = useState(false);
  const status = STATUS[file.status];
  const slash = file.path.lastIndexOf("/");
  const label = file.untracked ? "Untracked" : status.label;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button
          className="group flex w-full items-center gap-1.5 px-3 py-1 text-left text-xs hover:bg-accent"
          title={file.oldPath ? `${label}: ${file.oldPath} → ${file.path}` : `${label}: ${file.path}`}
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
          <span className={cn("w-3 shrink-0 font-mono font-semibold", status.className)} aria-label={label}>
            {file.untracked ? "U" : status.letter}
          </span>
          <span className="flex min-w-0 flex-1 font-mono">
            {slash >= 0 && <span className="truncate text-muted-foreground">{file.path.slice(0, slash + 1)}</span>}
            <span className="shrink-0">{file.path.slice(slash + 1)}</span>
          </span>
          {file.added === null ? (
            <span className="shrink-0 text-muted-foreground">binary</span>
          ) : (
            <ChangeCounts totals={{ added: file.added, removed: file.removed ?? 0 }} />
          )}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 pt-1 pb-2">
        {open && <FileDiffView threadId={threadId} section={section} path={file.path} untracked={!!file.untracked} version={version} />}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** One file's diff, fetched when it's opened and again with each load of the listing (re-highlighted only if it changed). */
function FileDiffView({ threadId, section, path, untracked, version }: { threadId: string; section: ChangeSection; path: string; untracked: boolean; version: number }) {
  const [diff, setDiff] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    window.nimis.getFileDiff(threadId, section, path, untracked).then(
      (d) => {
        if (!live) return;
        setDiff(d);
        setError(null);
      },
      (err: unknown) => {
        if (live) setError(errorText(err));
      },
    );
    return () => {
      live = false;
    };
  }, [threadId, section, path, untracked, version]);

  if (error) return <p className="text-xs text-destructive">{error}</p>;
  if (diff === null) return <p className="text-xs text-muted-foreground">Loading the diff…</p>;
  const body = diffBody(diff);
  if (!body.trim()) return <p className="text-xs text-muted-foreground">No differences in the text (a change of mode, say, or an empty file).</p>;
  if (body.length > MAX_HIGHLIGHTED) return <pre className="overflow-x-auto rounded-md border p-3 font-mono text-xs whitespace-pre-wrap break-words">{body}</pre>;
  return <CodeBlock code={body} language="diff" unbounded />;
}

/** A file's diff without git's header lines (diff --git, index, ---, +++), which the row already says. */
export function diffBody(diff: string): string {
  const start = diff.search(/^@@ /m);
  // A binary file, or a rename or mode change with no hunks: git's own summary says what changed.
  if (start < 0) return diff.split("\n").filter((line) => /^(Binary files|rename |similarity |old mode|new mode|deleted file|new file)/.test(line)).join("\n");
  return diff.slice(start).replace(/\n$/, "");
}
