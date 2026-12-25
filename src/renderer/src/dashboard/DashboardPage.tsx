import { Coffee } from "lucide-react";
import { type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Project, Settings, TaskCounts, Thread } from "@shared/types";
import { count } from "../activity";
import { githubState } from "../linkView";
import { LoadFailure } from "../LoadFailure";
import { useDashboard } from "../state";
import { projectLabels } from "../threadTree";
import { useNow } from "../time";
import { keptScroll, SCROLLER } from "./keep";
import { dashboard, type WaitingItem } from "./model";
import { notesByPr, outcomes, suggestions } from "./notes";
import { Card } from "./parts";
import { Ready } from "./Ready";
import type { ReportContext } from "./Report";
import { Done, InProgress } from "./Rest";
import { Suggestions } from "./Suggestions";
import { useDashboardLive } from "./useDashboardLive";
import { Waiting } from "./Waiting";

export interface DashboardProps {
  /** In the sidebar's order, the assistants' homes and "no project" included. */
  projects: readonly Project[];
  threads: readonly Thread[];
  /** From needsYou. */
  waiting: readonly WaitingItem[];
  tasks: Readonly<Record<string, TaskCounts>>;
  settings: Settings | null;
  loadRemoteImages: boolean;
  /** Whether the lists above have loaded, so an empty page means there's nothing. */
  loaded: boolean;
  /** Shown while they haven't because they couldn't. */
  failure?: ReactNode;
  /** How much waits on linked computers, which this page doesn't list. Null without any. */
  linked: number | null;
  /** Set, to a new number each time, when the user came here: the page takes the focus. Not when Nimis opens on it. */
  visit?: number;
  onOpen: (threadId: string) => void;
}

/**
 * The page to come back to: what waits for the user, what's ready to look at and, folded, the rest.
 * Each part is its own component, and shows nothing while it's empty.
 */
export function DashboardPage({ projects, threads, waiting, tasks, settings, loadRemoteImages, loaded, failure, linked, visit, onOpen }: DashboardProps) {
  const { live, failed, retry } = useDashboardLive(useMemo(() => liveKey(threads), [threads]), loaded);
  const [reading, setReading] = useState<string | null>(null);
  const written = useDashboard();
  const saved = written.dashboard;
  const { notes, shared, suggested } = useMemo(() => {
    const items = saved?.items ?? [];
    return { notes: notesByPr(items), shared: outcomes(items), suggested: suggestions(items) };
  }, [saved]);
  const model = useMemo(
    () => dashboard({ projects, threads, waiting, tasks, live, notes, reading }),
    [projects, threads, waiting, tasks, live, notes, reading],
  );
  const { nameOf, repoOf } = useMemo(() => {
    const labels = projectLabels(projects);
    const repos = new Map(projects.map((p) => [p.id, p.githubRepo]));
    return { nameOf: (id: string) => labels.get(id) ?? "Another project", repoOf: (id: string) => repos.get(id) ?? null };
  }, [projects]);
  const context = useMemo<ReportContext>(() => ({ jiraSite: settings?.jiraSite ?? "", loadRemoteImages, repoOf, onOpen }), [settings?.jiraSite, loadRemoteImages, repoOf, onOpen]);
  const page = useRef<HTMLDivElement>(null);
  const ready = loaded && (live !== null || failed !== null) && (saved !== null || written.failed !== null);
  const missing = failed !== null || written.failed !== null;
  useScrollKept(page, ready);
  useFocusKept(page);
  // Keeps "2m ago" right in a window that's only looked at.
  useNow(true, 60_000);
  useLayoutEffect(() => {
    if (visit) page.current?.querySelector("h1")?.focus({ preventScroll: true });
  }, [visit]);

  const readyCount = model.ready.length + shared.length;
  const nothing = !model.waiting.length && !readyCount;
  return (
    <div ref={page} {...{ [SCROLLER]: "" }} className="overflow-y-auto pointer-coarse:overscroll-none">
      <div className="mx-auto flex w-full max-w-190 flex-col gap-7 px-6 pt-13 pb-10 max-md:px-4 max-md:pt-4">
        <header>
          <h1 tabIndex={-1} className="text-xl font-semibold tracking-tight">Dashboard</h1>
          <p role="status" className="mt-1 text-muted-foreground">{!loaded && failure ? "" : !ready ? "Loading…" : !(missing && nothing) && summary(model.waiting.length, readyCount, linked)}</p>
        </header>
        {!loaded && failure}
        {ready && (
          <>
            {failed && <LoadFailure text={`Couldn't check for finished work. Threads that just finished are in In progress. ${failed}`} retry={retry} />}
            {written.failed && <LoadFailure text={`Couldn't load agents' latest notes, results and suggestions. ${written.failed}`} retry={written.retry} />}
            {nothing && !missing && <Nothing working={model.progress.filter((p) => p.working).length} linked={linked} />}
            <Waiting items={model.waiting} nameOf={nameOf} onOpen={onOpen} />
            {/* "Decided for now" goes here. */}
            <Ready items={model.ready} outcomes={shared} threads={threads} nameOf={nameOf} reading={reading} setReading={setReading} context={context} />
            <Suggestions items={suggested} nameOf={nameOf} onOpen={onOpen} />
            {(model.progress.length > 0 || model.done.length > 0) && (
              <Card>
                <InProgress items={model.progress} nameOf={nameOf} tasks={tasks} reading={reading} setReading={setReading} context={context} />
                {live && <Done items={model.done} since={live.since} nameOf={nameOf} context={context} />}
                {/* "On hold" goes here. */}
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Changes when a thread stops or a PR merges: how it ended, who reports for it and when it merged are then read again. */
export function liveKey(threads: readonly Thread[]): string {
  return threads.flatMap((t) => [...(t.status === "idle" && t.settledAt === null ? [t.id] : []), ...t.links.filter((l) => l.kind === "github-pr" && githubState(l) === "merged").map((l) => l.ref)]).join();
}

/** The line under the title: "4 waiting for you · 5 ready to look at". */
export function summary(waiting: number, ready: number, linked: number | null): string {
  const parts = [waiting ? `${waiting} waiting for you` : "", ready ? `${ready} ready to look at` : ""];
  if (linked) parts.push(`${linked} on linked computers, in the sidebar`);
  return parts.filter(Boolean).join(" · ") || (linked === null ? "All caught up." : "All caught up on this computer.");
}

function Nothing({ working, linked }: { working: number; linked: number | null }) {
  return (
    <div className="flex flex-col items-center gap-1.5 py-8 text-center">
      <Coffee aria-hidden className="mb-1.5 size-7 text-muted-foreground" />
      {/* The page doesn't speak for the linked computers. */}
      <h2 className="font-semibold">Nothing needs you{linked === null ? "" : " on this computer"}</h2>
      <p className="max-w-85 text-sm text-muted-foreground">
        {working ? `${count(working, "thread")} ${working === 1 ? "is" : "are"} working. ` : ""}Questions and finished work will show up here.
      </p>
    </div>
  );
}

/** Puts the page back where it was scrolled to when the user comes back to it. */
function useScrollKept(page: RefObject<HTMLElement | null>, ready: boolean) {
  useLayoutEffect(() => {
    const el = page.current;
    if (!el || !ready) return;
    el.scrollTop = keptScroll.top;
    const onScroll = () => (keptScroll.top = el.scrollTop);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [page, ready]);
}

/**
 * Moves the focus to the heading of its part (or the page's, once the part is gone) when what had it
 * leaves the page, as an answered question does, so a keyboard or screen reader keeps its place.
 */
function useFocusKept(page: RefObject<HTMLElement | null>) {
  const focused = useRef<{ on: Element; part: Element | null } | null>(null);
  useLayoutEffect(() => {
    const el = page.current;
    if (!el) return;
    const onFocus = (e: FocusEvent) => (focused.current = { on: e.target as Element, part: (e.target as Element).closest("section") });
    // Leaving by clicking or tabbing elsewhere, rather than by being removed, or disabled as an answer is sent.
    // What's being removed is still connected during its own blur, so look once that's done.
    const onBlur = (e: FocusEvent) => queueMicrotask(() => {
      const left = e.target as Element;
      if (focused.current?.on === left && left.isConnected && !left.matches(":disabled") && document.hasFocus()) focused.current = null;
    });
    el.addEventListener("focusin", onFocus);
    el.addEventListener("focusout", onBlur);
    return () => {
      el.removeEventListener("focusin", onFocus);
      el.removeEventListener("focusout", onBlur);
    };
  }, [page]);
  useLayoutEffect(() => {
    const last = focused.current;
    if (!last || last.on.isConnected || document.activeElement !== document.body) return;
    focused.current = null;
    const heading = (last.part?.isConnected ? last.part : page.current)?.querySelector<HTMLElement>("h1, h2");
    heading?.focus({ preventScroll: true });
  });
}
