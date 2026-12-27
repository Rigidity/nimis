import type { DashboardAnswer, QuestionItem } from "@shared/dashboard";
import { joinReply, replyBlock } from "@shared/messageRefs";
import type { ApprovalRequest, ThreadEvent } from "@shared/types";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beingChanged, type CardItem, toCard, versionsRead } from "./cardAnswer";
import { drafts, itemDraftKey } from "./drafts";
import { answeredCards, SavedQuestion, toggled, useOpenItem } from "./dashboard/Questions";
import { Items } from "./dashboard/parts";
import { showError } from "./errors";
import { AnsweredCard, type CardActions, ItemCard, QuestionCard, useOpenCard } from "./QuestionCard";
import { QuestionForm } from "./Question";
import { ReplyField } from "./ReplyField";
import { NotRead, Timeline } from "./Timeline";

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
      return [hooks.values[i], (value: unknown) => { hooks.values[i] = typeof value === "function" ? value(hooks.values[i]) : value; }];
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
  stage: null, outdated: null, unconfirmed: false, answer: null, closed: null, createdAt: 1, updatedAt: 1,
};
const answer: DashboardAnswer = { id: "a1", itemId: "q", revision: 1, kind: "answer", choice: "Yes", note: "", device: null, client: "me", replaces: null, at: 1, delivery: "sent", problem: null, messageId: null };
const card = (more: Partial<QuestionItem> = {}) => toCard({ ...saved, ...more }, { client: "me", paired: false });
const answered = (more: Partial<DashboardAnswer> = {}) => card({ state: "closed", closed: { at: 2, reason: "answered", note: null }, answer: { ...answer, ...more } });
const none = async () => true;
const decidedBody = { ...saved.body, decided: { costNow: "One turn.", costLater: null, until: "never" as const, reached: null, step: null, reliedOnBy: [], instructed: false } };
/** A choice made for now. */
const choice = (id: string, more: Partial<QuestionItem> = {}) => card({ id, stage: "cheap", body: decidedBody, ...more });
const later = () => new Promise((r) => setTimeout(r));
const actions = (more: Partial<CardActions> = {}): CardActions => ({ answer: none, resend: none, start: none, reopen: none, dismiss: none, ...more });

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
    const form = call(QuestionCard, { item, actions: actions(more), who: "Claude", onDone });
    const parts = all(form);
    return {
      type: (value: string) => (parts.find((p) => p.type === ReplyField)!.props.onChange as (value: string) => void)(value),
      press: (label: string) => (parts.find((p) => p.props.children === label)!.props.onClick as () => void)(),
      pick: (labels: string[]) => (parts.find((p) => typeof p.props.onPick === "function")!.props.onPick as (l: string[]) => void)(labels),
      busy: parts.find((p) => p.type === ReplyField)!.props.busy,
      picksDisabled: parts.find((p) => typeof p.props.onPick === "function")!.props.disabled,
      picked: parts.find((p) => typeof p.props.onPick === "function")!.props.picked,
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

  it("keeps edits made after reopening a card while its earlier reply is in flight", async () => {
    let sent!: () => void;
    const answer = () => new Promise<boolean>((resolve) => { sent = () => resolve(true); });
    show().type("How long?");
    await show(card(), { answer }).submit();
    hooks.values.length = 0; // Collapse and reopen the row.
    const updated = card({ revision: 2 });
    show(updated).press("I’ve read it");
    show(updated).type("After a week");
    sent();
    await later();
    expect(typed()).toBe("After a week");
    expect(versionsRead.get("q")).toBe(2);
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
    expect(renderToStaticMarkup(createElement(SavedQuestion, { item, actions: actions(), open: false, onToggle: () => {} }))).not.toContain("Changed since");
  });

  it("doesn't send twice", async () => {
    show().type("What do hosts see?");
    let done!: () => void;
    const slow = vi.fn(() => new Promise<boolean>((r) => { done = () => r(true); }));
    const form = show(card(), { answer: slow });
    void form.submit();
    await form.submit();
    expect(slow).toHaveBeenCalledOnce();
    // What's typed or picked now would go with the draft once it's sent.
    expect(show()).toMatchObject({ busy: true, picksDisabled: true });
    done();
    await later();
  });

  it("never keeps a choice made for now on words alone", async () => {
    const send = vi.fn(none);
    expect(show(choice("d")).picked).toEqual([]);
    show(choice("d")).type("Why this one?");
    await show(choice("d"), { answer: send }).submit();
    expect(send).toHaveBeenCalledWith(choice("d"), { choice: null, note: "Why this one?" }, undefined);
  });

  it("forgets what was picked or typed only when asked to", () => {
    show().pick(["No"]);
    show().type("After a week");
    // Pressing the choice again clears it, and leaves the words.
    const options = all(call(QuestionCard, { item: card(), actions: actions(), who: "Claude" })).find((p) => typeof p.props.onPick === "function")!;
    hooks.values.length = 0;
    const radios = all(call(options.type as (props: object) => ReactNode, options.props)).filter((p) => p.props.value && "onClick" in p.props);
    expect(radios.map((p) => !!p.props.onClick)).toEqual([false, true]);
    (radios[1].props.onClick as () => void)();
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

  it("shows the reply to what was written as new, not as something changed under the user", async () => {
    show().type("What do hosts see?");
    await show(card(), { answer: none }).submit();
    hooks.values.length = 0;
    expect(show(card({ revision: 2, body: { ...saved.body, reply: "The same." }, answer: { ...answer, choice: null, note: "What do hosts see?" } })).notice).toBe(false);
  });

  it("adds and takes away picks where several can be picked, and sends them in the order listed", async () => {
    const send = vi.fn(none);
    const item = card({ body: { ...saved.body, multiSelect: true } });
    const tick = (i: number, on: boolean) => {
      const options = all(call(QuestionCard, { item, actions: actions(), who: "Claude" })).find((p) => typeof p.props.onPick === "function")!;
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

  it("names the answer it changes", async () => {
    const send = vi.fn(none);
    drafts.set(itemDraftKey("q"), JSON.stringify({ revision: 1, picked: ["No"], note: "" }));
    await show(answered(), { answer: send }, () => {}).submit();
    expect(send).toHaveBeenCalledWith(answered(), { choice: "No", note: "" }, "a1");
  });
});

it("does what each button of an answered card says", async () => {
  const unsent = answered({ delivery: "unsent" });
  const chat = card({ state: "closed", closed: { at: 2, reason: "chat", note: "yes" } });
  const settled = card({ state: "closed", closed: { at: 2, reason: "settled", note: null } });
  const unconfirmed = card({ state: "changing", unconfirmed: true, answer: { ...answer, kind: "change" } });
  const does: [string, ReturnType<typeof card>, keyof CardActions, unknown[]][] = [
    ["Send", unsent, "resend", [unsent]], ["Start a thread for this", unsent, "start", [unsent]], ["Undo", chat, "reopen", [chat]],
    ["Bring back", settled, "reopen", [settled]], ["Put away", unconfirmed, "dismiss", [unconfirmed]], ["Put away", unsent, "dismiss", [unsent]],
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
  const show = (item: ReturnType<typeof card>) => { const shown = call(ItemCard, { item, actions: actions(), who: "Claude" }); hooks.effects.forEach((run) => run()); return shown; };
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
    (all(root).find((p) => p.type === ReplyField)?.props.field as { current: unknown } | undefined ?? { current: null }).current = field;
    ref(all(root).find((p) => p.type === "h3"), heading);
    ref(all(root).find((p) => p.type === "button"), heading);
    const effects = [...hooks.effects];
    return { root, field, heading, box, show: () => { const stops = effects.map((run) => run()); return () => stops.forEach((stop) => stop?.()); } };
  };
  const open = (item = card()) => mount(() => call(QuestionCard, { item, actions: actions(), who: "Claude" }));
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
      drafts.set(itemDraftKey("d"), JSON.stringify({ revision: 1, picked: ["Yes"], note: "" }));
      const before = mount(() => call(QuestionCard, { item: choice("d"), actions: actions(), who: "Claude" }));
      const remove = before.show();
      if (sent) (before.root.props.onSubmit as () => void)();
      const next = mount(() => call(QuestionCard, { item: card({ id: "e" }), actions: actions(), who: "Claude" }));
      const focus = vi.spyOn(next.heading, "focus");
      remove();
      next.show();
      return focus.mock.calls.length;
    };
    expect([went(true), went(false)]).toEqual([1, 0]);
    await later();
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
  /** The user has version 1 open when the agent rewords it. */
  const reworded = (id: string) => { call(QuestionCard, { item: choice(id), actions: actions(), who: "Claude" }); hooks.values.length = 0; return choice(id, { revision: 2 }); };

  it("says in its line that a choice changed since the user read it", () => {
    const line = (item: CardItem) => renderToStaticMarkup(createElement(SavedQuestion, { item, actions: actions(), open: false, onToggle: () => {} }));
    expect(line(reworded("d"))).toContain("Changed since you read it");
    expect(line(choice("e"))).not.toContain("Changed since you read it");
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
    const line = (item: CardItem) => toggled(item, picked, (id) => { picked = id; }, other, (id) => { other = id; });
    let other: string | undefined;
    picked = "q";
    expect(line(card()).open).toBe(true);
    line(card()).onToggle();
    expect(show(["1", "4"])).toBe("");
    line(card()).onToggle();
    expect(picked).toBe("q");
    // One that's been answered opens for its details, not as the open question.
    line(answered()).onToggle();
    expect([other, line(answered()).open]).toEqual(["q", true]);
  });
});

it("closes the open question for the details of anything else, and the other way round", () => {
  type One = { id: string };
  const both = () => call(() => useOpenItem("other", [{ id: "a" }, { id: "b" }], () => true) as unknown as ReactNode, {}) as unknown as ReturnType<typeof useOpenItem<One>>;
  both().setOther("x");
  expect([both().open, both().other]).toEqual(["", "x"]);
  both().setOpen("b");
  expect([both().open, both().other]).toEqual(["b", undefined]);
});

it("shows the rest once what's being read is among them, and hides them again if the user does after", () => {
  const show = (reading: boolean) => {
    const button = () => all(call(Items, { id: "items", listed: [{ id: "a" }], rest: [{ id: "b" }], open: reading ? "b" : null, children: () => null })).find((p) => p.type === "button")!;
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
  const cards = (closed: CardItem[]) => answeredCards({ withAgent: [], closed }, 5).map((i) => i.state.is);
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
  // To be read once, though the choices are named after it too.
  expect(chat([card()]).match(/>Hide it\?/g)).toHaveLength(1);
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
it.each(["The user will answer this later, from the dashboard. Recorded, not answered (item q).", "The user is away and can't answer. Don't ask again."])("says a question was put off, not that it failed: %s", (text) => {
  const html = timeline([
    { kind: "reply", blocks: [{ type: "tool", id: "ask", name: "AskUserQuestion", input: { questions: [{ question: "Hide it?", header: "Hide", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false }] } }] },
    { kind: "tool-results", results: [{ toolId: "ask", text, isError: true }] },
  ]);
  expect(html).toContain("Put off");
  expect(html).not.toContain("Error");
});

it("answers a question that stops the thread with a choice, words or both, from one field", async () => {
  const options = [{ label: "Yes", description: "" }, { label: "No", description: "" }];
  const one = [{ question: "Hide it?", header: "Hide", options, multiSelect: false }];
  const answerQuestion = vi.fn(async () => {});
  vi.stubGlobal("window", { nimis: { answerQuestion } });
  const form = (id: string, questions = one) => all(call(QuestionForm, { request: { id, threadId: "t", toolUseId: "ask", toolName: "AskUserQuestion", input: { questions } } as unknown as ApprovalRequest, questions, who: "Claude" }));
  const field = (id: string, questions = one) => form(id, questions).find((p) => p.type === ReplyField)!.props as { ready: boolean; onChange: (v: string) => void; onSend: () => void };
  const pick = (id: string, at: number, label: string, questions = one) => (form(id, questions).filter((p) => p.props.onValueChange)[at].props.onValueChange as (l: string) => void)(label);
  const sent = async (id: string, questions = one) => { field(id, questions).onSend(); await later(); hooks.values.length = 0; return (answerQuestion.mock.calls.at(-1) as unknown[])[1]; };
  expect(field("a").ready).toBe(false);
  field("a").onChange("Ask me later");
  expect(await sent("a")).toEqual({ "Hide it?": "Ask me later" });
  pick("b", 0, "No");
  expect(field("b").ready).toBe(true);
  field("b").onChange("for hosts");
  expect(await sent("b")).toEqual({ "Hide it?": "No — for hosts" });
  // Of several questions, words answer those left.
  const two = [...one, { ...one[0], question: "Tell them?" }];
  pick("c", 0, "Yes", two);
  expect(field("c", two).ready).toBe(false);
  field("c", two).onChange("Only hosts");
  expect(await sent("c", two)).toEqual({ "Hide it?": "Yes", "Tell them?": "Only hosts" });
});

it("sends with Enter from the one field, but not while a character is composed or there's nothing to send", () => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  const onSend = vi.fn();
  const press = (more: object = {}, event: object = {}) => {
    const parts = all(call(ReplyField, { label: "Reply", placeholder: "", value: "Hi", onChange: () => {}, onSend, ready: true, busy: false, ...more }));
    (parts.find((p) => p.props.onKeyDown)!.props.onKeyDown as (e: unknown) => void)({ key: "Enter", preventDefault: () => {}, nativeEvent: { isComposing: false }, ...event });
    return onSend.mock.calls.length;
  };
  expect(press({ ready: false })).toBe(0);
  expect(press({ busy: true })).toBe(0);
  expect(press({}, { nativeEvent: { isComposing: true } })).toBe(0);
  expect(press({}, { nativeEvent: { shiftKey: true } })).toBe(0);
  expect(press()).toBe(1);
});
