import { sameTotals, type ChangeTotals, type NimisApi, type ThreadChanges } from "@shared/types";
import { errorText, showError } from "./errors";

type Api = Pick<NimisApi, "onEvent" | "getChanges" | "reviewCommits" | "viewedPaths">;

export function rangeOf(changes: ThreadChanges | null) {
  return changes?.base ? JSON.stringify([changes.base.ref, changes.base.commit, changes.head]) : "";
}

// Working files can change without changing their line counts. Committed
// files are immutable within a range, as are files in a selected revision.
export function fileVersion(source: string, changes: ThreadChanges | null, listing: number, retry: number, viewed = 0) {
  const content = source === "uncommitted" ? listing : source === "committed" ? rangeOf(changes) : "";
  return JSON.stringify([content, source === "uncommitted" ? 0 : retry, viewed]);
}

// One subscription per open panel. The thread is fixed for its lifetime.
export function watchChanges(api: Api, id: string, show: {
  changes: (changes: ThreadChanges | null) => void;
  error: (error: string) => void;
  loading: (loading: boolean) => void;
  history: (commits: Awaited<ReturnType<Api["reviewCommits"]>>) => void;
  viewed: (paths: string[]) => void;
  invalidate: (keys: string[]) => void;
  reload: () => void;
}) {
  // Events can overtake a snapshot. Replay only writes received since it began.
  let pending: Map<string, boolean> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const paths = new Set<string>();
  function apply(key: string, marked: boolean) {
    if (marked) paths.add(key);
    else paths.delete(key);
  }
  function viewed(initialConnection = false, delay = 1000) {
    clearTimeout(retry);
    const writes = new Map<string, boolean>();
    pending = writes;
    api.viewedPaths(id).then(
      snapshot => {
        if (pending !== writes) return;
        pending = undefined;
        // A replacement before the first stream opened can leave membership
        // unchanged. A reconnect already refreshes the entire active source.
        if (initialConnection) {
          show.invalidate(snapshot.filter(key => !writes.has(key)));
        }
        paths.clear();
        for (const key of snapshot) paths.add(key);
        for (const [key, marked] of writes) apply(key, marked);
        show.viewed([...paths]);
      },
      e => {
        if (pending !== writes) return;
        pending = undefined;
        if (delay === 1000) showError(e);
        retry = setTimeout(() => viewed(initialConnection, Math.min(delay * 2, 30000)), delay);
      },
    );
  }

  let historyRead = 0;
  let range: string | undefined;
  function history(changes: ThreadChanges | null) {
    const next = rangeOf(changes);
    if (range === next) return;
    range = next;
    const mine = ++historyRead;
    if (!next) return show.history([]);
    api.reviewCommits(id).then(
      commits => { if (mine === historyRead) show.history(commits); },
      e => {
        if (mine !== historyRead) return;
        range = undefined; // retry on the next successful listing
        showError(e);
      },
    );
  }

  let generation = 0;
  let active = false;
  let again = false;
  let totals: ChangeTotals | null = null;
  let held: ChangeTotals | null | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;

  async function local() {
    if (!poll) return;
    if (active) {
      again = true;
      return;
    }
    active = true;
    const mine = generation;
    try {
      const changes = await api.getChanges(id);
      if (mine !== generation) return;
      totals = changes?.totals ?? null;
      show.changes(changes);
      history(changes);
    } catch (e) {
      if (mine === generation) show.error(errorText(e));
    } finally {
      if (mine === generation) {
        // A listing can emit its own totals before the response arrives.
        const repeat = again || (held !== undefined && !sameTotals(held, totals));
        active = again = false;
        held = undefined;
        if (repeat) void local();
        else show.loading(false);
      }
    }
  }

  function suspend() {
    clearInterval(poll);
    poll = undefined;
    generation++;
    historyRead++;
    range = held = undefined;
    active = again = false;
  }

  function refresh() {
    viewed();
    show.reload();
    if (poll) {
      range = undefined;
      show.loading(true);
      void local();
    }
  }

  const off = api.onEvent(e => {
    if (e.type === "resync") refresh();
    if (e.type === "events-connected") viewed(true);
    if (e.type === "viewed-changed" && e.threadId === id) {
      pending?.set(e.key, e.marked);
      apply(e.key, e.marked);
      show.viewed([...paths]);
      show.invalidate([e.key]);
    }
    if (poll && e.type === "changes-updated" && e.threadId === id) {
      if (active) held = e.totals;
      else if (!sameTotals(e.totals, totals)) void local();
    }
  });
  viewed();
  return {
    refresh,
    // Commit review still needs to detect commits disappearing from history.
    syncLocal(pr: boolean) {
      if (pr) return suspend();
      poll ??= setInterval(() => {
        if (document.visibilityState === "visible") void local();
      }, 5000);
      void local();
    },
    dispose() {
      off();
      pending = undefined;
      clearTimeout(retry);
      suspend();
    },
  };
}

export function changeScope(base: ThreadChanges["base"], local: boolean) {
  if (base) return "Since " + base.ref + " · " + base.commit.slice(0, 7);
  return local ? "Project folder · includes everyone’s changes" : "Uncommitted changes only";
}
