import { desktopName } from "@shared/desktop";
import { prIdentity } from "@shared/workDecision";
import type { DesktopState } from "@shared/desktop";
import { linkedPrs } from "./LinkedPrs";
import { Coffee } from "lucide-react";
import { type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Project, Settings, TaskCounts, Thread } from "@shared/types";
import { count, isWorking, taskCount } from "../activity";
import type { CardItem } from "../cardAnswer";
import { cardActions, type SavedCards } from "../dashboardItems";
import { githubState } from "../linkView";
import { LoadFailure } from "../LoadFailure";
import { RoleReviewProviders } from "../Templates";
import { projectLabels } from "../threadTree";
import { useNow } from "../time";
import { keptScroll, SCROLLER } from "./keep";
import { dashboard, movedAnswer, type WaitingItem } from "./model";
import { ThingsToTry } from "./ThingsToTry";
import { splitOutcomes, suggestions } from "./notes";
import { isQuestion, notesByPr } from "@shared/dashboard";
import { Card } from "./parts";
import { Answered, answeredCards, DecidedForNow } from "./Questions";
import { Ready } from "./Ready";
import type { ReportContext } from "./Report";
import { Done, InProgress } from "./Rest";
import { Suggestions } from "./Suggestions";
import { useDashboardLive } from "./useDashboardLive";
import { submissions, subscribe } from "./submissions";
import { Waiting } from "./Waiting";

export interface DashboardProps {
  extra?: Pick<import("@shared/dashboardPage").DashboardLive,"open"|"merged">;
  questions?: ReturnType<typeof import("./LinkedQuestions").linkedQuestions>;
  /** In the sidebar's order, the assistants' homes and "no project" included. */
  projects: readonly Project[];
  threads: readonly Thread[];
  /** From needsYou. */
  waiting: readonly WaitingItem[];
  /** From useDashboardItems: what agents asked or decided without stopping. */
  saved: SavedCards;
  tasks: Readonly<Record<string, TaskCounts>>;
  settings: Settings | null;
  loadRemoteImages: boolean;
  /** Whether the lists above have loaded, so an empty page means there's nothing. */
  loaded: boolean;
  /** Shown while they haven't because they couldn't. */
  failure?: ReactNode;
  /** How much waits on linked computers, which this page doesn't list. Null without any. */
  linked: number | null;
  peers?: readonly DesktopState[];
  peerError?: boolean;
  onPeer?: (trust: string, id: string) => void;
  /** Set, to a new number each time, when the user came here: the page takes the focus. Not when Nimis opens on it. */
  visit?: number;
  onOpen: (threadId: string) => void;
}

/**
 * The page to come back to: what waits for the user, what's ready to look at and, folded, the rest.
 * Each part is its own component, and shows nothing while it's empty.
 */
export function DashboardPage({ extra, questions: linkedQuestions, projects, threads, waiting, saved, tasks, settings, loadRemoteImages, loaded, failure, linked, peers = [], peerError = false, onPeer, visit, onOpen }: DashboardProps) {
  const { live:here, failed, retry } = useDashboardLive(useMemo(() => liveKey(threads, tasks), [threads, tasks]), loaded);
  const live=useMemo(()=>here && extra ? {...here,open:{...here.open,...extra.open},merged:{...here.merged,...extra.merged}} : here,[here,extra]);
  const [reading, setReading] = useState<string | null>(null);
  const { cards, snapshot } = saved;
  const local = useSyncExternalStore(subscribe, submissions, submissions);
  const requests = snapshot?.actions;
  const { notes, shared, suggested, questions, itemTitles } = useMemo(() => {
    const items = snapshot?.items ?? [];
    const pending = new Set(requests?.map(a => a.item));
    const available = items.filter(i => !pending.has(i.id));
    const itemTitles = new Map([...items, ...snapshot?.closed ?? []].flatMap(i => "title" in i.body ? [[i.id, i.body.title] as const] : []));
    return { questions: items.filter(isQuestion), notes: snapshot && notesByPr(items), shared: splitOutcomes(available), suggested: suggestions(available), itemTitles };
  }, [snapshot, requests]);
  const starting = local.flatMap(a => {
    if (a.status !== "sending") return [];
    if ("card" in a) return [{ id: a.card.id, title: a.card.body.question, detail: a.detail }];
    if (!("start" in a)) return [];
    return suggested.filter(i => i.id === a.start).map(i => ({ id: i.id, title: i.body.title, detail: "Starting thread…" }));
  });
  const answers = useMemo(() => cards ? [...cards.withAgent, ...cards.closed, ...cards.waiting]
    .filter(card => movedAnswer(card, threads)) : [], [cards, threads]);
  // Keeps "2m ago" right in a window that's only looked at, in what the model words too.
  const now = useNow(true, 60_000);
  const { model, missing } = useMemo(() => {
    const { rows, missing, bases } = linkedPrs(peers, peerError);
    // Keep the report behind its question while the phone sends the answer.
    const asking = new Set(questions.flatMap(q => q.state === "open" && !q.body.decided && q.threadId ? [q.threadId] : []));
    const elsewhere = new Map<string, boolean>();
    for (const key of snapshot?.dismissed ?? []) if (!notes?.has(key)) elsewhere.set(key, false);
    for (const peer of peers) for (const ref of peer.readyElsewhere ?? []) elsewhere.set(ref, false);
    for (const ref of bases) elsewhere.set(ref, true);
    for (const { row } of rows) elsewhere.set(prIdentity(row.ref)!, true);
    const offlineBases = new Map(peers.flatMap(p => (p.missingStackBases ?? []).map(ref => [ref, desktopName(p)] as const)));
    return { missing, model: dashboard({ offlineBases, connected: !!extra, linked: rows, elsewhere, projects, threads, waiting, tasks, live, asking, notes, reading, actions: requests, edits: snapshot?.edits, stale: snapshot?.stale, answers, itemTitles }) };
  }, [extra, projects, threads, waiting, tasks, live, questions, notes, reading, requests, snapshot, peers, peerError, answers, itemTitles, now]);
  const moved = new Set(answers.map(card => card.id));
  const holding = useRef(new Set<string>());
  const asked = useMemo(() => holdingFirst(cards?.waiting ?? [], threads, tasks, holding.current), [cards, threads, tasks]).filter(c => !moved.has(c.id));
  const { nameOf, repoOf } = useMemo(() => {
    const labels = projectLabels(projects);
    const repos = new Map(projects.map((p) => [p.id, p.githubRepo]));
    return { nameOf: (id: string) => labels.get(id) ?? "Another project", repoOf: (id: string) => repos.get(id) ?? null };
  }, [projects]);
  const context = useMemo<ReportContext>(() => ({ jiraSite: settings?.jiraSite ?? "", loadRemoteImages, repoOf, onOpen }), [settings?.jiraSite, loadRemoteImages, repoOf, onOpen]);
  const page = useRef<HTMLDivElement>(null);
  const ready = loaded && (live !== null || failed !== null) && (cards !== null || saved.failed !== null);
  const actions = useMemo(() => cardActions(onOpen), [onOpen]);
  useScrollKept(page, ready);
  useFocusKept(page);
  useLayoutEffect(() => {
    if (visit) page.current?.querySelector("h1")?.focus({ preventScroll: true });
  }, [visit]);

  const counts = { waiting: model.waiting.length + asked.length + (linkedQuestions?.waiting ?? 0), decided: (cards?.decided.length ?? 0) + (linkedQuestions?.decided ?? 0), ready: model.reviews.length + model.ready.filter(i => i.kind === "report").length + shared.ready.length, trying: shared.trying.length, stuck: model.stuck.length, held: model.held.length };
  const clear = !counts.waiting && !counts.decided && !counts.ready && !counts.stuck && !counts.trying && !counts.held;
  const nothing = clear && !model.progress.some((p) => p.unread);
  const answered = cards ? answeredCards(cards, live?.since ?? null).filter(c => !moved.has(c.id)) : [];
  const unknown = linkedQuestions?.pending || failed !== null || saved.failed !== null || (linked === null && !!linkedQuestions?.unavailable);
  return (
    <div ref={page} {...{ [SCROLLER]: "" }} className="overflow-y-auto pointer-coarse:overscroll-none">
      <div className="mx-auto flex w-full max-w-190 flex-col gap-7 px-6 pt-13 pb-10 max-md:px-4 max-md:pt-4">
        <header>
          <h1 tabIndex={-1} className="text-xl font-semibold tracking-tight">Dashboard</h1>
          <p role="status" className="mt-1 text-muted-foreground">{!loaded && failure ? "" : !ready || (clear && linkedQuestions?.pending) ? "Loading…" : !(clear && (unknown || !nothing)) && summary(counts, linked)}</p>
          {linkedQuestions?.unavailable && <p role="status" className="mt-1 text-sm text-muted-foreground wrap-anywhere">
            Can’t check questions on {linkedQuestions.unavailable}. Check the dashboard there for earlier questions. New work may ask in chat.
          </p>}
          {(missing.length > 0 || peerError) && <p role="status" className="mt-1 text-sm text-muted-foreground wrap-anywhere">
            Can’t check ready PRs on {missing.join(", ") || "linked computers — couldn’t refresh"}.
          </p>}
        </header>
        {!loaded && failure}
        {ready && (
          <>
            {failed && <LoadFailure text={`Couldn't check for finished work. Threads that just finished are in In progress. ${failed}`} retry={retry} />}
            {saved.failed && <LoadFailure text={`Couldn't load agents' latest questions, notes, results and suggestions.${snapshot ? "" : " Pull requests marked ready are in In progress or Not ready yet."} ${saved.failed}`} retry={saved.retry} />}
            {nothing && !unknown && !shared.later.length && <Nothing working={new Set(model.progress.filter(p => p.working).map(p => p.thread.id)).size} linked={linked} />}
            <RoleReviewProviders.Provider value={settings?.providers}>
              <Waiting items={model.waiting} tasks={tasks} asked={asked} actions={actions} nameOf={nameOf} onOpen={onOpen} />
            </RoleReviewProviders.Provider>
            {linkedQuestions?.cards}
            {cards && <DecidedForNow items={cards.decided} actions={actions} />}
            <Ready actions={actions} questions={questions} reviews={model.reviews} paired={peers.length > 0 || !!Object.keys(extra?.open??{}).length} onPeer={onPeer} items={model.ready} held={model.held} stuck={model.stuck} outcomes={shared.ready} threads={threads} nameOf={nameOf} reading={reading} setReading={setReading} context={context} />
            <ThingsToTry items={shared.trying} later={shared.later} threads={threads} nameOf={nameOf} reading={reading} setReading={setReading} context={context} />
            <Suggestions items={suggested.filter(i => !local.some(a => "start" in a && a.start === i.id))} threads={threads} nameOf={nameOf} onOpen={onOpen} />
            {(starting.length > 0 || model.progress.length > 0 || model.done.length > 0 || answered.length > 0) && (
              <Card>
                <InProgress starting={starting} actions={actions} items={model.progress} nameOf={nameOf} tasks={tasks} reading={reading} setReading={setReading} context={context} />
                {live && <Done items={model.done} since={live.since} nameOf={nameOf} context={context} />}
                <Answered items={answered} actions={actions} />
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Questions that hold up a whole thread first. `known` collects those: an answer sets their thread to work,
 * and the card would then move just as the next one opens in its place.
 */
export function holdingFirst(cards: readonly CardItem[], threads: readonly Thread[], tasks: Readonly<Record<string, TaskCounts>>, known: Set<string>): CardItem[] {
  const stopped = new Set(threads.filter((t) => t.status === "idle" && !isWorking(t, tasks[t.id])).map((t) => t.id));
  for (const c of cards) if (c.state.is === "open" && c.threadId !== null && stopped.has(c.threadId)) known.add(c.id);
  return [...cards].sort((a, b) => Number(known.has(b.id)) - Number(known.has(a.id)));
}

/** Refresh who handles watch reports even when one turn immediately follows another. */
export function liveKey(threads: readonly Thread[], tasks: DashboardProps["tasks"] = {}): string {
  return threads.flatMap(t => {
    const active = taskCount(tasks[t.id]);
    const turn = t.status === "idle" && !active ? t.id : [t.id, t.status, t.activityAt, active].join(":");
    return [...(t.settledAt === null ? [turn] : []), ...t.links.filter(l => l.kind === "github-pr" && githubState(l) === "merged").map(l => l.ref)];
  }).join();
}

/** The line under the title, with what needs the user: "4 waiting for you · 2 decided for now · 5 ready to look at · 1 stuck". */
export function summary({ waiting, decided, ready, held, stuck, trying }: { waiting: number; decided: number; ready: number; held?: number; stuck: number; trying?: number }, linked: number | null): string {
  const parts = [waiting ? `${waiting} waiting for you` : "", decided ? `${decided} decided for now` : "", ready ? `${ready} ready to look at` : "", stuck ? `${stuck} stuck` : "", held ? `${held} not ready yet` : "", trying ? `${trying} to try` : ""];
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
      // A card that moves in its list loses the focus and gets it back.
      if (focused.current?.on === left && left.isConnected && document.activeElement !== left && !left.matches(":disabled") && document.hasFocus()) focused.current = null;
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
