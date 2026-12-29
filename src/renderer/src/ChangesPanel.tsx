// What a thread has changed, next to the chat: its worktree's commits since its base and what isn't
// committed yet, or one turn, commit or PR, file by file, with each file's diff on demand.

import { Button } from "@/components/ui/button";
import { ChevronRight, FileDiff, Loader2, RotateCw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type FileChange, type FileChangeStatus, isSettingUp, type Thread, type ThreadChanges, type TurnChanges, turnOf, turnSource } from "@shared/types";
import { cn } from "@/lib/utils";
import { changeScope, fileVersion, watchChanges } from "./changeRefresh";
import { reviewAnchor } from "./reviewScroll";
import { ChangeCounts } from "./ChangeCounts";
import { LAST_TURN, pickedTurn, TurnOptions, turnScope, turnTime } from "./turnChanges";
import { AlreadyShown, errorText, showError } from "./errors";
import { timeOnDay } from "./time";
import { PanelButton, PanelNotice, PlacementButtons, SidePanel } from "./SidePanel";

import { reviewKey, type ReviewRequest, type ReviewList, type ReviewFile } from "@shared/types";
import { quoteBlock, quoteLabel, reviewComments, type DiffQuote } from "./diffQuotes";
import { viaHttp } from "./httpBridge";
import { useNearby } from "./useNearby";
import { scrollToStart } from "./scrollToStart";
import { useAppearance } from "./appearance";
import { codeColors } from "./codeColors";
import { ReviewImages } from "./ReviewImages";
import { ReviewDiff, type Display } from "./ReviewDiff";
import { generated } from "./reviewModel";
import { useMemo, useSyncExternalStore } from "react";
import { ChevronsDownUp, ChevronsUpDown, Columns2, WrapText, Space, ArrowUp, ArrowDown } from "lucide-react";

const WIDTH_KEY = "nimis.changesPanelWidth";
/** Where the panel's notices sit: below its header, in the scrolling list. */
const NOTICE = "px-6 py-16";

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
export function updateBatch(id: string, pending: Pending[], busy = false, error = "") {
  if (pending.length) drafts.set(id, { pending, busy, error });
  else drafts.delete(id);
  for (const listener of listeners) listener();
}
type Snapshot = ReviewFile & { viewed: string | null; viewedMode?: string };

export function ChangesPanel({
  thread,
  locked,
  offline,
  unsure,
  turns,
  picked,
  onPick: choose,
  tab,
  onPlacement,
  onHide,
  onQuote,
}: {
  thread: Thread;
  /** Nothing can be done to the thread now, so what's viewed can't be marked, nor comments sent. */
  locked: boolean;
  /** The thread's computer can't be reached now. */
  offline: boolean;
  /** The last message may not have arrived, so no other is sent until the user has checked. */
  unsure: boolean;
  /** The thread's recorded turns, newest first; undefined until loaded. */
  turns: TurnChanges[] | undefined;
  /** What the panel shows: "" for all changes, LAST_TURN, or a review source. */
  picked: string;
  onPick: (picked: string) => void;
  tab: boolean;
  onPlacement?: (tab: boolean) => void;
  onHide: () => void;
  /** Undefined where nothing can be written to the thread, so its lines can't be picked either. */
  onQuote: ((quotes: DiffQuote[]) => void) | undefined;
}) {
  const [changes, setChanges] = useState<ThreadChanges | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [listing, setListing] = useState(0);
  const [baselines, setBaselines] = useState(new Map<string, number>());
  const watcher = useRef<ReturnType<typeof watchChanges> | null>(null);
  const id = thread.id;
  const turn = pickedTurn(picked, turns);
  const source = turn ? turnSource(turn.seq) : picked === LAST_TURN ? "" : picked;
  const [commits, history] = useState<{ sha: string; title: string }[]>([]);
  const [result, setRemote] = useState<ReviewList & { source: string; retry: number }>();
  const remote = result?.source === source ? result : undefined;
  const pr = source.includes("#");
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
  const [overrides, override] = useState<Record<string, { open: boolean } | undefined>>({});
  const code = codeColors(useAppearance());
  const [selection, select] = useState<DiffQuote[]>([]);
  const pendingCount = useSyncExternalStore(subscribe, () => drafts.get(id)?.pending.length ?? 0);
  const [edit, editor] = useState(false);

  const list = useRef<HTMLDivElement>(null);
  const restore = useRef<ReturnType<typeof reviewAnchor>>(undefined);
  const paddedRow = useRef<HTMLElement | undefined>(undefined);
  useLayoutEffect(() => {
    const root = list.current;
    if (!root) return;
    if (restore.current) {
      paddedRow.current = restore.current();
      restore.current = undefined;
    } else if (paddedRow.current && (paddedRow.current.hidden || !root.contains(paddedRow.current))) {
      (root.firstElementChild as HTMLElement).style.minHeight = "";
      paddedRow.current = undefined;
    }
  });
  useLayoutEffect(() => {
    if (list.current) {
      (list.current.firstElementChild as HTMLElement).style.minHeight = "";
      list.current.scrollTop = 0;
    }
  }, [filter, source, only, id]);
  function toggleAll(value: boolean) {
    restore.current = reviewAnchor(list.current!);
    expand(value);
    override({});
  }
  const mobile = !onPlacement || (viaHttp() && !["localhost", "127.0.0.1"].includes(location.hostname));
  const display = useMemo(() => ({ split: split && !mobile, wrap, code }), [split, mobile, wrap, code]);

  useEffect(() => {
    const current = watchChanges(window.nimis, id, {
      changes: (value) => {
        setChanges(value);
        setError("");
        setListing((n) => n + 1);
      },
      error: setError,
      loading: setLoading,
      history,
      viewed: setPaths,
      invalidate: (keys) => setBaselines((old) => {
        const next = new Map(old);
        for (const key of keys) next.set(key, (old.get(key) ?? 0) + 1);
        return next;
      }),
      reload: () => reload((n) => n + 1),
    });
    watcher.current = current;
    return () => current.dispose();
  }, [id]);
  useEffect(() => {
    watcher.current?.syncLocal(pr);
  }, [id, pr, thread.status, thread.worktreePath]);
  // Only this computer's own connection says when it's back, so what couldn't be read is read again here.
  const wasOffline = useRef(offline);
  useEffect(() => {
    if (wasOffline.current && !offline) watcher.current?.refresh();
    wasOffline.current = offline;
  }, [offline]);
  useEffect(() => {
    setRemote(undefined);
    select([]);
  }, [source]);
  useEffect(() => {
    select([]);
  }, [remote?.revision]);
  useEffect(() => {
    let live = true;
    report("");
    if (source)
      window.nimis.reviewList(id, source).then(
        (r) => {
          if (live) setRemote({ ...r, source, retry });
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
    const listed = source.includes("#") ? thread.links.some((l) => l.kind === "github-pr" && l.ref === source)
      : turnOf(source) !== null ? !turns || !!turn
      : commits.some((c) => c.sha === source);
    if (source && !listed) {
      choose("");
      setRemote(undefined);
      select([]);
    }
  }, [source, thread.links, commits, turns, turn]);
  function jump(hunk: boolean, direction: number) {
    const root = list.current!;
    const targets = Array.from(root.querySelectorAll<HTMLElement>(hunk ? "[data-hunk]" : "article"));
    const top = root.getBoundingClientRect().top + (hunk ? 40 : 0);
    const next = (direction > 0 ? targets : targets.reverse()).find(
      (t) => t.getClientRects().length && (t.getBoundingClientRect().top - top) * direction > 3,
    );
    if (next) scrollToStart(root, next);
  }
  const sections = source
    ? remote
      ? [{ title: source.includes("#") ? "Pull request · " + remote.revision.slice(0, 7) : turn ? "Turn that ended " + turnTime(turn) : "Commit " + source.slice(0, 7), files: remote.files, source }]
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
            ? "Folder unavailable"
            : "Worktree unavailable"
        : filter || only
          ? "No matching files"
          : turn
            ? "No files changed in this turn"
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
            !e.currentTarget.contains(e.target as Node) ||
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
            value={picked}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">All changes</option>
            <TurnOptions turns={turns} picked={picked} />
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
          <PanelButton label="Refresh" onClick={() => watcher.current?.refresh()}>
            {(source ? remote?.retry !== retry && !problem : loading) ? <Loader2 className="animate-spin" /> : <RotateCw />}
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
          <PanelButton label="Expand all" onClick={() => toggleAll(true)}>
            <ChevronsUpDown />
          </PanelButton>
          <PanelButton label="Collapse all" onClick={() => toggleAll(false)}>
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
        {onQuote && <ReviewComments {...{ id, locked: locked || unsure, selection, select, edit, editor, onQuote }} source={turn ? `Changes in the turn that ended ${timeOnDay(turn.at)}` : source} />}
        <div
          ref={list}
          className="min-h-0 flex-1 overflow-y-auto pointer-coarse:overscroll-none"
          onScroll={({ currentTarget: root }) => {
            const content = root.firstElementChild as HTMLElement;
            if (content.style.minHeight && root.scrollTop + root.clientHeight < parseFloat(content.style.minHeight)) {
              content.style.minHeight = root.scrollTop + root.clientHeight + "px";
            }
          }}
        >
          <div>
            {(problem || (!source && error)) && <p className="break-all p-3 text-destructive">{problem || error}</p>}
            {remote?.warning && <p className="p-2 text-warning">{remote.warning}</p>}
            {turn && !turn.problem && <p className="px-3 pt-2 text-muted-foreground">{turnScope(turn, thread.workspace === "local")}</p>}
            {!source && changes && (
              <p className="px-3 pt-2 text-muted-foreground">
                {changeScope(changes.base, thread.workspace === "local")}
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
                          {...{ file, request, id, locked, ignore, since, only, display }}
                          select={onQuote && select}
                          comparison={comparison}
                          marked={viewed.has(key)}
                          version={fileVersion(section.source, changes, listing, remote?.retry ?? retry, baselines.get(key))}
                          open={overrides[key]?.open ?? all ?? !generated(file.path)}
                          toggle={(open, article) => {
                            restore.current = reviewAnchor(list.current!, article);
                            const next = { open };
                            override((prev) => ({ ...prev, [key]: next }));
                            // A later toggle or bulk action supersedes this save.
                            return () => override((prev) => prev[key] === next ? { ...prev, [key]: overrides[key] } : prev);
                          }}
                        />
                      );
                    })}
                  </section>
                ),
            )}
            {!source && !!changes?.untrackedOmitted && <p className="p-2">{changes.untrackedOmitted} more untracked files omitted.</p>}
          </div>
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
  locked,
  version,
  open,
  toggle,
  marked,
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
  locked: boolean;
  version: string;
  open: boolean;
  toggle: (v: boolean, article: HTMLElement) => () => void;
  marked: boolean;
  ignore: boolean;
  since: boolean;
  only: boolean;
  display: Display;
  select: ((q: DiffQuote[]) => void) | undefined;
}) {
  const { ref, near } = useNearby();
  const [data, set] = useState<Snapshot>();
  const [visited, visit] = useState(false);
  useEffect(() => {
    if (near) visit(true);
  }, [near]);
  const [error, fail] = useState("");
  const [pending, save] = useState<boolean>();
  const saving = pending !== undefined;
  const checked = pending ?? marked;
  const key = reviewKey(request);
  const effectiveSince = since && data?.viewed != null;
  const input = useMemo(() => data && { ...data, ignore, since: effectiveSince }, [data, ignore, effectiveSince]);
  const [lastVisible, remember] = useState(input);
  const imageArea = useRef<HTMLDivElement>(null);
  const imageHeight = useRef(0);
  useLayoutEffect(() => {
    // Drop both copies of a binary payload offscreen. Keep its measured
    // space while the row is away and until the next read completes.
    if (data?.binary && (data.before || data.after) && (!near || !open) && !marked) {
      if (imageArea.current) imageHeight.current = imageArea.current.offsetHeight;
      remember(undefined);
      set({ ...data, before: "", after: "" });
    } else if (near) remember(input);
  }, [near, open, marked, input, data]);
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
    let previous: Snapshot | undefined;
    async function load() {
      if (active) {
        again = true;
        return;
      }
      active = true;
      try {
        const result = await window.nimis.reviewFile(id, { ...request, knownBinary: previous?.binaryVersion });
        if (live) {
          fail("");
          const r = previous?.binaryVersion && previous.binaryVersion === result.binaryVersion
            ? { ...result, before: previous.before, after: previous.after }
            : result;
          previous = r.binaryVersion ? r : undefined;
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
      previous = undefined;
      refresh.current = null;
    };
  }, [enabled, id, key]);
  useEffect(() => {
    refresh.current?.();
  }, [version, enabled, key, marked]);
  const changed = data && data.viewed !== null && (data.binary || data.after !== data.viewed || data.mode !== data.viewedMode);
  const oldMode = since && !data?.binary && data?.viewedMode ? data.viewedMode : data?.oldMode;
  const same = !!data && data.viewed !== null && !error && !changed;
  useEffect(() => comparison(key, same), [key, same, comparison]);
  const status = STATUS[file.status];
  const slash = file.path.lastIndexOf("/");
  return (
    <article className="border-b" hidden={only && same}>
      <div ref={ref} className="sticky top-0 z-10 flex items-center gap-1.5 border-y bg-muted px-2 py-1.5">
        <button
          className="-my-1.5 flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left"
          aria-expanded={open}
          title={file.oldPath ? file.oldPath + " → " + file.path : file.path}
          onClick={() => toggle(!open, ref.current!.parentElement!)}
        >
          <ChevronRight className={cn("size-3.5 shrink-0", open && "rotate-90")} />
          <span aria-label={file.untracked ? "Untracked" : status.label} className={status.className}>
            {file.untracked ? "U" : status.letter}
          </span>
          <span className="flex min-w-0 flex-1 font-mono">
            {file.oldPath && (
              <>
                <span className="max-w-[40%] truncate text-muted-foreground">{file.oldPath}</span>
                <span className="mx-1">→</span>
              </>
            )}
            <span className="truncate text-muted-foreground">{file.path.slice(0, slash + 1)}</span>
            <span className="max-w-full truncate">{file.path.slice(slash + 1)}</span>
          </span>
          {file.added !== null && <ChangeCounts totals={{ added: file.added, removed: file.removed ?? 0 }} />}
        </button>
        {data?.binary && !open && <span>Binary</span>}
        {changed && !data.binary && (
          <button disabled={locked || saving || !!error} className="text-info" onClick={() => void update(true)}>
            Mark new viewed
          </button>
        )}
        <label>
          <input
            type="checkbox"
            disabled={locked || saving || (!marked && (!data || data.binary || !!error))}
            checked={checked}
            onChange={() => void update(!marked)}
          />{" "}
          Viewed
        </label>
      </div>
      {open && oldMode && data?.mode && oldMode !== data.mode && (!data.binary || (oldMode !== "000000" && data.mode !== "000000")) && (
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
        (!visible || (visible.binary && !visible.before && !visible.after) ? (
          <p data-hunk={data?.binary || undefined} className="scroll-mt-10 p-2" style={{ height: data?.binary ? imageHeight.current || undefined : undefined }}>Loading…</p>
        ) : visible.binary ? (
          <div ref={imageArea}>
            <ReviewImages before={visible.before} after={visible.after} path={file.path} oldPath={file.oldPath} />
          </div>
        ) : (
          <ReviewDiff input={visible} path={file.path} previousPath={file.oldPath} display={display} select={select} />
        ))
      )}
    </article>
  );
  async function update(value: boolean) {
    if (value && (!data || data.binary)) return;
    const viewed = value ? data!.after : null;
    save(value);
    const undo = toggle(!value, ref.current!.parentElement!);
    if (data) set({ ...data, viewed, viewedMode: value ? data.mode : undefined });
    try {
      // The ordered event stream owns membership. A late acknowledgement can
      // arrive after another device has already replaced this baseline.
      await window.nimis.setViewed(id, key, viewed, data?.mode);
    } catch (e) {
      set(data);
      undo();
      showError(e);
    } finally {
      save(undefined);
    }
  }
}

export function ReviewComments({
  id,
  locked,
  selection,
  select,
  source,
  edit,
  editor,
  onQuote,
}: {
  id: string;
  /** They can be written now, but not sent. */
  locked: boolean;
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
            disabled={locked || busy || pending.some((p) => !p.body.trim())}
            onClick={async () => {
              if (drafts.get(id)?.busy) return;
              updateBatch(id, pending, true);
              try {
                const { text, plainNames } = reviewComments(pending);
                await window.nimis.sendMessage(id, text, undefined, false, plainNames);
                save([]);
                editor(false);
              } catch (e) {
                updateBatch(id, pending, false, e instanceof AlreadyShown ? "" : errorText(e));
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
