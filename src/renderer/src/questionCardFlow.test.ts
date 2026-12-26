import type { DashboardAnswer, QuestionItem } from "@shared/dashboard";
import { joinReply, replyBlock } from "@shared/messageRefs";
import type { ApprovalRequest, ThreadEvent } from "@shared/types";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Textarea } from "@/components/ui/textarea";
import { beingChanged, type CardItem, toCard, versionsRead } from "./cardAnswer";
import { Owner } from "./decisionOwner";
import { answeredLater } from "../../main/dashboardText";
import { drafts, itemDraftKey } from "./drafts";
import { foldedCards, useOpenItem } from "./dashboard/Questions";
import { Fold } from "./dashboard/parts";
import { showError } from "./errors";
import { AnsweredCard, type CardActions, ItemCard, KeepCheapOnes, ListedItem, QuestionCard, QuestionRow, useOpenCard } from "./QuestionCard";
import { QuestionDrafts, QuestionForm } from "./Question";
import { NotRead, PendingApproval, Timeline } from "./Timeline";

// Question cards in the chat, and what they do as their item changes under the user. As in state.test.ts,
// a component is called again to see what it shows next.
const hooks = vi.hoisted(() => ({ on: false, values: [] as unknown[], index: 0, effects: [] as (() => void | (() => void))[] }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const own = <F extends (...args: never[]) => unknown>(real: F, fake: (...args: Parameters<F>) => unknown) => ((...args: Parameters<F>) => (hooks.on ? fake(...args) : real(...args))) as F;
  const slot = (first: () => unknown) => { const i = hooks.index++; if (!(i in hooks.values)) hooks.values[i] = first(); return i; };
  return {
    ...react,
    useState: own(react.useState as (initial: unknown) => unknown, (initial) => {
      const i = slot(() => (typeof initial === "function" ? initial() : initial));
      return [hooks.values[i], (value: unknown) => { hooks.values[i] = value; }];
    }),
    useRef: own(react.useRef as (current: unknown) => unknown, (current) => hooks.values[slot(() => ({ current }))]),
    useId: own(react.useId, () => "id"),
    useEffect: own(react.useEffect, () => {}),
    useContext: own(react.useContext as (c: unknown) => unknown, (context) => (context as { _currentValue: unknown })._currentValue),
    // Run by the test, as React would once the page has changed.
    useLayoutEffect: own(react.useLayoutEffect, (effect) => { hooks.effects.push(effect); }),
    useCallback: own(react.useCallback as (f: unknown) => unknown, (f) => f),
    useSyncExternalStore: own(react.useSyncExternalStore as (s: unknown, get: () => unknown) => unknown, (_, get) => get()),
  };
});
vi.mock("./errors", async (original) => ({ ...(await original<object>()), showError: vi.fn() }));

afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); hooks.values.length = 0; versionsRead.clear(); beingChanged.set("q", ""); for (const id of ["q", "d", "e", "f"]) drafts.set(itemDraftKey(id), ""); });

/** What a component returns, with its state kept from one call to the next. */
function call<P>(component: (props: P) => ReactNode, props: P): ReactElement<Record<string, unknown>> {
  hooks.on = true;
  hooks.index = 0;
  hooks.effects.length = 0;
  try { return component(props) as ReactElement<Record<string, unknown>>; } finally { hooks.on = false; }
}
function all(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(all);
  return isValidElement<Record<string, unknown>>(node) ? [node, ...all(node.props.children as ReactNode)] : [];
}
const saved: QuestionItem = {
  id: "q", state: "open", revision: 1, threadId: "t", threadTitle: "Emails", projectId: "p", projectName: "Harbor", leadId: null, pr: null, toolUseId: "ask",
  body: { kind: "question", question: "Hide it?", context: "", options: [{ label: "Yes", consequence: "" }, { label: "No", consequence: "" }], recommended: "Yes", why: null, held: null, carryingOn: null, decided: null },
  stage: null, outdated: null, unconfirmed: false, answer: null, held: null, closed: null, createdAt: 1, updatedAt: 1,
};
const answer: DashboardAnswer = { id: "a1", itemId: "q", revision: 1, kind: "answer", choice: "Yes", note: "", device: null, client: "me", replaces: null, at: 1, delivery: "sent", problem: null, messageId: null };
const card = (more: Partial<QuestionItem> = {}) => toCard({ ...saved, ...more }, { client: "me", paired: false });
const answered = (more: Partial<DashboardAnswer> = {}) => card({ state: "closed", closed: { at: 2, reason: "answered", note: null }, answer: { ...answer, ...more } });
const none = async () => true;
const decidedBody = { ...saved.body, decided: { costNow: "One turn.", costLater: null, until: "never" as const, reached: null, step: null, reliedOnBy: [], instructed: false } };
/** A choice made for now. */
const choice = (id: string, more: Partial<QuestionItem> = {}) => card({ id, stage: "cheap", body: decidedBody, ...more });
const later = () => new Promise((r) => setTimeout(r));
const actions = (more: Partial<CardActions> = {}): CardActions => ({ answer: none, keep: none, askBack: none, hold: none, resend: none, start: none, reopen: none, dismiss: none, ...more });

it("sends an unread message again once, and lets the user try again if that fails", async () => {
  vi.stubGlobal("document", { body: {}, activeElement: null });
  let finish = (_ok: boolean) => {};
  const onResend = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  const quote = replyBlock({ threadId: "00000000-0000-4000-8000-000000000000", seq: 4, author: "Claude", title: "A long title for a thread", sent: "Dec 26, 2026, 1:00 PM", text: "Which build?" });
  const button = (queued = false, resent = false) => all(call(NotRead, { unread: { uuid: "u", resent }, text: joinReply(quote, "Use the dev build"), queued, onResend })).find((e) => e.props.onClick)?.props as { disabled: boolean; onClick(): void; "aria-label": string } | undefined;
  expect(button()).toMatchObject({ disabled: false, "aria-label": "Send again: Use the dev build" });
  button()!.onClick();
  expect(onResend.mock.calls).toEqual([["u"]]);
  expect(button()!.disabled).toBe(true);
  finish(false);
  await later();
  expect(button()!.disabled).toBe(false);
  button()!.onClick();
  finish(true);
  await later();
  expect(button()!.disabled).toBe(true);
  expect(button(true)).toBeUndefined();
  // Taken off the queue, or rolled back, it's offered again.
  expect(button()!.disabled).toBe(false);
  button()!.onClick();
  expect(button(false, true)).toBeUndefined();
  expect(button()!.disabled).toBe(false);
});

describe("an open card", () => {
  const show = (item = card(), more: Partial<CardActions> = {}, onDone?: () => void) => {
    const form = call(QuestionCard, { item, actions: actions(more), onDone });
    const parts = all(form);
    return {
      type: (value: string) => (parts.find((p) => p.type === Textarea)!.props.onChange as (e: unknown) => void)({ target: { value } }),
      press: (label: string) => (parts.find((p) => p.props.children === label)!.props.onClick as () => void)(),
      pick: (labels: string[]) => (parts.find((p) => typeof p.props.onPick === "function")!.props.onPick as (l: string[]) => void)(labels),
      readOnly: parts.find((p) => p.type === Textarea)!.props.readOnly,
      picksDisabled: parts.find((p) => typeof p.props.onPick === "function")!.props.disabled,
      picked: parts.find((p) => typeof p.props.onPick === "function")!.props.picked,
      key: (event: object) => (parts.find((p) => p.type === Textarea)!.props.onKeyDown as (e: unknown) => void)({ preventDefault: () => {}, nativeEvent: { isComposing: false }, ...event }),
      submit: async () => { (form.props.onSubmit as () => void)(); await later(); },
      notice: JSON.stringify(parts.map((p) => p.props.children).filter((c) => typeof c === "string" || Array.isArray(c))).includes("The agent changed this question"),
    };
  };
  const typed = () => JSON.parse(drafts.get(itemDraftKey("q")) || "{}").note;

  it("sends once, then forgets what was typed", async () => {
    const send = vi.fn(none);
    show(card(), { answer: send }).type("After a week");
    await show(card(), { answer: send }).submit();
    expect(send.mock.calls).toEqual([[card(), { choice: null, note: "After a week" }, undefined]]);
    expect(typed()).toBeUndefined();
  });

  it("keeps what was typed when sending fails or another answer won", async () => {
    show().type("After a week");
    await show(card(), { answer: async () => { throw new Error("Couldn't reach Nimis."); } }).submit();
    expect(typed()).toBe("After a week");
    expect(showError).toHaveBeenCalledOnce();
    await show(card(), { answer: async () => false }).submit();
    expect(typed()).toBe("After a week");
  });

  it("sends nothing to a new version until the user says they've read it, however much they type", async () => {
    const send = vi.fn(none);
    show().type("After a");
    const reworded = card({ revision: 2 });
    show(reworded).type("After a week");
    expect(show(reworded).notice).toBe(true);
    await show(reworded, { answer: send }).submit();
    expect(send).not.toHaveBeenCalled();
    show(reworded).press("I’ve read it");
    expect(show(reworded).notice).toBe(false);
    await show(reworded, { answer: send }).submit();
    expect(send).toHaveBeenCalledWith(reworded, { choice: null, note: "After a week" }, undefined);
  });

  it("won't keep a choice that was reworded before the user touched it, even once its card has moved in the chat", async () => {
    const send = vi.fn(none);
    const decided = (revision: number) => choice("d", { revision });
    show(decided(1));
    for (const moved of [false, true]) {
      if (moved) hooks.values.length = 0;
      expect(show(decided(2)).notice).toBe(true);
      // Nothing shows as picked, or pressing the agent's choice again would do nothing.
      expect(show(decided(2)).picked).toEqual([]);
      await show(decided(2), { answer: send }).submit();
      expect(send).not.toHaveBeenCalled();
    }
    show(decided(2)).pick(["Yes"]);
    await show(decided(2), { answer: send }).submit();
    expect(send).toHaveBeenCalledWith(decided(2), { choice: "Yes", note: "" }, undefined);
  });

  it("doesn't ask again to read a version the user said they've read, once the card is closed", () => {
    show(card());
    hooks.values.length = 0;
    const item = card({ revision: 2 });
    show(item).press("I’ve read it");
    hooks.values.length = 0;
    expect(show(item).notice).toBe(false);
    expect(renderToStaticMarkup(call(QuestionRow, { item, actions: actions(), onOpen: () => {} }))).not.toContain("Changed since");
  });

  it("asks back, and doesn't send twice", async () => {
    const askBack = vi.fn(none);
    show().press("Ask back");
    show().type("What do hosts see?");
    let done!: () => void;
    const slow = vi.fn(() => new Promise<boolean>((r) => { done = () => r(true); }));
    const form = show(card(), { askBack: slow });
    void form.submit();
    await form.submit();
    expect(slow).toHaveBeenCalledOnce();
    // What's typed or picked now would go with the draft once it's sent.
    expect(show()).toMatchObject({ readOnly: true, picksDisabled: true });
    done();
    await later();
    show().press("Ask back");
    show().type("What do hosts see?");
    await show(card(), { askBack }).submit();
    expect(askBack).toHaveBeenCalledWith(card(), "What do hosts see?");
  });

  it("goes back to answering when a choice is picked after Ask back", async () => {
    const [answered, askBack] = [vi.fn(none), vi.fn(none)];
    show().pick(["Yes"]);
    show().press("Ask back");
    show().type("Only for hosts");
    expect(show().picked).toEqual([]);
    show().pick(["No"]);
    await show(card(), { answer: answered, askBack }).submit();
    expect(answered).toHaveBeenCalledWith(card(), { choice: "No", note: "Only for hosts" }, undefined);
    expect(askBack).not.toHaveBeenCalled();
  });

  it("sends with ⌘ or Ctrl and Enter, but not while Enter alone or a composed character is typed", async () => {
    const send = vi.fn(none);
    show().type("After a week");
    const press = async (event: object) => { show(card(), { answer: send }).key({ key: "Enter", ...event }); await later(); return send.mock.calls.length; };
    expect(await press({})).toBe(0);
    expect(await press({ metaKey: true, nativeEvent: { isComposing: true } })).toBe(0);
    expect(await press({ metaKey: true })).toBe(1);
    show().type("After a week");
    expect(await press({ ctrlKey: true })).toBe(2);
  });

  it("forgets what was picked or typed only where a button says so", () => {
    show().pick(["No"]);
    show().type("After a week");
    const only = () => all(call(QuestionCard, { item: card(), actions: actions() })).find((p) => p.type === "button" && String(p.props.children).includes("Send only"))!;
    // Focus goes back to the text.
    (only().props.onClick as () => void)();
    expect(JSON.parse(drafts.get(itemDraftKey("q")))).toMatchObject({ picked: [], note: "After a week" });
    const done = vi.fn();
    show(answered(), {}, done).press("Cancel");
    expect(typed()).toBeUndefined();
    expect(done).toHaveBeenCalledOnce();
    show().type("After a week");
    const discard = all(call(AnsweredCard, { item: answered({ client: "phone" }), actions: actions(), onChange: () => {} })).find((p) => p.props.children === "Discard mine")!;
    (discard.props.onClick as () => void)();
    expect(typed()).toBeUndefined();
  });

  it("shows the reply to a question back as new, not as something changed under the user", async () => {
    show().press("Ask back");
    show().type("What do hosts see?");
    await show(card(), { askBack: none }).submit();
    hooks.values.length = 0;
    expect(show(card({ revision: 2, body: { ...saved.body, reply: "The same." }, answer: { ...answer, kind: "ask-back", choice: null, note: "What do hosts see?" } })).notice).toBe(false);
  });

  it("keeps a half-written question back when it's cancelled, and as a question when the agent rewords", async () => {
    show().press("Ask back");
    show().type("What do hosts see?");
    const askBack = vi.fn(none);
    show(card({ revision: 2 })).press("I’ve read it");
    await show(card({ revision: 2 }), { askBack }).submit();
    expect(askBack).toHaveBeenCalledOnce();
    show().press("Ask back");
    show().type("What do hosts see?");
    show().press("Cancel");
    expect(JSON.parse(drafts.get(itemDraftKey("q")))).toMatchObject({ note: "What do hosts see?", asking: false });
  });

  it("adds and takes away picks where several can be picked, and sends them in the order listed", async () => {
    const send = vi.fn(none);
    const item = card({ body: { ...saved.body, multiSelect: true } });
    const tick = (i: number, on: boolean) => {
      const options = all(call(QuestionCard, { item, actions: actions() })).find((p) => typeof p.props.onPick === "function")!;
      const box = all(call(options.type as (props: object) => ReactNode, options.props)).filter((p) => p.props.onCheckedChange)[i];
      (box.props.onCheckedChange as (on: boolean) => void)(on);
    };
    tick(1, true);
    tick(0, true);
    await show(item, { answer: send }).submit();
    tick(1, true);
    tick(0, true);
    tick(1, false);
    await show(item, { answer: send }).submit();
    expect(send.mock.calls.map((args: unknown[]) => args[1])).toEqual([{ choice: "Yes, No", note: "" }, { choice: "Yes", note: "" }]);
  });

  it("names the answer it changes, and never turns into a question back", async () => {
    const send = vi.fn(none);
    drafts.set(itemDraftKey("q"), JSON.stringify({ revision: 1, picked: ["No"], note: "", asking: true }));
    await show(answered(), { answer: send }, () => {}).submit();
    expect(send).toHaveBeenCalledWith(answered(), { choice: "No", note: "" }, "a1");
  });
});

it("does what each button of an answered card says", async () => {
  const unsent = answered({ delivery: "unsent" });
  const held = card({ held: { at: 1, note: null } });
  const chat = card({ state: "closed", closed: { at: 2, reason: "chat", note: "yes" } });
  const settled = card({ state: "closed", closed: { at: 2, reason: "settled", note: null } });
  const unconfirmed = card({ state: "changing", unconfirmed: true, answer: { ...answer, kind: "change" } });
  const does: [string, ReturnType<typeof card>, keyof CardActions, unknown[]][] = [
    ["Send", unsent, "resend", [unsent]], ["Start a thread for this", unsent, "start", [unsent]], ["Undo", chat, "reopen", [chat]],
    ["Bring back", settled, "reopen", [settled]], ["Put away", unconfirmed, "dismiss", [unconfirmed]], ["Put away", unsent, "dismiss", [unsent]], ["Bring back", held, "hold", [held, false]],
  ];
  for (const [label, item, action, args] of does) {
    hooks.values.length = 0;
    const act = vi.fn(none);
    const button = all(call(AnsweredCard, { item, actions: actions({ [action]: act }), onChange: () => {} })).find((p) => p.props.children === label)!;
    (button.props.onClick as () => void)();
    await later();
    expect(act.mock.calls, label).toEqual([args]);
  }
});

it("opens a choice that was never reviewed to change it", () => {
  const onChange = vi.fn();
  const item = choice("d", { state: "closed", closed: { at: 2, reason: "unreviewed", note: null } });
  (all(call(AnsweredCard, { item, actions: actions(), onChange })).find((p) => p.props.children === "Change")!.props.onClick as () => void)();
  expect(onChange).toHaveBeenCalledOnce();
});

it("stops changing an answer once another one or a new question takes its place", () => {
  const show = (item: ReturnType<typeof card>) => { const shown = call(ItemCard, { item, actions: actions() }); hooks.effects.forEach((run) => run()); return shown; };
  (show(answered()).props.onChange as () => void)();
  expect(show(answered()).type).toBe(QuestionCard);
  // Another device changed it: that shows, and this one doesn't replace it unseen.
  expect(show(answered({ id: "a2" })).type).toBe(AnsweredCard);
  expect(show(answered()).type).toBe(AnsweredCard);
  const asked = card({ state: "asked-back", answer: { ...answer, kind: "ask-back" } });
  (show(asked).props.onChange as () => void)();
  expect(show(asked).props.onDone).toBeDefined();
  // The agent replied meanwhile, and the user answers what it asks now.
  expect(show(card({ revision: 2, answer: { ...answer, kind: "ask-back" } })).props.onDone).toBeUndefined();
  expect(show(answered({ id: "a2" })).type).toBe(AnsweredCard);
});

describe("focus", () => {
  class Field { text = ""; at = 0; value = "After a we"; focus() { page.activeElement = this; } setSelectionRange(start: number) { this.at = start; } }
  class Box { constructor(private readonly within: () => unknown[] = () => []) {} focus() { page.activeElement = this; } contains(one: unknown) { return one === this || this.within().includes(one); } }
  const page: { activeElement: unknown } = { activeElement: null };
  /** Puts a card in the page, and returns what's in it and how to take it out again. */
  const mount = (component: () => ReactElement<Record<string, unknown>>) => {
    hooks.values.length = 0;
    const root = component();
    const [field, heading] = [new Field(), new Box()];
    const box = new Box(() => [field, heading]);
    const ref = (one: ReactElement<Record<string, unknown>> | undefined, to: unknown) => { if (one?.props.ref) (one.props.ref as { current: unknown }).current = to; };
    ref(root, box);
    ref(all(root).find((p) => p.type === Textarea), field);
    ref(all(root).find((p) => p.type === "h3"), heading);
    ref(all(root).find((p) => p.type === "button"), heading);
    const effects = [...hooks.effects];
    return { root, field, heading, box, show: () => { const stops = effects.map((run) => run()); return () => stops.forEach((stop) => stop?.()); } };
  };
  const row = (item = card()) => mount(() => call(QuestionRow, { item, actions: actions(), onOpen: () => {} }));
  const open = (item = card()) => mount(() => call(QuestionCard, { item, actions: actions() }));
  const closed = (item = answered()) => mount(() => call(AnsweredCard, { item, actions: actions(), onChange: () => {} }));
  beforeEach(() => { page.activeElement = null; vi.stubGlobal("document", page); vi.stubGlobal("HTMLTextAreaElement", Field); });

  it("goes on in the text, after what's written, when the card moves while the user writes", () => {
    const before = open();
    const remove = before.show();
    before.field.focus();
    const after = open();
    remove();
    after.show();
    expect(page.activeElement).toBe(after.field);
    expect(after.field.at).toBe("After a we".length);
  });

  it("goes to what became of a card once it's sent, and on to the next question", () => {
    const before = open();
    const remove = before.show();
    before.field.focus();
    const [sent, next] = [closed(), open(card({ id: "e" }))];
    remove();
    sent.show();
    expect(page.activeElement).toBe(sent.box);
    next.show();
    expect(page.activeElement).toBe(next.heading);
  });

  it("goes on to the next question though Safari left the pressed button without it, but not when the card went by itself", async () => {
    const body = { ...page, body: new Box() };
    vi.stubGlobal("document", body);
    const went = (sent: boolean) => {
      body.activeElement = body.body;
      const before = mount(() => call(QuestionCard, { item: choice("d"), actions: actions() }));
      const remove = before.show();
      if (sent) (before.root.props.onSubmit as () => void)();
      const next = mount(() => call(QuestionCard, { item: card({ id: "e" }), actions: actions() }));
      const focus = vi.spyOn(next.heading, "focus");
      remove();
      next.show();
      return focus.mock.calls.length;
    };
    expect([went(true), went(false)]).toEqual([1, 0]);
    await later();
  });

  it("goes to a card's row when it's closed, and to no other row when a card opens", () => {
    const before = open();
    const remove = before.show();
    before.heading.focus();
    const [closing, other] = [row(), row(card({ id: "e" }))];
    remove();
    other.show();
    closing.show();
    expect(page.activeElement).toBe(closing.heading);
    const opened = row(card({ id: "e" }));
    const take = opened.show();
    opened.heading.focus();
    const [back, next] = [row(), open(card({ id: "e" }))];
    take();
    back.show();
    next.show();
    expect(page.activeElement).toBe(next.heading);
  });

  it("stays where it is when it wasn't in the card that went, or the change is over", async () => {
    const remove = open().show();
    const composer = (page.activeElement = new Box());
    const after = open();
    remove();
    after.show();
    expect(page.activeElement).toBe(composer);
    const gone = open();
    const take = gone.show();
    gone.field.focus();
    take();
    await later();
    page.activeElement = composer;
    open().show();
    expect(page.activeElement).toBe(composer);
  });
});

describe("a list of questions", () => {
  const press = async (root: ReactElement<Record<string, unknown>>, label: string) => { (all(root).find((p) => p.props.children === label || String(p.props.children) === label)!.props.onClick as () => void)(); await later(); };
  const drafted = (id: string) => drafts.set(itemDraftKey(id), JSON.stringify({ revision: 1, picked: [], note: "hm", asking: false }));
  /** The user has version 1 open when the agent rewords it. */
  const reworded = (id: string) => { call(QuestionCard, { item: choice(id), actions: actions() }); hooks.values.length = 0; return choice(id, { revision: 2 }); };

  it("doesn't keep the next one with the second press of a double click", async () => {
    const keep = vi.fn(none);
    const now = vi.spyOn(performance, "now").mockReturnValue(-5000);
    const pressKeep = async (id: string) => { hooks.values.length = 0; await press(call(QuestionRow, { item: choice(id), actions: actions({ keep }), onOpen: () => {} }), "Keep"); };
    await pressKeep("d");
    now.mockReturnValue(-4700);
    await pressKeep("e");
    expect(keep.mock.calls).toEqual([[[choice("d")]]]);
    now.mockReturnValue(-4400);
    await pressKeep("e");
    expect(keep).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it("never keeps a choice the user started changing after the button was drawn", async () => {
    const keep = vi.fn(none);
    const button = call(KeepCheapOnes, { items: [choice("d"), choice("e"), choice("f")], actions: actions({ keep }) });
    drafted("e");
    (button.props.onClick as () => void)();
    await later();
    expect(keep.mock.calls).toEqual([[[choice("d"), choice("f")]]]);
  });

  it("keeps the cheap ones and nothing else: none that's costly, started, or changed since the user read it", async () => {
    const keep = vi.fn(none);
    drafted("f");
    const items = [choice("a"), choice("b"), choice("c", { stage: "soon" }), reworded("d"), choice("f"), card()];
    const button = call(KeepCheapOnes, { items, actions: actions({ keep }) });
    expect((button.props.children as unknown[]).join("")).toBe("Keep the 2 cheap ones");
    (button.props.onClick as () => void)();
    await later();
    expect(keep.mock.calls).toEqual([[[items[0], items[1]]]]);
  });

  it("keeps one choice from its line, unless it's a question, started, or changed since the user read it", async () => {
    const keep = vi.fn(none);
    const row = (item: CardItem) => { hooks.values.length = 0; return call(QuestionRow, { item, actions: actions({ keep }), onOpen: () => {} }); };
    const offered = (item: CardItem) => all(row(item)).some((p) => p.props.children === "Keep");
    await press(row(choice("a")), "Keep");
    expect(keep.mock.calls).toEqual([[[choice("a")]]]);
    drafted("f");
    expect([card(), choice("f"), reworded("d")].map(offered)).toEqual([false, false, false]);
    expect(renderToStaticMarkup(row(choice("d", { revision: 2 })))).toContain("Changed since you read it");
  });

  it("opens the next question once one is answered, and stays closed once the user closes it", () => {
    let picked: string | null = null;
    /** Renders until nothing changes, as React does. */
    const show = (ids: string[]) => {
      for (;;) {
        const before = picked;
        const open = call(() => useOpenCard(ids, [picked, (id) => { picked = id; }]) as unknown as ReactNode, {}) as unknown as string | null;
        hooks.effects.forEach((run) => run());
        if (picked === before) return open;
      }
    };
    expect(show(["1"])).toBe("1");
    expect(show(["1", "2", "3"])).toBe("1");
    picked = "2";
    expect(show(["1", "2", "3"])).toBe("2");
    expect(show(["1", "3"])).toBe("3");
    expect(show(["1"])).toBe("1");
    const onOpen = vi.fn((id: string) => { picked = id; });
    const opened = call(ListedItem, { item: card(), actions: actions(), open: true, onOpen });
    (opened.props.onClose as () => void)();
    expect(show(["1", "4"])).toBe("");
    const line = call(ListedItem, { item: card(), actions: actions(), open: false, onOpen });
    (line.props.onOpen as () => void)();
    expect(onOpen).toHaveBeenLastCalledWith("q");
  });
});

it("keeps the card that's open above the groups there, whatever arrives or becomes of it, and one opened in a group in it", () => {
  type One = { id: string; projectId: string; open?: boolean; changing?: boolean };
  const part = (items: One[], open?: string) => {
    for (;;) {
      const before = JSON.stringify(hooks.values);
      const now = call(() => useOpenItem("test", items, () => "web", (i) => i.open !== false, (i) => !!i.changing) as unknown as ReactNode, {}) as unknown as ReturnType<typeof useOpenItem<One>>;
      hooks.effects.forEach((run) => run());
      if (open !== undefined) now.setOpen(open);
      open = undefined;
      if (JSON.stringify(hooks.values) === before) return [now.listed.map((i) => i.id).join(""), now.open];
    }
  };
  const some = (ids: string, closed = "") => [...ids].map((id) => ({ id, projectId: "p", open: !closed.includes(id) }));
  expect(part(some("abcde"), "e")).toEqual(["abcde", "e"]);
  expect(part(some("xyzabcde"))).toEqual(["xyzae", "e"]);
  // Closing it leaves its line there.
  expect(part(some("xyzabcde"), "")).toEqual(["xyzae", ""]);
  expect(part(some("xyzabcde"), "e")).toEqual(["xyzae", "e"]);
  // Answered on another device: the next opens, and it still says so.
  expect(part(some("xyzabcde", "e"))).toEqual(["xyzae", "b"]);
  hooks.values.length = 0;
  expect(part(some("xyzabcd"), "d")).toEqual(["xyzab", "d"]);
  // An answer being changed isn't the open one.
  hooks.values.length = 0;
  const changing = (ids: string) => some(ids, "e").map((i) => ({ ...i, changing: i.id === "e" }));
  expect(part(changing("abcde"), "a")).toEqual(["abcde", "a"]);
  expect(part(changing("abcxyze"))).toEqual(["abcxe", "a"]);
});

it("opens a group once the open question is in it, and leaves it folded if the user folds it after", () => {
  const show = (startOpen: boolean) => {
    const button = () => all(call(Fold, { id: "group", title: "More in web", count: 2, startOpen, children: null })).find((p) => p.type === "button")!;
    button();
    hooks.effects.forEach((run) => run());
    return button();
  };
  expect(show(false).props["aria-expanded"]).toBe(false);
  expect(show(true).props["aria-expanded"]).toBe(true);
  (show(true).props.onClick as () => void)();
  expect(show(true).props["aria-expanded"]).toBe(false);
});

it("keeps an answer that's being changed among the closed ones, though it's from before the last look or was sent again elsewhere", () => {
  const cards = (closed: CardItem[]) => foldedCards({ waiting: [], decided: [], withAgent: [], held: [], closed }, 5).flatMap((f) => f.items.map((i) => i.state.is));
  const change = { ...answer, kind: "change" as const };
  const again = card({ state: "changing", answer: change });
  expect(cards([answered(), again])).toEqual([]);
  beingChanged.set("q", "a1");
  expect(cards([answered(), again])).toEqual(["answered", "changing"]);
});

it("shows a thread's cards under the call that asked, or at the end when that isn't in the chat", () => {
  const events: ThreadEvent[] = [
    { kind: "user", text: "go" },
    { kind: "reply", blocks: [{ type: "tool", id: "ask", name: "mcp__nimis__ask_user", input: {} }] },
    { kind: "tool-results", results: [{ toolId: "ask", text: JSON.stringify({ itemId: "q" }), isError: false }] },
    { kind: "reply", blocks: [{ type: "text", text: "Carrying on" }] },
  ];
  const noop = () => {};
  const chat = (items: ReturnType<typeof card>[]) => renderToStaticMarkup(createElement(Timeline, {
    threadId: "t", title: "Work", agent: "Claude", loaded: true, running: false, settingUp: false, compacting: false, readAloud: false, collapseToolCalls: "routine",
    events: events.map((event, i) => ({ threadId: "t", seq: i + 1, at: 1, event })), approvals: [], forks: [], forkSeqs: new Set([events.length]), loadOutput: async () => {},
    onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop, openAgent: null, onOpenAgent: noop, agentPanel: null, onReply: noop, asked: { items, actions: actions() },
  }));
  const under = chat([card()]);
  expect(under.indexOf("Hide it?")).toBeGreaterThan(0);
  expect(under.indexOf("Hide it?")).toBeLessThan(under.indexOf("Carrying on"));
  const elsewhere = { id: "other", toolUseId: null };
  const end = chat([card(elsewhere)]);
  expect(end.indexOf("Hide it?")).toBeGreaterThan(end.indexOf("Carrying on"));
  // One that's over has nothing to do at the end of the chat, but one that wasn't sent does.
  expect(chat([{ ...answered(), ...elsewhere }])).not.toContain("Hide it?");
  expect(chat([{ ...answered({ delivery: "unsent" }), ...elsewhere }])).toContain("Not sent.");
  events.push({ kind: "reply", blocks: [{ type: "text", text: "Some context." },
    { type: "text", text: "Hide it?", dashboardQuestionId: "q", optionalQuestions: [{ title: "Hide it?" }] }] });
  expect(chat([card()])).toContain("Some context.");
  expect(chat([card()])).toMatch(/Asked on the dashboard.*Fork from here/);
  expect(chat([])).toContain("Hide it?");
  expect(chat([card()]).match(/Hide it\?/g)).toHaveLength(1);
  expect(chat([card({ revision: 2, body: { ...saved.body, question: "Keep it?" } })])).toContain("Hide it?");
});

function timeline(events: ThreadEvent[]): string {
  const noop = () => {};
  return renderToStaticMarkup(createElement(Timeline, {
    threadId: "t", title: "Work", agent: "Claude", loaded: true, running: false, settingUp: false, compacting: false, readAloud: false, collapseToolCalls: "none",
    events: events.map((event, i) => ({ threadId: "t", seq: i + 1, at: 1, event })), approvals: [], forks: [], forkSeqs: new Set<number>(), loadOutput: async () => {},
    onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop, openAgent: null, onOpenAgent: noop, agentPanel: null, onReply: noop,
  }));
}

it("shows choices once in local read-only chats", () => {
  const html = timeline([{ kind: "reply", blocks: [{ type: "text", text: "Which?\n- Blue\n- Green\n\nWhy?", optionalQuestions: [{ title: "Which?", options: ["Blue", "Green"] }, { title: "Why?" }] }] }]);
  expect(html.match(/Which\?/g)).toHaveLength(1);
  expect(html.match(/data-quotable/g)).toHaveLength(1);
  // ScrollToMessage draws a ring on this child, so it needs a box of its own.
  expect(html).not.toMatch(/class="[^"]*\bcontents\b[^"]*" data-quotable/);
  expect(html).toMatch(/data-quotable="true".*Which\?.*Why\?/);
  expect(html).toContain("<li>Blue</li><li>Green</li>");
  const rejected = timeline([{ kind: "reply", blocks: [{ type: "text", text: "This question stayed in chat.", dashboardQuestionId: null, optionalQuestions: [{ title: "Which?" }] }] }]);
  expect(rejected.match(/data-quotable/g)).toHaveLength(1);
  expect(rejected).toMatch(/data-quotable="true".*This question stayed in chat\..*Which\?/);
});

it("still marks a call that the sleep mode older versions had allowed, and says so", () => {
  expect(timeline([
    { kind: "reply", blocks: [{ type: "tool", id: "a", name: "Bash", input: { command: "ls" } }] },
    { kind: "auto-answered", toolUseId: "a", allowed: true, asleep: true },
    { kind: "tool-results", results: [{ toolId: "a", text: "files", isError: false }] },
  ])).toMatch(/Sleep mode, since removed from Nimis, allowed it while you were away[\s\S]*Auto-approved/);
});

// The second is what a sub-agent's question got in the sleep mode older versions had.
it.each([answeredLater(["q"]), "The user is away and can't answer. Don't ask again."])("says a question was put off, not that it failed: %s", (text) => {
  const html = timeline([
    { kind: "reply", blocks: [{ type: "tool", id: "ask", name: "AskUserQuestion", input: { questions: [{ question: "Hide it?", header: "Hide", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false }] } }] },
    { kind: "tool-results", results: [{ toolId: "ask", text, isError: true }] },
  ]);
  expect(html).toContain("Put off");
  expect(html).not.toContain("Error");
});

it("puts a question off with what was picked in it", async () => {
  const input = { questions: [{ question: "Hide it?", header: "Hide", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false }] };
  const answerQuestionLater = vi.fn(async () => [saved]);
  vi.stubGlobal("window", { nimis: { answerQuestionLater } });
  (QuestionDrafts as unknown as { _currentValue: Map<string, unknown> })._currentValue.set("r", new Map([["Hide it?", { picked: ["No"], other: "" }]]));
  const form = () => call(QuestionForm, { request: { id: "r", threadId: "t", toolUseId: "ask", toolName: "AskUserQuestion", input } as unknown as ApprovalRequest, questions: input.questions, who: "Claude" });
  (all(form()).find((p) => p.props.children === "Answer later")!.props.onClick as () => void)();
  await later();
  expect(answerQuestionLater).toHaveBeenCalledExactlyOnceWith("r");
  expect(JSON.parse(drafts.get(itemDraftKey("q")))).toMatchObject({ picked: ["No"] });
});

it("offers Answer later only where the thread is this computer's and can wait", () => {
  const request = { id: "r", threadId: "t", toolUseId: "ask", toolName: "AskUserQuestion", input: { questions: [{ question: "Hide it?", header: "Hide", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false }] } } as ApprovalRequest;
  const form = (more: Partial<ApprovalRequest> = {}) => createElement(PendingApproval, { request: { ...request, ...more } });
  expect(renderToStaticMarkup(form())).toContain("Answer later");
  expect(renderToStaticMarkup(form({ agentId: "sub" }))).not.toContain("Answer later");
  const linked = renderToStaticMarkup(createElement(Owner.Provider, { value: { device: "Studio", trustId: "x" } }, form()));
  expect(linked).toContain("Submit");
  expect(linked).not.toContain("Answer later");
});
