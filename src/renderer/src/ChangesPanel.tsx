// What a thread has changed, next to the chat: its worktree's commits since its base and what isn't
// committed yet, file by file, with each file's diff on demand.

import { Button } from "@/components/ui/button";
import { ChevronRight, FileDiff, Loader2, RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ChangeTotals, type FileChange, type FileChangeStatus, isSettingUp, sameTotals, type Thread, type ThreadChanges } from "@shared/types";
import { cn } from "@/lib/utils";
import { errorText } from "./errors";
import { PanelButton, PanelNotice, PlacementButtons, SidePanel } from "./SidePanel";

import { reviewKey, type ReviewRequest, type ReviewList, type ReviewFile } from "@shared/types";
import { quoteBlock, quoteLabel, type DiffQuote } from "./diffQuotes";
import { viaHttp } from "./httpBridge";
import { useNearby } from "./useNearby";
import { ReviewDiff, type Display } from "./ReviewDiff";
import { generated } from "./reviewModel";
import { useMemo, useSyncExternalStore } from "react";
import { ChevronsDownUp, ChevronsUpDown, Columns2, WrapText, Space, ArrowUp, ArrowDown } from "lucide-react";

const WIDTH_KEY = "nimis.changesPanelWidth";
/** How often an open panel looks again, to catch changes made outside a turn (by the user, say). */
const POLL_MS = 5000;
/** Where the panel's notices sit: below its header, in the scrolling list. */
const NOTICE = "px-6 py-16";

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
  /** Moves on when the panel closes, so a load that was on its way is dropped. */
  const seq = useRef(0);
  /** The totals of the last load, so the changes-updated event that load itself caused doesn't load again. */
  const lastTotals = useRef<ChangeTotals | null>(null);
  /**
   * Whether a load is on its way; whether to load again once it's back (asked for meanwhile); and the
   * totals of the last changes-updated event that came meanwhile (`undefined` for none). Loads never
   * overlap, so a slow repository still shows something, and a load's own event, which can arrive
   * before its answer, waits to be compared with it.
   */
  const inFlight = useRef(false);
  const loadAgain = useRef(false);
  const heldEvent = useRef<ChangeTotals | null | undefined>(undefined);

  /** Loads them again (after the load on its way, if there is one); `visibly` shows the spinner (the background checks don't). */
  const refresh = useCallback(
    (visibly = false) => {
      if (visibly) setLoading(true);
      if (inFlight.current) {
        loadAgain.current = true;
        return;
      }
      inFlight.current = true;
      const mine = seq.current;
      const settle = (totals: ChangeTotals | null) => {
        inFlight.current = false;
        const again = loadAgain.current;
        const held = heldEvent.current;
        loadAgain.current = false;
        heldEvent.current = undefined;
        // Asked for again meanwhile, or something changed after this load counted.
        if (again || (held !== undefined && !sameTotals(held, totals))) refresh();
      };
      window.nimis.getChanges(threadId).then(
        (c) => {
          if (mine !== seq.current) return;
          lastTotals.current = c?.totals ?? null;
          setVersion((v) => v + 1);
          setChanges(c);
          setError(null);
          // A Refresh asked for during this load keeps spinning until the load it asked for is done.
          if (!loadAgain.current) setLoading(false);
          settle(lastTotals.current);
        },
        (err: unknown) => {
          if (mine !== seq.current) return;
          setError(errorText(err));
          if (!loadAgain.current) setLoading(false);
          settle(lastTotals.current);
        },
      );
    },
    [threadId],
  );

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
      loadAgain.current = false;
      heldEvent.current = undefined;
    };
  }, [threadId, refresh]);

  // On opening, and when a turn ends or setup finishes, which can commit work without changing the net totals.
  useEffect(() => {
    refresh();
  }, [thread.status, thread.worktreePath, refresh]);

  return { changes, error, loading, version, refresh };
}

const STATUS: Record<FileChangeStatus, { letter: string; label: string; className: string }> = {
  added: { letter: "A", label: "Added", className: "text-success" },
  modified: { letter: "M", label: "Modified", className: "text-warning" },
  deleted: { letter: "D", label: "Deleted", className: "text-destructive" },
  renamed: { letter: "R", label: "Renamed", className: "text-info" },
};

interface Pending {
  quotes: DiffQuote[];
  body: string;
  source: string;
}
// A paired request can still be in flight when the user closes and reopens
// Changes. Keep its submission state with the draft until it settles.
const emptyBatch = { pending: [] as Pending[], busy: false, error: "" };
const drafts = new Map<string, typeof emptyBatch>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function updateBatch(id: string, pending: Pending[], busy = false, error = "") {
  if (pending.length) drafts.set(id, { pending, busy, error });
  else drafts.delete(id);
  for (const listener of listeners) listener();
}
type Snapshot = ReviewFile & { viewed: string | null; viewedMode?: string };

export function ChangesPanel({
  thread,
  tab,
  onPlacement,
  onHide,
  onQuote,
}: {
  thread: Thread;
  tab: boolean;
  onPlacement?: (tab: boolean) => void;
  onHide: () => void;
  onQuote: (quotes: DiffQuote[]) => void;
}) {
  const { changes, error, loading, version, refresh } = useThreadChanges(thread);
  const id = thread.id;
  const [source, choose] = useState("");
  const [commits, history] = useState<{ sha: string; title: string }[]>([]);
  const [remote, setRemote] = useState<ReviewList>();
  const [retry, reload] = useState(0);
  const [problem, report] = useState("");
  const [unchanged, setUnchanged] = useState<Set<string>>(new Set());
  const comparison = useCallback(
    (key: string, same: boolean) =>
      setUnchanged((previous) => {
        if (previous.has(key) === same) return previous;
        const next = new Set(previous);
        if (same) next.add(key);
        else next.delete(key);
        return next;
      }),
    [],
  );
  const [paths, setPaths] = useState<string[]>([]);
  const viewed = useMemo(() => new Set(paths), [paths]);
  const [filter, search] = useState("");
  const [split, columns] = useState(false);
  const [wrap, flow] = useState(true);
  const [ignore, spaces] = useState(false);
  const [since, delta] = useState(true);
  const [only, restrict] = useState(false);
  const [all, expand] = useState<boolean>();
  const [overrides, override] = useState<Record<string, boolean>>({});
  const [dark, theme] = useState(document.documentElement.classList.contains("dark"));
  const [selection, select] = useState<DiffQuote[]>([]);
  const pendingCount = useSyncExternalStore(subscribe, () => drafts.get(id)?.pending.length ?? 0);
  const [edit, editor] = useState(false);

  const list = useRef<HTMLDivElement>(null);
  const mobile = !onPlacement || (viaHttp() && !["localhost", "127.0.0.1"].includes(location.hostname));
  const display = useMemo(() => ({ split: split && !mobile, wrap, dark }), [split, mobile, wrap, dark]);

  useEffect(() => {
    const observer = new MutationObserver(() => theme(document.documentElement.classList.contains("dark")));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let live = true;
    window.nimis
      .viewedPaths(id)
      .then((p) => {
        if (live) setPaths(p);
      })
      .catch((e) => report(errorText(e)));
    if (!changes?.base) history([]);
    if (changes?.base)
      window.nimis
        .reviewCommits(id)
        .then((c) => {
          if (live) history(c);
        })
        .catch((e) => report(errorText(e)));
    return () => {
      live = false;
    };
  }, [id, version]);
  useEffect(() => {
    let live = true;
    setRemote(undefined);
    report("");
    select([]);
    if (source)
      window.nimis.reviewList(id, source).then(
        (r) => {
          if (live) setRemote(r);
        },
        (e) => {
          if (live) report(errorText(e));
        },
      );
    return () => {
      live = false;
    };
  }, [id, source, retry]);
  useEffect(() => {
    if (source && !(source.includes("#") ? thread.links.some((l) => l.kind === "github-pr" && l.ref === source) : commits.some((c) => c.sha === source))) {
      choose("");
      setRemote(undefined);
      select([]);
    }
  }, [source, thread.links, commits]);
  function jump(hunk: boolean, direction: number) {
    const root = list.current!;
    const targets = Array.from(root.querySelectorAll<HTMLElement>(hunk ? "[data-hunk]" : "article"));
    const top = root.getBoundingClientRect().top + (hunk ? 40 : 0);
    const next = (direction > 0 ? targets : targets.reverse()).find(
      (t) => t.getClientRects().length && (t.getBoundingClientRect().top - top) * direction > 3,
    );
    next?.scrollIntoView({ block: "start" });
  }
  const sections = source
    ? remote
      ? [{ title: source.includes("#") ? "Pull request · " + remote.revision.slice(0, 7) : "Commit " + source.slice(0, 7), files: remote.files, source }]
      : []
    : changes
      ? [
          { title: "Committed", files: changes.committed, source: "committed" },
          { title: "Uncommitted", files: changes.uncommitted, source: "uncommitted" },
        ]
      : [];
  const rows = sections.map((s) => ({
    ...s,
    files: s.files.filter((f) => f.path.toLowerCase().includes(filter.toLowerCase()) && (!only || viewed.has(reviewKey({ ...f, source: s.source })))),
  }));
  const emptyTitle =
    (source && !remote) || (!source && loading)
      ? "Loading…"
      : !source && !changes
        ? isSettingUp(thread.status)
          ? "Setting up the worktree…"
          : thread.workspace === "local"
            ? "Project folder unavailable"
            : "Worktree unavailable"
        : filter || only
          ? "No matching files"
          : "No changes yet";
  const counts = rows.map((s) => s.files.filter((f) => !only || !unchanged.has(reviewKey({ ...f, source: s.source }))).length);
  return (
    <SidePanel widthKey={WIDTH_KEY} label="Resize the changes" tab={tab}>
      <div
        className="flex min-h-0 flex-1 flex-col text-xs"
        data-review-navigation
        tabIndex={0}
        onKeyDown={(e) => {
          if (
            e.target instanceof HTMLInputElement ||
            e.target instanceof HTMLTextAreaElement ||
            e.target instanceof HTMLSelectElement ||
            e.metaKey ||
            e.ctrlKey ||
            e.altKey
          )
            return;
          if (["j", "k", "n", "p"].includes(e.key)) {
            e.preventDefault();
            jump("np".includes(e.key), "jn".includes(e.key) ? 1 : -1);
          }
        }}
      >
        <div className="flex items-center gap-2 border-b px-2 py-1.5">
          <strong className="text-sm font-medium">Changes</strong>
          <select
            aria-label="Review source"
            className="min-w-0 flex-1 truncate rounded bg-muted p-1.5"
            value={source}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">All changes</option>
            {thread.links
              .filter((l) => l.kind === "github-pr")
              .map((l) => (
                <option key={l.ref} value={l.ref}>
                  PR · {l.ref}
                </option>
              ))}
            {commits.map((c) => (
              <option key={c.sha} value={c.sha}>
                {c.sha.slice(0, 7)} · {c.title}
              </option>
            ))}
          </select>
          <PanelButton
            label="Refresh"
            onClick={() => {
              refresh(true);
              reload((x) => x + 1);
            }}
          >
            {loading ? <Loader2 className="animate-spin" /> : <RotateCw />}
          </PanelButton>
          <PlacementButtons tab={tab} name="changes" onPlacement={onPlacement} onHide={onHide} />
        </div>
        <div className="flex flex-wrap items-center gap-0.5 border-b px-2 py-1.5">
          <input
            className="mr-1 min-w-20 flex-1 rounded border bg-background px-2 py-1"
            placeholder="Filter paths"
            aria-label="Filter paths"
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
          {!mobile && (
            <PanelButton label={split ? "Unified view" : "Split view"} aria-pressed={split} onClick={() => columns(!split)}>
              <Columns2 />
            </PanelButton>
          )}
          <PanelButton label="Wrap lines" aria-pressed={wrap} onClick={() => flow(!wrap)}>
            <WrapText />
          </PanelButton>
          <PanelButton label="Ignore whitespace" aria-pressed={ignore} onClick={() => spaces(!ignore)}>
            <Space />
          </PanelButton>
          <PanelButton
            label="Expand all"
            onClick={() => {
              expand(true);
              override({});
            }}
          >
            <ChevronsUpDown />
          </PanelButton>
          <PanelButton
            label="Collapse all"
            onClick={() => {
              expand(false);
              override({});
            }}
          >
            <ChevronsDownUp />
          </PanelButton>
          <PanelButton label="Previous file (K) · Shift for previous hunk (P)" onClick={(e) => jump(e.shiftKey, -1)}>
            <ArrowUp />
          </PanelButton>
          <PanelButton label="Next file (J) · Shift for next hunk (N)" onClick={(e) => jump(e.shiftKey, 1)}>
            <ArrowDown />
          </PanelButton>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-b px-3 py-2 text-muted-foreground">
          <label>
            <input type="checkbox" checked={since} onChange={() => delta(!since)} /> Since viewed
          </label>
          <label>
            <input type="checkbox" checked={only} onChange={() => restrict(!only)} /> Changed since viewed only
          </label>
          {pendingCount > 0 && (
            <button className="ml-auto font-medium text-info" onClick={() => editor(!edit)}>
              Pending ({pendingCount})
            </button>
          )}
        </div>
        <ReviewComments {...{ id, selection, select, source, edit, editor, onQuote }} />
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto pointer-coarse:overscroll-none">
          {(problem || (!source && error)) && <p className="break-all p-3 text-destructive">{problem || error}</p>}
          {remote?.warning && <p className="p-2 text-warning">{remote.warning}</p>}
          {!source && changes && (
            <p className="px-3 pt-2 text-muted-foreground">
              {changes.base
                ? "Since " + changes.base.ref + " · " + changes.base.commit.slice(0, 7)
                : thread.workspace === "local"
                  ? "Project folder · includes everyone’s changes"
                  : "Uncommitted changes only"}
            </p>
          )}
          {!counts.some(Boolean) && !problem && (source || !error) && <PanelNotice className={NOTICE} icon={<FileDiff />} title={emptyTitle} />}
          {rows.map(
            (section, index) =>
              section.files.length > 0 && (
                <section key={section.source}>
                  {counts[index] > 0 && (
                    <h3 className="flex items-center gap-2 p-3 font-medium text-muted-foreground">
                      {section.title} · {counts[index]}
                    </h3>
                  )}
                  {section.files.map((file) => {
                    const request = {
                      source: section.source,
                      path: file.path,
                      separateDeletion: file.separateDeletion,
                      untracked: file.untracked,
                      revision: remote?.revision,
                    };
                    const key = reviewKey(request);
                    return (
                      <FileRow
                        key={JSON.stringify([key, request.revision, !!file.untracked, file.status, file.oldPath])}
                        {...{ file, request, id, ignore, since, only, display, select }}
                        comparison={comparison}
                        marked={viewed.has(key)}
                        version={source ? retry : version}
                        open={overrides[key] ?? all ?? !generated(file.path)}
                        toggle={(value) => override({ ...overrides, [key]: value })}
                        mark={(value) => setPaths((p) => [...p.filter((k) => k !== key), ...(value ? [key] : [])])}
                      />
                    );
                  })}
                </section>
              ),
          )}
          {!source && !!changes?.untrackedOmitted && <p className="p-2">{changes.untrackedOmitted} more untracked files omitted.</p>}
        </div>
      </div>
    </SidePanel>
  );
}

function FileRow({
  comparison,
  file,
  request,
  id,
  version,
  open,
  toggle,
  marked,
  mark,
  ignore,
  since,
  only,
  display,
  select,
}: {
  file: FileChange;
  comparison: (key: string, same: boolean) => void;
  request: ReviewRequest;
  id: string;
  version: number;
  open: boolean;
  toggle: (v: boolean) => void;
  marked: boolean;
  mark: (v: boolean) => void;
  ignore: boolean;
  since: boolean;
  only: boolean;
  display: Display;
  select: (q: DiffQuote[]) => void;
}) {
  const { ref, near } = useNearby();
  const [data, set] = useState<Snapshot>();
  const [visited, visit] = useState(false);
  useEffect(() => {
    if (near) visit(true);
  }, [near]);
  const [error, fail] = useState("");
  const [saving, save] = useState(false);
  const [saveError, setSaveError] = useState("");
  const key = reviewKey(request);
  const effectiveSince = since && data?.viewed != null;
  const input = useMemo(() => data && { ...data, ignore, since: effectiveSince }, [data, ignore, effectiveSince]);
  const [lastVisible, remember] = useState(input);
  useEffect(() => {
    if (near) remember(input);
  }, [near, input]);
  const visible = near ? input : lastVisible;
  // A poll never invalidates an outstanding read. Only leaving the row or
  // writing a new baseline does. A slow device gets one trailing refresh.
  const refresh = useRef<(() => void) | null>(null);
  const enabled = (near || only) && (open || marked) && !saving;
  useEffect(() => {
    if (!enabled) return;
    let live = true,
      active = false,
      again = false;
    async function load() {
      if (active) {
        again = true;
        return;
      }
      active = true;
      try {
        const r = await window.nimis.reviewFile(id, request);
        if (live) {
          fail("");
          set((d) =>
            d &&
            d.before === r.before &&
            d.after === r.after &&
            d.viewed === r.viewed &&
            d.binary === r.binary &&
            d.mode === r.mode &&
            d.oldMode === r.oldMode &&
            d.viewedMode === r.viewedMode
              ? d
              : r,
          );
        }
      } catch (e) {
        if (live) fail(errorText(e));
      } finally {
        active = false;
        if (live && again) {
          again = false;
          void load();
        }
      }
    }
    refresh.current = load;
    return () => {
      live = false;
      refresh.current = null;
    };
  }, [enabled, id, key]);
  useEffect(() => {
    refresh.current?.();
  }, [version, enabled, key, marked]);
  const changed = data && data.viewed !== null && (data.binary || data.after !== data.viewed || data.mode !== data.viewedMode);
  const oldMode = since && data?.viewedMode ? data.viewedMode : data?.oldMode;
  const same = !!data && data.viewed !== null && !error && !changed;
  useEffect(() => comparison(key, same), [key, same, comparison]);
  const status = STATUS[file.status];
  const slash = file.path.lastIndexOf("/");
  return (
    <article className="border-b" hidden={only && same}>
      <div ref={ref} className="sticky top-0 z-10 flex items-center gap-1.5 border-y bg-muted px-2 py-1.5">
        <button
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          aria-expanded={open}
          title={file.oldPath ? file.oldPath + " → " + file.path : file.path}
          onClick={() => toggle(!open)}
        >
          <ChevronRight className={cn("size-3.5 shrink-0", open && "rotate-90")} />
          <span aria-label={file.untracked ? "Untracked" : status.label} className={status.className}>
            {file.untracked ? "U" : status.letter}
          </span>
          <span className="flex min-w-0 flex-1 font-mono">
            <span className="truncate text-muted-foreground">{file.path.slice(0, slash + 1)}</span>
            <span className="max-w-full truncate">{file.path.slice(slash + 1)}</span>
          </span>
          {file.added !== null && <ChangeCounts totals={{ added: file.added, removed: file.removed ?? 0 }} />}
        </button>
        {changed && !data.binary && (
          <button disabled={saving || !!error} className="text-info" onClick={() => void update(true)}>
            Mark new viewed
          </button>
        )}
        <label>
          <input
            type="checkbox"
            disabled={saving || (!marked && (!data || data.binary || !!error))}
            checked={marked}
            onChange={() => void update(!marked)}
          />{" "}
          Viewed
        </label>
      </div>
      {saveError && <p role="alert" className="break-all p-2 text-destructive">{saveError}</p>}
      {open && oldMode && data?.mode && oldMode !== data.mode && (
        <p className="px-3 pt-2 font-mono">
          Mode {oldMode} → {data.mode}
        </p>
      )}
      {error ? (
        <p className="break-all p-2 text-destructive">{error}</p>
      ) : (
        open &&
        (near || visited) &&
        !(only && same) &&
        (!visible ? (
          <p className="p-2">Loading…</p>
        ) : visible.binary ? (
          <p className="p-2">Binary file</p>
        ) : (
          <ReviewDiff input={visible} path={file.path} previousPath={file.oldPath} display={display} select={select} />
        ))
      )}
    </article>
  );
  async function update(value: boolean) {
    if (value && (!data || data.binary)) return;
    save(true);
    setSaveError("");
    const viewed = value ? data!.after : null;
    try {
      await window.nimis.setViewed(id, key, viewed, data?.mode);
      mark(value);
      set((d) => d && { ...d, viewed, viewedMode: value ? d.mode : undefined });
    } catch (e) {
      setSaveError(errorText(e));
    } finally {
      save(false);
    }
  }
}

function ReviewComments({
  id,
  selection,
  select,
  source,
  edit,
  editor,
  onQuote,
}: {
  id: string;
  selection: DiffQuote[];
  select: (q: DiffQuote[]) => void;
  source: string;
  edit: boolean;
  editor: (value: boolean) => void;
  onQuote: (q: DiffQuote[]) => void;
}) {
  const { pending, busy, error } = useSyncExternalStore(subscribe, () => drafts.get(id) ?? emptyBatch);
  const save = (items: Pending[]) => updateBatch(id, items);
  return (
    <>
      {" "}
      {selection.length > 0 && (
        <div className="flex items-center gap-2 border-b bg-muted px-2 py-1">
          <span className="min-w-0 flex-1 truncate">{selection.map(quoteLabel).join(", ")}</span>
          <Button
            size="sm"
            onClick={() => {
              onQuote(selection);
              select([]);
            }}
          >
            Quote
          </Button>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              save([...pending, { quotes: selection, body: "", source }]);
              editor(true);
              select([]);
            }}
          >
            Comment
          </Button>
          <button onClick={() => select([])}>×</button>
        </div>
      )}
      {edit && pending.length > 0 && (
        <div className="max-h-[40%] overflow-y-auto border-b p-2">
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {pending.map((p, i) => (
            <div key={i} className="mb-2">
              <button disabled={busy} className="float-right text-destructive" onClick={() => save(pending.filter((x) => x !== p))}>
                Discard
              </button>
              <details>
                <summary className="cursor-pointer break-all">{p.quotes.map(quoteLabel).join(", ")}</summary>
                <pre className="whitespace-pre-wrap">{p.quotes.map(quoteBlock).join("\n")}</pre>
              </details>
              <textarea
                className="mt-1 w-full rounded border p-2"
                disabled={busy}
                placeholder="Leave a comment"
                value={p.body}
                onChange={(e) => save(pending.map((x) => (x === p ? { ...p, body: e.target.value } : x)))}
              />
            </div>
          ))}
          <Button
            size="sm"
            disabled={busy || pending.some((p) => !p.body.trim())}
            onClick={async () => {
              if (drafts.get(id)?.busy) return;
              updateBatch(id, pending, true);
              try {
                await window.nimis.sendMessage(
                  id,
                  "Review comments\n\n" +
                    pending.map((p) => (p.source ? p.source + "\n" : "") + p.quotes.map(quoteBlock).join("\n") + "\n" + p.body).join("\n\n"),
                );
                save([]);
                editor(false);
              } catch (e) {
                updateBatch(id, pending, false, errorText(e));
              }
            }}
          >
            Send {pending.length} to thread
          </Button>
        </div>
      )}
    </>
  );
}
