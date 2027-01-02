import { combined } from "./dashboard/combined";
import { pairedRef } from "./pairedId";
import type { TaskCounts, Thread } from "@shared/types";
import { prIdentity } from "@shared/workDecision";
import { nanoid } from "nanoid";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { type DashboardItem, type DashboardResult, type DashboardSnapshot, isQuestion, type QuestionItem } from "@shared/dashboard";
import { answerTitle, beingChanged, type CardItem, currentCard, closedUnanswered, dropSent, isBeingChanged, type Started, startedBefore, toCard, type Viewer } from "./cardAnswer";
import { submissionOwner, isReply, sendAnswer, startItem, submissions, reconciled, subscribe as onSubmission } from "./dashboard/submissions";
import { outcomes, suggestions } from "./dashboard/notes";
import { drafts, itemDraftKey } from "./drafts";
import { errorText, showError } from "./errors";
import { viaHttp } from "./httpBridge";
import type { CardActions } from "./QuestionCard";

const CLIENT_KEY = "nimis.client";
let client: string | undefined;

/** This page's own id, so an answer given here can be told from one given elsewhere. */
function viewer(): Viewer {
  if (!client) {
    try {
      client = localStorage.getItem(CLIENT_KEY) ?? undefined;
      if (!client) localStorage.setItem(CLIENT_KEY, (client = nanoid()));
    } catch {
      client ??= nanoid();
    }
  }
  return { client, paired: viaHttp() };
}

interface State {
  /** Null until it's loaded. */
  snapshot: DashboardSnapshot | null;
  /** Why the last read failed. What was read before stays. */
  failed: string | null;
  /** Whether the user asked for another read, which hasn't ended. */
  retrying: boolean;
}

/**
 * What agents recorded on this computer's dashboard, read once for every part of the window that shows
 * some of it, and again when the backend says it changed.
 */
export class DashboardItems {
  private state: State = { snapshot: null, failed: null, retrying: false };
  private readonly listeners = new Set<() => void>();
  private request = 0;
  /** The last request that ended. */
  private ended = 0;
  private changedWhileReading = false;
  private stop: (() => void) | undefined;

  constructor(private readonly api: () => Pick<Window["nimis"], "getDashboard" | "onEvent">, private readonly loaded: (snapshot: DashboardSnapshot) => void = () => {}) {}

  readonly get = () => this.state;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.stop) {
      const unsubscribe = onSubmission(() => {
        if (submissions().some(a => a.status !== "sending")) void this.load();
      });
      const stop = this.api().onEvent((e) => {
        // Whether an answer waits in a queue or for the user to resume it changes with the queue.
        const active = this.state.snapshot?.actions;
        // A turn can finish before the first snapshot containing its action arrives.
        const reading = this.ended !== this.request;
        const id = e.type === "thread-updated" ? e.thread.id : e.type === "tasks-changed" ? e.threadId : undefined;
        const related = e.type === "thread-updated" && e.thread.links.some(link => {
          const ref = prIdentity(link.ref);
          return ref && (this.state.snapshot?.edits?.[ref] || active?.some(a => a.reviews.some(pr => pr.ref === ref)));
        });
        if (related || e.type === "dashboard-changed" || e.type === "resync" || (e.type === "queue-updated" && (reading || active?.length || this.queued()))
          || (id && active?.some(a => a.threadId === id))) void this.load();
        else if (reading && id) this.changedWhileReading = true;
      });
      this.stop = () => { stop(); unsubscribe(); };
      void this.load();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      this.stop?.();
      this.stop = undefined;
    };
  };

  readonly load = async () => {
    const id = ++this.request;
    this.changedWhileReading = false;
    const before = submissions();
    try {
      const snapshot = await this.api().getDashboard();
      // A later read is on its way, and knows more.
      if (id !== this.request) return;
      const previous = this.state.snapshot;
      const checkNew = this.changedWhileReading && (snapshot.actions?.some(a =>
        !previous?.actions?.some(old => old.threadId === a.threadId))
        || Object.keys(snapshot.edits ?? {}).some(ref => !previous?.edits?.[ref]));
      this.ended = id;
      if (!this.state.snapshot) this.loaded(snapshot);
      this.set({ snapshot, failed: null, retrying: false });
      reconciled(before.filter(a => !submissionOwner(a)));
      if (checkNew && this.request === id) void this.load();
    } catch (error) {
      if (id !== this.request) return;
      this.ended = id;
      this.set({ ...this.state, failed: errorText(error), retrying: false });
    }
  };

  readonly retry = () => {
    this.set({ ...this.state, retrying: true });
    void this.load();
  };

  /** A phone can receive the updated queue or a finished turn before the
   * answer call returns. Don't replace that snapshot with the older response. */
  async applyResponse<T extends DashboardResult | DashboardItem>(response: Promise<T>) {
    const before = this.state.snapshot;
    const result = await response;
    if (pairedRef(("item" in result ? result.item : result as DashboardItem).id)) return result;
    if (before !== this.state.snapshot) await this.load();
    else this.apply("item" in result ? result.item : result);
    return result;
  }

  /** Shows items as a call just returned them, without waiting to read everything again. */
  apply(...changed: DashboardItem[]): void {
    if (!this.state.snapshot) return;
    // A read that started before the call may not have them yet.
    if (this.ended !== this.request) void this.load();
    let { items, closed } = this.state.snapshot;
    for (const item of changed) {
      const without = (list: DashboardItem[]) => list.filter((i) => i.id !== item.id);
      if (item.state === "closed") [items, closed] = [without(items), [item, ...without(closed)]];
      else [items, closed] = [items.some((i) => i.id === item.id) ? items.map((i) => (i.id === item.id ? item : i)) : [...items, item], without(closed)];
    }
    this.set({ ...this.state, snapshot: { ...this.state.snapshot, items, closed } });
  }

  private queued(): boolean {
    const { snapshot } = this.state;
    return !!snapshot && [...snapshot.items, ...snapshot.closed].some(({ answer }) => answer?.delivery === "queued" || answer?.delivery === "saved");
  }

  private set(state: State) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

/** Drafts of items that are gone are dropped as the window opens, once it's known which those are. */
export const dashboardItems = new DashboardItems(() => window.nimis, ({ items, closed }) => drafts.pruneItems([...items, ...closed].map((i) => i.id)));

/** Saved questions and choices by the dashboard's part they go in. Oldest first unless it says otherwise. */
export interface DashboardCards {
  /** On the user: questions, and answers or changes that didn't get through. */
  waiting: CardItem[];
  /** Choices agents made for now: about to get harder to change, then already harder, then the newest. */
  decided: CardItem[];
  /** Asked back, being changed or not sent yet, with nothing for the user to do. */
  withAgent: CardItem[];
  /** Newest first. */
  closed: CardItem[];
}

const STAGES = ["soon", "hard", "cheap"];

/**
 * Whether the user had started something here that was overtaken: an answer was given somewhere else, or
 * the question closed without one. Its card stays in sight to say so.
 */
const overtaken = (item: Started, me: Viewer, started: (item: Started) => boolean) =>
  (closedUnanswered(item) || (!!item.answer && item.answer.client !== me.client)) && started(item);

export function dashboardCards({ items, closed }: Pick<DashboardSnapshot, "items" | "closed">, me: Viewer, started: (item: Started) => boolean): DashboardCards {
  /** Whether an answered item stays among the questions: the thread hasn't got the answer yet, or it was overtaken. */
  const stillListed = (item: QuestionItem) => {
    const { reason } = item.closed!;
    // One closed from another thread's chat can still be on its way to this one.
    if (item.answer && ["answered", "kept", "chat"].includes(reason) && (item.answer.delivery === "unsent" || item.answer.delivery === "saved")) return true;
    return (closedUnanswered(item) || ["answered", "kept", "changed"].includes(reason)) && overtaken(item, me, started);
  };
  const asked = items.filter(isQuestion);
  const answered = closed.filter(isQuestion);
  const cards = (some: QuestionItem[]) => some.map((item) => toCard(item, me));
  const listed = cards([...asked, ...answered.filter(stillListed)].sort((a, b) => a.createdAt - b.createdAt));
  const withAgent = (card: CardItem) => {
    const { state } = card;
    return "answer" in state && state.answer.delivery !== "unsent" && !overtaken(card, me, started)
      && (state.is === "asked-back" || (state.is === "changing" && !state.unconfirmed) || state.answer.delivery === "saved");
  };
  const decided = ({ state, body }: CardItem) => state.is === "open" && !!body.decided;
  return {
    waiting: listed.filter((c) => !withAgent(c) && !decided(c)),
    decided: listed.filter(decided).sort((a, b) => STAGES.indexOf(a.stage ?? "cheap") - STAGES.indexOf(b.stage ?? "cheap") || b.createdAt - a.createdAt),
    withAgent: listed.filter(withAgent),
    closed: cards(answered.filter((i) => !stillListed(i))),
  };
}

/**
 * Leaves a card where it was in `before` while `stays` says so, whatever became of its item, so a form
 * isn't taken from under the user.
 */
export function leftInPlace(cards: DashboardCards, before: DashboardCards | null, stays: (card: CardItem, part: keyof DashboardCards) => boolean): DashboardCards {
  if (!before) return cards;
  const parts = Object.keys(cards) as (keyof DashboardCards)[];
  const now = new Map(parts.flatMap((part) => cards[part].map((card) => [card.id, card])));
  const moved = parts.flatMap((part) => before[part].flatMap(({ id }, at) => {
    const card = now.get(id);
    return card && !cards[part].includes(card) && stays(card, part) ? [{ part, at, card }] : [];
  }));
  if (!moved.length) return cards;
  return Object.fromEntries(parts.map((part) => {
    const list = cards[part].filter((card) => !moved.some((m) => m.card === card));
    for (const { at, card } of moved.filter((m) => m.part === part)) list.splice(at, 0, card);
    return [part, list];
  })) as unknown as DashboardCards;
}

/** Whether nothing saved is still open and listed on the page without a thread. Not before that's known. */
export const nothingOpen = ({ cards, snapshot }: Pick<SavedCards, "cards" | "snapshot">): boolean =>
  !!cards && !!snapshot && ![cards.waiting, cards.decided, cards.withAgent, outcomes(snapshot.items), suggestions(snapshot.items)].some((part) => part.length);

/** How many of these need the user, for the count on the dashboard's button. */
export const cardsNeeded = ({ waiting, decided }: Pick<DashboardCards, "waiting" | "decided">) => waiting.length + decided.filter((c) => c.stage === "soon").length;

/** The dashboard's saved items, with the questions among them as cards. `cards` is null until they've loaded. */
export type SavedCards = Omit<State, "retrying"> & { cards: DashboardCards | null; retry?: () => void };

export function useDashboardItems(peers: readonly import("@shared/desktop").DesktopState[] = []): SavedCards & { board: ReturnType<typeof combined> } {
  const state = useSyncExternalStore(dashboardItems.subscribe, dashboardItems.get, dashboardItems.get);
  const { failed, retrying } = state;
  const board = useMemo(() => combined(peers, state.snapshot), [peers, state.snapshot]);
  const { snapshot } = board;
  const local = useSyncExternalStore(onSubmission, submissions, submissions);
  const shown = useMemo(() => {
    if (!snapshot || !local.length) return snapshot;
    const pending = new Set(local.flatMap(a => "card" in a ? [a.card.id] : []));
    return { items: snapshot.items.filter(i => !pending.has(i.id)), closed: snapshot.closed.filter(i => !pending.has(i.id)),
      actions: [...snapshot.actions ?? [], ...local.filter(isReply)] };
  }, [snapshot, local]);
  const all = snapshot ? [...snapshot.items, ...snapshot.closed].map((i) => i.id) : [];
  const drafted = useDraftsOf(all.map(itemDraftKey));
  const changing = useDraftsOf(all, beingChanged);
  const last = useRef<DashboardCards | null>(null);
  const cards = useMemo(() => {
    if (!shown) return null;
    const me = viewer();
    const next = dashboardCards(shown, me, startedBefore);
    return (last.current = leftInPlace(next, last.current, (card, part) => isBeingChanged(card)
      // A choice goes to Waiting once it isn't open, unless the user was busy with it.
      || (part === "decided" && overtaken(card, me, startedBefore))));
  }, [shown, drafted, changing]);
  useLayoutEffect(() => {
    if (snapshot) for (const p of peers) {
      if (p.online && p.trustId && p.directory?.control && p.directory.dashboard)
        drafts.pruneItems([...snapshot.items,...snapshot.closed].map(i=>i.id),p.trustId);
    }
    if (snapshot) dropSent([...snapshot.items, ...snapshot.closed].filter(isQuestion));
  }, [snapshot,peers]);
  // The original open questions still block Ship until the answer is confirmed.
  const current = useMemo(() => snapshot && shown !== snapshot ? { ...snapshot, actions: shown?.actions } : snapshot, [snapshot, shown]);
  return { board, snapshot: current, failed, cards, retry: retrying ? undefined : dashboardItems.retry };
}

/** Says once why saved items never loaded, unless the dashboard is there to say it. */
export function useSavedFailure({ snapshot, failed }: Pick<State, "snapshot" | "failed">, onDashboard: boolean): void {
  useEffect(() => {
    if (failed && !snapshot && !onDashboard) showError(failed);
    // Going to or from the dashboard doesn't repeat it.
  }, [failed]);
}

/** Changes when one of these drafts is started or dropped. */
export function useDraftsOf(keys: readonly string[], store = drafts): string {
  const joined = keys.join("\n");
  const subscribe = useCallback((listener: () => void) => {
    const stops = joined.split("\n").map((key) => store.subscribe(key, listener));
    return () => stops.forEach((stop) => stop());
  }, [joined, store]);
  const started = () => joined.split("\n").filter((key) => store.get(key)).join("\n");
  return useSyncExternalStore(subscribe, started, started);
}

/** Shows what an answer came to, and says when something else happened first. Returns whether it was sent. */
function settled({ status, item }: DashboardResult): boolean {
  if (status === "done") return true;
  // The open card shows the new wording itself.
  if (status === "reworded") return false;
  const card = isQuestion(item) ? toCard(item, viewer()) : null;
  const answer = card && "answer" in card.state ? card.state.answer : null;
  toast.info(status === "answered" && answer ? `Already answered${answer.elsewhere ? ` on ${answer.elsewhere}` : ""}: ${answerTitle(answer)}`
    : card?.state.is === "in-chat" ? "You already answered this in the chat."
      : "The agent no longer needs an answer to this.");
  return false;
}

/** The controls of every card, wherever it's shown. `openThread` is left out in the thread itself. */
export function cardActions(openThread?: (threadId: string) => void): CardActions {
  const { client } = viewer();
  return {
    answer: (item, answer, replaces) => sendAnswer(item, async () =>
      settled(await dashboardItems.applyResponse(window.nimis.answerDashboardItem({ id: item.id, revision: item.revision, ...answer, ...(replaces && { replaces }), client })))),
    resend: item => sendAnswer(item, async () => {
      if ("answer" in item.state) await dashboardItems.applyResponse(window.nimis.resendDashboardAnswer(item.state.answer.id));
      return true;
    }),
    start: async item => {
      const thread = await startItem(item);
      if (!thread) return false;
      // Its title is the question, which doesn't read well in a sentence. The question goes with it, so its card leaves the chat it was in.
      if (openThread) openThread(thread.id);
      else toast.success("Started a new thread with your answer.");
      return true;
    },
    dismiss: ({ id }) => window.nimis.dismissDashboardItem(id),
    reopen: async ({ id }) => { await dashboardItems.applyResponse(window.nimis.reopenDashboardItem(id)); },
    ...(openThread && { openThread }),
  };
}

/** What a thread recorded for the user, and what its cards' controls do. */
export interface Asked {
  items: CardItem[];
  actions: CardActions;
}

export const askedIn = (threadId: string, { items, closed }: DashboardSnapshot, me: Viewer): CardItem[] =>
  [...items, ...closed].filter(isQuestion).filter((i) => i.threadId === threadId).sort((a, b) => a.createdAt - b.createdAt).map((i) => toCard(i, me));

/** A thread's questions, for showing each in its chat in the order they were asked. Undefined while there are none. */
export function useAsked(thread: Thread, tasks?: TaskCounts): Asked | undefined {
  const { snapshot } = useSyncExternalStore(dashboardItems.subscribe, dashboardItems.get, dashboardItems.get);
  return useMemo(() => {
    const items = snapshot ? askedIn(thread.id, snapshot, viewer()).map(card => currentCard(card, thread, tasks)) : [];
    return items.length ? { items, actions: cardActions() } : undefined;
  }, [snapshot, thread, tasks]);
}
