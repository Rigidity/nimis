import type { DashboardAnswer, DashboardBody, DashboardItem, DashboardSnapshot, QuestionItem } from "@shared/dashboard";
import type { BackendEvent, Thread } from "@shared/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askedIn, cardActions, cardsNeeded, dashboardCards, DashboardItems, dashboardItems, leftInPlace, nothingOpen, useAsked, useDashboardItems } from "./dashboardItems";
import { readCardDraft, saveCardDraft, startedBefore, toCard } from "./cardAnswer";
import { reconcilePeers, isReply, reconciled, submit, submissions } from "./dashboard/submissions";
import { DraftStore, itemDraftKey } from "./drafts";

const errors = vi.hoisted(() => vi.fn());
vi.mock("./errors", async (original) => ({ ...(await original<object>()), showError: errors }));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), success: vi.fn() } }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const saved: QuestionItem = {
  id: "a", state: "open", revision: 1, threadId: "t", threadTitle: "Emails", projectId: "p", projectName: "Harbor", leadId: null, pr: null, toolUseId: null,
  body: { kind: "question", question: "Keep it?", context: "", options: [{ label: "Yes", consequence: "" }, { label: "No", consequence: "" }], recommended: "Yes", why: "", held: null, carryingOn: null, decided: null },
  stage: null, outdated: null, unconfirmed: false, answer: null, closed: null, createdAt: 1, updatedAt: 1,
};
const answer: DashboardAnswer = { id: "x", itemId: "a", revision: 1, kind: "answer", choice: "Yes", note: "", device: null, client: "me", replaces: null, at: 1, delivery: "sent", problem: null, messageId: null };
const answered = (more: Partial<DashboardAnswer> = {}, id = "a"): QuestionItem => ({ ...saved, id, state: "closed", answer: { ...answer, ...more }, closed: { at: 2, reason: "answered", note: null } });
const snapshot = (items: QuestionItem[] = [], closed: QuestionItem[] = []): DashboardSnapshot => ({ items, closed });

/** A store over calls the test answers itself, in any order. */
function store() {
  const reads: { done: (s: DashboardSnapshot) => void; fail: (e: Error) => void }[] = [];
  let send: ((e: BackendEvent) => void) | undefined;
  const loaded = vi.fn();
  const items = new DashboardItems(() => ({
    getDashboard: () => new Promise((done, fail) => { reads.push({ done, fail }); }),
    onEvent: (listener) => { send = listener; return () => { send = undefined; }; },
  }), loaded);
  return { items, loaded, reads, emit: (e: BackendEvent) => send!(e), changed: (type: "dashboard-changed" | "queue-updated" | "resync" = "dashboard-changed") => send!({ type } as BackendEvent), listening: () => !!send };
}
const settle = () => new Promise((r) => setTimeout(r));

it("retains a linked receipt through local reads until its own directory catches up", async () => {
  const { items, reads } = store();
  const stop = items.subscribe(() => {});
  vi.stubGlobal("window", { nimis: { dashboardReply: async () => "queued" } });
  const threadId = "paired/desk/t";
  await submit(threadId, { target: { threadId, ref: "acme/web#1", revision: "one" }, text: "Ship it" });
  const before = submissions();
  reads.at(-1)!.done(snapshot());
  await settle();
  expect(submissions()).toBe(before);
  const directory = (directoryKey: string, dashboardRead?: number) => ({ peers: [{ dashboardRead, online: true, trustId: "desk", directoryKey,
    directory: { dashboard: { snapshot: snapshot() } } }] }) as unknown as import("@shared/desktop").DesktopState;
  reconcilePeers(before, directory("same"), directory("same"));
  expect(submissions()).toBe(before);
  reconcilePeers(before, directory("same", 12), directory("same", 12));
  expect(submissions()).toBe(before);
  reconcilePeers(before, directory("same", 12), directory("same", 13));
  expect(submissions()).toEqual([]);
  stop();
});

it("keeps an acknowledged reply over stale reads until a newer snapshot sees it", async () => {
  const { items, reads, changed } = store();
  const stop = items.subscribe(() => {});
  vi.stubGlobal("window", { nimis: { dashboardReply: async () => "queued" } });
  await submit("t", { target: { version: "v" }, text: "Continue" });
  expect(reads).toHaveLength(2);
  const local = submissions();
  const actions = local.filter(isReply);
  expect(actions).toMatchObject([{ status: "queued" }]);
  reads[0].done(snapshot());
  await settle();
  expect(submissions()).toBe(local);
  changed("queue-updated");
  reads[1].done(snapshot());
  await settle();
  expect(submissions()).toBe(local);
  reads[2].done({ ...snapshot(), actions });
  await settle();
  expect(submissions()).toEqual([]);
  expect(items.get().snapshot?.actions).toEqual(actions);
  stop();
});

it("coalesces thread updates while discovering a request on a slow connection", async () => {
  const { items, reads, emit } = store();
  const stop = items.subscribe(() => {});
  for (let i = 0; i < 10; i++) emit({ type: "tasks-changed", threadId: "t" } as BackendEvent);
  expect(reads).toHaveLength(1);
  reads[0].done({ ...snapshot(), actions: [{ threadId: "t", reviews: [], ship: false, status: "sent" }] });
  await settle();
  expect(reads).toHaveLength(2);
  reads[1].done(snapshot());
  await settle();
  expect(items.get().snapshot?.actions).toBeUndefined();
  stop();
});

it.each([false, true])("refreshes a correction on merge, including during discovery (%s)", async during => {
  const { items, reads, emit } = store();
  const stop = items.subscribe(() => {});
  const updated = () => emit({ type: "thread-updated", thread: { id: "worker", links: [{ ref: "octo/demo#2", state: "merged" }] } } as BackendEvent);
  if (during) updated();
  reads[0].done({ ...snapshot(), actions: [], edits: { "octo/demo#2": "correction" } });
  await settle();
  if (!during) updated();
  expect(reads).toHaveLength(2);
  reads[1].done({ ...snapshot(), actions: [], edits: {} });
  await settle();
  expect(items.get().snapshot?.edits).toEqual({});
  stop();
});

it("refreshes a stack when another worker updates its member", async () => {
  const { items, reads, emit } = store();
  const stop = items.subscribe(() => {});
  reads[0].done({ ...snapshot(), actions: [{ threadId: "bottom", reviews: [{ ref: "octo/demo#2", revision: "v" }], ship: true, status: "unconfirmed" }] });
  await settle();
  emit({ type: "thread-updated", thread: { id: "top", links: [{ ref: "octo/demo#2" }] } } as BackendEvent);
  expect(reads).toHaveLength(2);
  reads[1].done(snapshot());
  await settle();
  expect(items.get().snapshot?.actions).toBeUndefined();
  stop();
});

it("reads once for everyone showing it, and again when it changes, ignoring a read that was overtaken", async () => {
  const { items, reads, changed, listening } = store();
  const stops = [items.subscribe(() => {}), items.subscribe(() => {})];
  expect(reads).toHaveLength(1);
  changed();
  expect(reads).toHaveLength(2);
  reads[1].done(snapshot([saved]));
  await settle();
  reads[0].done(snapshot());
  await settle();
  expect(items.get().snapshot!.items).toHaveLength(1);
  // After reconnecting too, when changes can have been missed.
  changed("resync");
  expect(reads).toHaveLength(3);
  stops.forEach((stop) => stop());
  expect(listening()).toBe(false);
});

it("knows when the first read fails, and keeps what it had when a later one does", async () => {
  const { items, loaded, reads, changed } = store();
  items.subscribe(() => {});
  reads[0].fail(new Error("Couldn't reach Nimis."));
  await settle();
  expect(items.get()).toEqual({ failed: "Couldn't reach Nimis.", snapshot: null, retrying: false });
  expect(loaded).not.toHaveBeenCalled();
  changed();
  reads[1].done(snapshot([saved]));
  await settle();
  changed();
  reads[2].fail(new Error("Couldn't reach Nimis."));
  await settle();
  // Only once: a draft of an item that isn't in a later read may still be wanted.
  expect(loaded).toHaveBeenCalledOnce();
  // Where it's shown says so (see useSavedFailure).
  expect(errors).not.toHaveBeenCalled();
  expect(items.get()).toMatchObject({ failed: "Couldn't reach Nimis.", snapshot: { items: [{ id: "a" }] } });
});

it("says while it tries again, until that ends either way", async () => {
  const { items, reads, changed } = store();
  items.subscribe(() => {});
  reads[0].fail(new Error("offline"));
  await settle();
  items.retry();
  expect(items.get()).toMatchObject({ failed: "offline", retrying: true });
  reads[1].fail(new Error("offline"));
  await settle();
  expect(items.get()).toMatchObject({ failed: "offline", retrying: false });
  items.retry();
  // Overtaken, so it's the next one that ends it.
  changed();
  reads[2].fail(new Error("offline"));
  await settle();
  expect(items.get()).toMatchObject({ failed: "offline", retrying: true });
  reads[3].done(snapshot());
  await settle();
  expect(items.get()).toMatchObject({ failed: null, retrying: false });
});

it("reads again when a queue changes while an answer waits in one, which can be paused or resumed", async () => {
  const { items, reads, changed } = store();
  items.subscribe(() => {});
  reads[0].done(snapshot([saved], [answered()]));
  await settle();
  changed("queue-updated");
  expect(reads).toHaveLength(1);
  for (const delivery of ["queued", "saved"] as const) {
    changed();
    reads.at(-1)!.done(snapshot([], [answered({ delivery })]));
    await settle();
    const before = reads.length;
    changed("queue-updated");
    expect(reads).toHaveLength(before + 1);
  }
});

it("doesn't let a read from before a call undo what the call returned", async () => {
  const { items, reads, changed } = store();
  items.subscribe(() => {});
  reads[0].done(snapshot([saved]));
  await settle();
  changed();
  items.apply(answered());
  reads[1].done(snapshot([saved]));
  await settle();
  expect(items.get().snapshot!.items).toEqual([]);
  expect(reads).toHaveLength(3);
});

it("shows a thread its own questions, in the order they were asked whatever became of them", () => {
  const at = (id: string, createdAt: number, more: Partial<QuestionItem> = {}) => ({ ...saved, id, createdAt, ...more });
  const all = snapshot([at("third", 3), at("second", 2), at("other", 1, { threadId: "u" })], [{ ...answered({}, "first"), createdAt: 1 }]);
  expect(askedIn("t", all, { client: "me", paired: false }).map((i) => i.id)).toEqual(["first", "second", "third"]);
});

it("moves an item as a call returns it", async () => {
  const { items, reads } = store();
  items.subscribe(() => {});
  reads[0].done(snapshot([saved, { ...saved, id: "b" }]));
  await settle();
  const ids = () => [items.get().snapshot!.items, items.get().snapshot!.closed].map((list) => list.map((i) => i.id));
  items.apply(answered());
  expect(ids()).toEqual([["b"], ["a"]]);
  items.apply({ ...saved, revision: 2 });
  expect(ids()).toEqual([["b", "a"], []]);
  // Several at once are shown together.
  let shown = 0;
  items.subscribe(() => { shown++; });
  items.apply(answered(), answered({}, "b"));
  expect(ids()).toEqual([[], ["b", "a"]]);
  expect(shown).toBe(1);
});

it("keeps an answered question listed only while its answer waits, didn't go, or beat one started here", () => {
  const listed = (item: QuestionItem, drafted = false) => dashboardCards(snapshot([], [item]), { client: "me", paired: false }, () => drafted).closed.length === 0;
  expect(listed(answered())).toBe(false);
  expect(listed(answered({ delivery: "saved" }))).toBe(true);
  expect(listed(answered({ delivery: "unsent" }))).toBe(true);
  expect(listed(answered({ client: "phone" }))).toBe(false);
  expect(listed(answered({ client: "phone" }), true)).toBe(true);
  // A change to the user's own answer that they left half done.
  expect(listed(answered(), true)).toBe(false);
  expect(listed({ ...answered({ delivery: "unsent" }), closed: { at: 2, reason: "withdrawn", note: null } })).toBe(false);
  // One given in another thread's chat that this thread hasn't got.
  const inChat = (delivery: DashboardAnswer["delivery"]) => ({ ...answered({ delivery }), closed: { at: 2, reason: "chat" as const, note: "yes" } });
  expect([listed(inChat("unsent")), listed(inChat("saved")), listed(inChat("sent"))]).toEqual([true, true, false]);
  expect(listed({ ...inChat("sent"), answer: { ...answer, client: "phone" } }, true)).toBe(false);
});

it("keeps a card where it is while the user changes an answer given on another device", () => {
  const store = new DraftStore(() => undefined);
  const item = answered({ client: "phone" });
  const listed = (one = item) => dashboardCards(snapshot([], [one]), { client: "me", paired: false }, (i) => startedBefore(i, store)).waiting.length === 1;
  const type = (note: string) => saveCardDraft(item, { ...readCardDraft(store.get(itemDraftKey(item.id)), item, item.answer!), note }, item.answer!, store);
  type("h");
  expect(listed()).toBe(false);
  // A third device's answer meanwhile leaves what's typed here unsent.
  expect(listed(answered({ client: "phone", id: "y" }))).toBe(true);
  store.set(itemDraftKey(item.id), "");
  // Started before the phone answered, and gone on with in the same card.
  saveCardDraft(saved, { ...readCardDraft("", saved), note: "h" }, undefined, store);
  expect(listed()).toBe(true);
  type("hm");
  expect(listed()).toBe(true);
});

it("keeps a card where it is while the user answers what another device asked back, or when it closes without an answer", () => {
  const store = new DraftStore(() => undefined);
  const cards = (item: QuestionItem) => dashboardCards(item.closed ? snapshot([], [item]) : snapshot([item]), { client: "me", paired: false }, (i) => startedBefore(i, store));
  const asked: QuestionItem = { ...saved, state: "asked-back", answer: { ...answer, kind: "ask-back", choice: null, note: "Why?", client: "phone" } };
  saveCardDraft(asked, { ...readCardDraft("", asked), note: "h" }, undefined, store);
  expect([cards(asked).waiting.length, cards(asked).withAgent.length]).toEqual([0, 1]);
  const withdrawn: QuestionItem = { ...saved, state: "closed", closed: { at: 2, reason: "withdrawn", note: "Not needed." } };
  expect(cards(withdrawn).waiting).toHaveLength(1);
  for (const reason of ["settled", "unreviewed"] as const) expect(cards({ ...withdrawn, closed: { at: 2, reason, note: null } }).waiting).toHaveLength(1);
  store.set(itemDraftKey(saved.id), "");
  expect(cards(withdrawn).closed).toHaveLength(1);
});

it("keeps a choice the user was changing in sight when another device changes it first", () => {
  const changed: QuestionItem = { ...saved, state: "changing", answer: { ...answer, kind: "change", client: "phone" } };
  const cards = (item: QuestionItem, started: boolean) => dashboardCards(item.closed ? snapshot([], [item]) : snapshot([item]), { client: "me", paired: false }, () => started);
  expect([cards(changed, true).waiting.length, cards(changed, false).withAgent.length]).toEqual([1, 1]);
  expect(cards({ ...changed, state: "closed", closed: { at: 2, reason: "changed", note: null } }, true).waiting).toHaveLength(1);
  // The user's own is no surprise.
  expect(cards({ ...changed, answer: { ...changed.answer!, client: "me" } }, true).waiting).toEqual([]);
});

it("leaves the card the user is busy with where it is, whatever becomes of it, and moves it once they're done", () => {
  const me = { client: "me", paired: false };
  const cards = (sent: boolean) => dashboardCards(snapshot([{ ...saved, id: "b" }, { ...saved, id: "c", createdAt: 9 }], [{ ...answered({ delivery: sent ? "sent" : "unsent" }), createdAt: 5 }]), me, () => false);
  const ids = (of: ReturnType<typeof cards>) => [of.waiting, of.closed].map((part) => part.map((c) => c.id).join(""));
  const before = cards(false);
  expect(ids(before)).toEqual(["bac", ""]);
  const busy = leftInPlace(cards(true), before, ({ id }) => id === "a");
  expect(ids(busy)).toEqual(["bac", ""]);
  expect(busy.waiting[1]!.state).toMatchObject({ is: "answered", answer: { delivery: "sent" } });
  expect(ids(leftInPlace(cards(true), busy, ({ id }) => id === "a"))).toEqual(["bac", ""]);
  expect(ids(leftInPlace(cards(true), busy, () => false))).toEqual(["bc", "a"]);
  expect(ids(leftInPlace(cards(true), null, () => true))).toEqual(["bc", "a"]);
  // Only what stays by the part it was in.
  expect(ids(leftInPlace(cards(true), before, (_, part) => part === "decided"))).toEqual(["bc", "a"]);
});

it("knows nothing is open only once it's loaded, results and suggestions included", () => {
  const nothing = (items: DashboardItem[], closed: QuestionItem[] = []) => {
    const all: DashboardSnapshot = { items, closed };
    return nothingOpen({ snapshot: all, cards: dashboardCards(all, { client: "me", paired: false }, () => false) });
  };
  const note = (body: DashboardBody): DashboardItem => ({ ...saved, body });
  const result = note({ kind: "outcome", title: "Compared", text: "Both work." });
  expect([nothing([]), nothing([], [answered()])]).toEqual([true, true]);
  expect([nothing([saved]), nothing([], [answered({ delivery: "unsent" })])]).toEqual([false, false]);
  expect([nothing([result]), nothing([note({ kind: "suggestion", title: "Faster start", why: "", prompt: "Do it." })])]).toEqual([false, false]);
  // A note is only shown on its pull request, which needs a thread.
  expect(nothing([{ ...note({ kind: "ready", changed: null, tested: null, lookClosely: "The query", notReady: null }), pr: "acme/harbor#212" }])).toBe(true);
  expect(nothingOpen({ snapshot: null, cards: null })).toBe(false);
});

it("drops an answer that wasn't sent from what waits, once it's put away", () => {
  const { waiting, closed } = dashboardCards(snapshot([], [{ ...answered({ delivery: "unsent" }), closed: { at: 3, reason: "dismissed", note: null } }]), { client: "me", paired: false }, () => false);
  expect([waiting, closed.map((c) => c.state.is)]).toEqual([[], ["put-away"]]);
});

it("sorts saved items into what waits for the user, choices made for now, what's with an agent and what's closed", () => {
  const decided = { ...saved.body, decided: { costNow: "One turn.", costLater: null, until: "never" as const, reached: null, step: null, reliedOnBy: [], instructed: false } };
  const items = [
    { ...saved, id: "new", createdAt: 5 }, { ...saved, id: "old", createdAt: 2 }, { ...saved, id: "mid", createdAt: 3 },
    ...([["cheap", 1], ["cheap", 9], ["hard", 3], ["soon", 4]] as const).map(([stage, createdAt]) => ({ ...saved, id: `${stage}${createdAt}`, body: decided, stage, createdAt })),
    { ...saved, id: "asked", state: "asked-back" as const, answer: { ...answer, kind: "ask-back" as const } },
    { ...saved, id: "changing", state: "changing" as const, answer }, { ...saved, id: "unconfirmed", state: "changing" as const, answer, unconfirmed: true, createdAt: 6 },
    { ...saved, id: "lost", state: "asked-back" as const, answer: { ...answer, kind: "ask-back" as const, delivery: "unsent" as const }, createdAt: 7 },
  ];
  const cards = dashboardCards(snapshot(items, [answered({}, "done"), answered({ delivery: "saved" }, "paused"), { ...answered({ delivery: "unsent" }, "unsent"), createdAt: 8 }]), { client: "me", paired: false }, () => false);
  expect(Object.fromEntries(Object.entries(cards).map(([part, list]) => [part, list.map((c: { id: string }) => c.id)]))).toEqual({
    waiting: ["old", "mid", "new", "unconfirmed", "lost", "unsent"], decided: ["soon4", "hard3", "cheap9", "cheap1"], withAgent: ["asked", "changing", "paused"], closed: ["done"],
  });
  // The button counts a choice only once waiting makes it harder to change.
  expect(cardsNeeded(cards)).toBe(7);
});

it("drops the drafts of items that are gone", () => {
  const drafts = new DraftStore(() => undefined);
  for (const id of ["here", "gone"]) drafts.set(itemDraftKey(id), "x");
  drafts.set("thread:t", "hello");
  drafts.pruneItems(["here"]);
  expect([itemDraftKey("here"), itemDraftKey("gone"), "thread:t"].map((key) => drafts.get(key))).toEqual(["x", "", "hello"]);
});

describe("what a card's controls do", () => {
  const item = toCard({ ...saved, revision: 3 }, { client: "me", paired: false });
  const api = (calls: Record<string, unknown>) => { vi.stubGlobal("window", { nimis: { onEvent: () => () => {}, getDashboard: async () => snapshot([saved]), ...calls } }); };
  const settledAs = (status: string, item: QuestionItem) => vi.fn(async () => ({ status, item }));

  it("moves an answer immediately and restores it on refusal without losing its Ship guard", async () => {
    let fail!: (e: Error) => void;
    const answerDashboardItem = vi.fn(() => new Promise((_done, reject) => { fail = reject; }));
    api({ answerDashboardItem });
    const stop = dashboardItems.subscribe(() => {});
    await settle();
    const waiting = () => renderToStaticMarkup(createElement(() => {
      const current = useDashboardItems();
      expect(current.snapshot?.items).toHaveLength(1);
      return String(current.cards?.waiting.length);
    }));
    expect(waiting()).toBe("1");
    const submit = () => cardActions().answer(item, { choice: "No", note: "" });
    const sent = submit();
    expect(waiting()).toBe("0");
    expect(submissions()).toMatchObject([{ card: { id: item.id }, status: "sending" }]);
    expect(await submit()).toBe(false);
    expect(answerDashboardItem).toHaveBeenCalledOnce();
    fail(new Error("Refused"));
    await expect(sent).rejects.toThrow("Refused");
    expect(waiting()).toBe("1");
    expect(submissions()).toEqual([]);
    stop();
  });

  it.each([false, true])("keeps a queue pause read before the answer response arrives (resend %s)", async resend => {
    let finish!: () => void;
    const response = new Promise<void>(resolve => { finish = resolve; });
    const queued = answered({ delivery: "queued" });
    const paused = snapshot([], [answered({ delivery: "saved" })]);
    const getDashboard = vi.fn(async () => paused).mockResolvedValueOnce(snapshot([saved]));
    api({ getDashboard, answerDashboardItem: async () => { await response; return { item: queued, status: "done" }; },
      resendDashboardAnswer: async () => { await response; return queued; } });
    const stop = dashboardItems.subscribe(() => {});
    await settle();
    const sent = resend ? cardActions().resend(toCard(answered({ delivery: "unsent" }), { client: "me", paired: false }))
      : cardActions().answer(item, { choice: "No", note: "" });
    await dashboardItems.load();
    finish();
    await sent;
    expect(getDashboard).toHaveBeenCalledTimes(3);
    expect(dashboardItems.get().snapshot).toEqual(paused);
    stop();
  });

  it("opening the thread keeps both changes active until the last command or resumed turn ends", async () => {
    const changes = ["a", "b"].map(id => ({ ...saved, id, answer: { ...answer, itemId: id }, state: "changing" as const, unconfirmed: true }));
    api({ getDashboard: async () => snapshot(changes) });
    await dashboardItems.load();
    const flags = (status: Thread["status"], otherTasks = 0) => renderToStaticMarkup(createElement(() => {
      const cards = useAsked({ id: "t", status } as Thread, { subagents: 0, otherTasks });
      return cards!.items.map(({ state }) => String(state.is === "changing" && state.unconfirmed)).join(",");
    }));
    expect(flags("idle", 2)).toBe("false,false");
    expect(flags("running")).toBe("false,false");
    expect(flags("idle")).toBe("true,true");
  });

  it("tracks starting a thread for an undelivered answer until the request ends", async () => {
    let fail!: (e: Error) => void;
    api({ startDashboardItem: () => new Promise((_done, reject) => { fail = reject; }) });
    const starting = cardActions().start(item);
    expect(submissions()).toMatchObject([{ card: { id: item.id }, detail: "Starting thread…" }]);
    fail(new Error("Busy"));
    await expect(starting).rejects.toThrow("Busy");
    expect(submissions()).toEqual([]);
  });

  it("sends the version answered, the answer it replaces and who sent it, and shows the result", async () => {
    const answerDashboardItem = settledAs("done", answered());
    api({ answerDashboardItem });
    const stop = dashboardItems.subscribe(() => {});
    await settle();
    expect(await cardActions().answer(item, { choice: "No", note: "hm" }, "x")).toBe(true);
    expect(answerDashboardItem).toHaveBeenCalledWith({ id: "a", revision: 3, choice: "No", note: "hm", replaces: "x", client: expect.any(String) });
    expect(dashboardItems.get().snapshot).toMatchObject({ items: [], closed: [{ id: "a" }] });
    expect(toast.info).not.toHaveBeenCalled();
    stop();
  });

  it("keeps drafts of closed questions when the window opens, but not of ones that are gone", async () => {
    vi.resetModules();
    const fresh = await import("./dashboardItems");
    const { drafts } = await import("./drafts");
    for (const id of ["closed", "gone"]) drafts.set(itemDraftKey(id), "x");
    api({ getDashboard: async () => snapshot([], [answered({}, "closed")]) });
    const stop = fresh.dashboardItems.subscribe(() => {});
    await settle();
    expect(["closed", "gone"].map((id) => drafts.get(itemDraftKey(id)))).toEqual(["x", ""]);
    stop();
  });

  it("offers no other try while one is under way", async () => {
    vi.resetModules();
    const fresh = await import("./dashboardItems");
    const retry = () => {
      let saved: ReturnType<typeof fresh.useDashboardItems> | undefined;
      renderToStaticMarkup(createElement(() => { saved = fresh.useDashboardItems(); return null; }));
      return saved!.retry;
    };
    api({ getDashboard: async () => { throw new Error("offline"); } });
    const stop = fresh.dashboardItems.subscribe(() => {});
    await settle();
    retry()!();
    expect(retry()).toBeUndefined();
    await settle();
    expect(retry()).toBeTypeOf("function");
    stop();
  });

  it("doesn't count an answer that lost, and says to whom", async () => {
    const lost = async (status: string, item_: QuestionItem) => {
      api({ answerDashboardItem: settledAs(status, item_) });
      expect(await cardActions().answer(item, { choice: "No", note: "" })).toBe(false);
      return vi.mocked(toast.info).mock.lastCall?.[0];
    };
    // The card shows the new wording itself.
    expect(await lost("reworded", { ...saved, revision: 4 })).toBeUndefined();
    expect(await lost("answered", answered({ client: "phone", device: "Pixel" }))).toBe("Already answered on Pixel: Yes");
    expect(await lost("answered", { ...answered({ kind: "chat" }), closed: { at: 2, reason: "chat", note: "yes" } })).toBe("You already answered this in the chat.");
    expect(await lost("closed", { ...saved, state: "closed", closed: { at: 2, reason: "withdrawn", note: null } })).toBe("The agent no longer needs an answer to this.");
  });

  it("signs answers with an id of its own that each browser keeps", async () => {
    const sender = async (kept: Map<string, string>) => {
      vi.resetModules();
      vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } });
      const answerDashboardItem = settledAs("done", answered());
      api({ answerDashboardItem });
      await (await import("./dashboardItems")).cardActions().answer(item, { choice: "No", note: "" });
      return (answerDashboardItem.mock.calls as unknown as [{ client: string }][])[0][0].client;
    };
    const mine = new Map<string, string>();
    const id = await sender(mine);
    expect(await sender(mine)).toBe(id);
    expect(await sender(new Map())).not.toBe(id);
  });

  it("throws when a call fails, for the card to show", async () => {
    api({ answerDashboardItem: async () => { throw new Error("Couldn't reach Nimis."); } });
    await expect(cardActions().answer(item, { choice: null, note: "Why?" })).rejects.toThrow("Couldn't reach Nimis.");
  });

  it("resends by the answer's id, and opens or names the thread it starts", async () => {
    const calls = {
      resendDashboardAnswer: vi.fn(async () => saved), reopenDashboardItem: vi.fn(async () => saved), dismissDashboardItem: vi.fn(async () => {}),
      startDashboardItem: vi.fn(async () => ({ id: "new", title: "Emails again" })),
    };
    api(calls);
    const open = vi.fn();
    await cardActions().resend(toCard(answered({ delivery: "unsent" }), { client: "me", paired: false }));
    expect(calls.resendDashboardAnswer).toHaveBeenCalledWith("x");
    await cardActions().reopen(item);
    expect(calls.reopenDashboardItem).toHaveBeenCalledWith("a");
    await cardActions().dismiss(item);
    expect(calls.dismissDashboardItem).toHaveBeenCalledWith("a");
    await cardActions(open).start(item);
    expect(open).toHaveBeenCalledWith("new");
    expect(submissions()).toMatchObject([{ card: { id: "a" }, status: "sent" }]);
    expect(await cardActions().start(item)).toBe(false);
    reconciled(submissions());
    await cardActions().start(item);
    expect(toast.success).toHaveBeenCalledWith("Started a new thread with your answer.");
    reconciled(submissions());
  });
});

it("keeps linked drafts on local reload and prunes only the refreshed pairing",()=>{
  const drafts=new DraftStore(()=>undefined);
  const key=itemDraftKey("paired/a/worker/item");
  drafts.set(key,"answer");
  drafts.pruneItems([]);
  drafts.pruneItems([],"b");
  drafts.pruneUnlinked(new Set(["a"])); // Offline, still linked.
  expect(drafts.get(key)).toBe("answer");
  drafts.pruneUnlinked(new Set());
  expect(drafts.get(key)).toBe("");
  drafts.set(key,"answer");
  expect(drafts.get(key)).toBe("answer");
  drafts.pruneItems([],"a");
  expect(drafts.get(key)).toBe("");
});
