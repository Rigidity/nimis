// A queued message's editor while its computer is slow to answer. State is kept between renders here, and effects run.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DesktopAction, DesktopState } from "@shared/desktop";
import { PAIRED_CALLS, PAIRED_CALLS_FEATURE } from "@shared/pairedCalls";
import type { BackendEvent, NimisApi, ThreadQueue } from "@shared/types";
import { pairedSession, setPairedPeers, withPairedThreads } from "./pairedApi";
import { drafts, threadDraftKey } from "./drafts";
import { pairedId, pairedPart } from "./pairedId";
import { QueuePanel } from "./QueuePanel";
import { queueEdits } from "./queueEdits";

const kept = vi.hoisted(() => ({ on: false, changed: false, at: 0, values: [] as unknown[], refs: [] as { current: unknown }[], refAt: 0, effects: [] as { run: () => unknown; deps?: unknown[]; due: boolean; clean?: unknown }[], effectAt: 0, buttons: {} as Record<string, () => void>, type: (_: string) => {} }));
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    useState: (first: unknown) => {
      if (!kept.on) return real.useState(first);
      const i = kept.at++;
      if (!(i in kept.values)) kept.values[i] = typeof first === "function" ? (first as () => unknown)() : first;
      return [kept.values[i], (next: unknown) => {
        const value = typeof next === "function" ? (next as (old: unknown) => unknown)(kept.values[i]) : next;
        kept.changed ||= !Object.is(value, kept.values[i]);
        kept.values[i] = value;
      }];
    },
    useEffect: (run: () => unknown, deps?: unknown[]) => {
      if (!kept.on) return real.useEffect(run as () => void, deps);
      const i = kept.effectAt++, old = kept.effects[i];
      kept.effects[i] = { run, deps, clean: old?.clean, due: !!old?.due || !old?.deps || !deps || deps.some((d, n) => !Object.is(d, old.deps![n])) };
    },
    useRef: (first: unknown) => (kept.on ? (kept.refs[kept.refAt++] ??= { current: first }) : real.useRef(first)),
  };
});
vi.mock("@/components/ui/button", () => ({ Button: (props: { "aria-label"?: string; children?: unknown; disabled?: boolean; onClick: () => void }) => {
  if (!props.disabled) kept.buttons[props["aria-label"] ?? String(props.children)] = props.onClick;
  return null;
} }));

vi.mock("@/components/ui/textarea", () => ({ Textarea: ({ value, onChange }: { value: string; onChange: (e: unknown) => void }) => {
  kept.type = (text) => onChange({ target: { value: text, selectionStart: text.length } });
  return createElement("textarea", { value, readOnly: true });
} }));

const item = { id: "q", threadId: "t", text: "Later", attachments: [], createdAt: 1, position: 0, editor: null, sending: false };
const begin = () => void ([kept.on, kept.at, kept.refAt, kept.effectAt] = [true, 0, 0, 0]);
beforeEach(() => void ([kept.values, kept.refs, kept.effects] = [[], [], []]));

it("uses the same state whether or not anything is queued, as React needs", () => {
  const uses = (queue: object | null) => {
    const Counted = () => {
      begin();
      const shown = QueuePanel({ threadId: "t", load: { queue, missing: null }, codex: false, busy: true, canSend: true, onError() {} } as never);
      kept.on = false;
      return shown;
    };
    renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Counted)));
    return [kept.at, kept.refAt, kept.effectAt];
  };
  const none = uses(null);
  expect(none[0]).toBeGreaterThan(0);
  expect(uses({ threadId: "t", paused: null, items: [] })).toEqual(none);
  expect(uses({ threadId: "t", paused: null, items: [item] })).toEqual(none);
});

it("keeps the editor that was opened last when an earlier opening fails late", async () => {
  const openings: ((failed: Error) => void)[] = [], onError = vi.fn();
  vi.stubGlobal("window", { clearTimeout, setTimeout, nimis: { updateQueuedMessage: (_: string, { editing }: { editing: boolean }) => (editing ? new Promise((_done, fail) => openings.push(fail)) : Promise.resolve()) } });
  const Kept = () => {
    begin();
    const shown = QueuePanel({ threadId: "t", load: { queue: { threadId: "t", paused: null, items: [item] }, missing: null }, codex: false, busy: true, canSend: true, onError } as never);
    kept.on = false;
    return shown;
  };
  const render = () => {
    kept.buttons = {};
    return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Kept)));
  };
  const press = (name: string) => {
    render();
    expect(kept.buttons).toHaveProperty(name);
    kept.buttons[name]!();
  };
  press("Edit");
  expect(render()).toContain("<textarea");
  press("Cancel");
  press("Edit");
  openings[0]!(new Error("The other computer didn't get this."));
  await new Promise((done) => setTimeout(done));
  expect(render()).toContain("<textarea");
  expect(onError).not.toHaveBeenCalled();
  openings[1]!(new Error("Nor this."));
  await new Promise((done) => setTimeout(done));
  expect(render()).not.toContain("<textarea");
  expect(onError).toHaveBeenCalledTimes(1);
  // Nor does one that was cancelled complain.
  press("Edit");
  press("Cancel");
  openings[2]!(new Error("Nor that."));
  await new Promise((done) => setTimeout(done));
  expect(onError).toHaveBeenCalledTimes(1);
});

const ID = pairedId("trust", "t"), Q = pairedPart(ID, "q");
const peer = { trustId: "trust", device: "d", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE], directory: { grant: "g", control: true, projects: [], threads: [{ id: "t" }], tasks: {} } } as unknown as DesktopState;
/** The real panel, calls and conversation of a linked thread. Each request and answer takes the next of `way` ms, over and over. */
async function linked(way: number[]) {
  [kept.values, kept.refs, kept.effects] = [[], [], []];
  const delays = [...way], onError = vi.fn();
  /** What its computer has: the message, or none once it was sent. */
  const there = { text: "Later", held: null as string | null, sent: false, starts: false, saves: [] as string[], answersLate: 0 };
  let queue: ThreadQueue | null = null;
  const travel = () => new Promise((done) => setTimeout(done, (delays.push(delays.shift()!), delays.at(-1))));
  const nimis = {
    ...Object.fromEntries(Object.keys(PAIRED_CALLS).map((name) => [name, async () => ({})])),
    onEvent: () => () => {},
    desktop: async (action: DesktopAction) => {
      const { request } = action as unknown as { request: { kind: string; args: [string, { editor: string; editing?: boolean; text?: string }] } };
      await travel();
      let answer: object = { outcome: { state: "done" } }, refused = "";
      if (request.kind === "read") answer = { events: [], conversation: { thread: { id: "t", status: "running", links: [] }, approvals: [], partial: null, turns: [], more: false, revision: "r", queue: { threadId: "t", paused: null, items: there.sent ? [] : [{ ...item, text: there.text, editor: there.held }] }, page: { sideChat: null, browser: null, tasks: null, totals: null } } };
      else {
        const { editor, editing, text } = request.args[1];
        if (there.sent) refused = "That message isn't queued any more; it may have been sent.";
        else if (editing) there.held = editor;
        else if (there.held === null || there.held === editor) {
          there.held = null;
          if (text !== undefined) {
            there.saves.push((there.text = text));
            there.sent = there.starts;
            await new Promise((done) => setTimeout(done, there.answersLate));
          }
        }
      }
      await travel();
      if (refused) throw new Error(refused);
      return answer;
    },
  };
  setPairedPeers([]);
  const api = withPairedThreads(nimis as unknown as NimisApi);
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {}, clearTimeout, setTimeout, nimis: api });
  setPairedPeers([peer]);
  const Kept = () => {
    begin();
    const shown = QueuePanel({ threadId: ID, load: { queue, missing: null }, codex: false, busy: true, canSend: true, onError } as never);
    kept.on = false;
    return shown;
  };
  /** Renders until its effects change nothing more. */
  const render = (): string => {
    kept.buttons = {};
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Kept)));
    kept.changed = false;
    for (const effect of kept.effects.filter((e) => e.due)) {
      effect.due = false;
      (effect.clean as (() => void) | undefined)?.();
      effect.clean = effect.run();
    }
    return kept.changed ? render() : html;
  };
  api.onEvent((event: BackendEvent) => {
    if (event.type !== "queue-updated") return;
    queue = event.queue;
    render();
  });
  const close = pairedSession(ID).open();
  await vi.advanceTimersByTimeAsync(3000);
  queue ??= pairedSession(ID).get().conversation!.queue;
  return {
    there, onError, render,
    open: () => render().includes("<textarea"),
    pass: async (ms: number, step = 10) => {
      for (let at = 0; at < ms; at += step) {
        await vi.advanceTimersByTimeAsync(step);
        if (kept.changed) render();
      }
    },
    press: (name: string) => {
      render();
      kept.buttons[name]?.();
      render();
    },
    leave: () => kept.effects.forEach((effect) => (effect.clean as (() => void) | undefined)?.()),
    type: (text: string) => {
      render();
      kept.type(text);
      render();
    },
    end: async () => {
      close();
      setPairedPeers([]);
      await vi.advanceTimersByTimeAsync(3000);
    },
  };
}

describe("on a slow linked computer", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    drafts.discardThread(ID);
    vi.useRealTimers();
  });

  it("keeps the editor open, and its message held, when it's opened again while the computer's news is older", async () => {
    const wrong: string[] = [];
    // Even delays, then ones where a read overtakes a change or the other way round.
    for (const way of [[75], [200], [400], [20, 300, 60], [300, 20, 20, 150, 40]]) for (const cancelAt of [100, 260, 420]) for (const againAfter of [20, 90, 200, 450]) {
      const { there, press, pass, open, end } = await linked(way);
      press("Edit");
      await pass(cancelAt);
      press("Cancel");
      await pass(againAfter);
      press("Edit");
      await pass(4000, 50);
      // News that's much too late can still close it, but never leaves the message held for no one.
      if (!!there.held !== open() || (way.length === 1 && !open())) wrong.push(JSON.stringify({ way, cancelAt, againAfter, held: !!there.held, open: open() }));
      await end();
    }
    expect(wrong).toEqual([]);
  });

  it("says what it's waiting for, and saves once", async () => {
    const { there, press, pass, type, render, open, end } = await linked([400]);
    press("Edit");
    expect(render()).toContain("Asking Studio to hold it…");
    type("Later, please");
    press("Save");
    expect(render()).toContain("Saving on Studio…");
    press("Save");
    await pass(3000, 50);
    expect([there.saves, there.held, open()]).toEqual([["Later, please"], null, false]);
    press("Edit");
    await pass(1500, 50);
    expect(render()).toContain("Held until you save or cancel.");
    await end();
  });

  it("goes on with what's typed after Save", async () => {
    for (const typedAt of [100, 900, 1500]) {
      const { there, press, pass, type, render, open, end } = await linked([400]);
      press("Edit");
      type("One");
      press("Save");
      await pass(typedAt, 50);
      type("One, two");
      await pass(4000, 50);
      expect([there.saves, !!there.held, open()], `${typedAt}`).toEqual([["One"], true, true]);
      expect(render()).toContain("One, two</textarea>");
      press("Save");
      await pass(3000, 50);
      expect([there.saves, there.held, open()]).toEqual([["One", "One, two"], null, false]);
      await end();
    }
  });

  it("goes on with what's typed after Save when the message is seen let go before the save's answer", async () => {
    const { there, press, pass, type, render, open, end } = await linked([50]);
    there.answersLate = 4000;
    press("Edit");
    await pass(2500, 50);
    type("One");
    press("Save");
    await pass(300, 50);
    type("One, two");
    await pass(3000, 50);
    expect([there.held, open()]).toEqual([null, true]);
    await pass(4000, 50);
    expect([there.saves, !!there.held]).toEqual([["One"], true]);
    expect(render()).toContain("One, two</textarea>");
    await end();
  });

  it("puts what was typed after Save in the message box when the message has gone without it", async () => {
    for (const newer of ["One, two", "One"]) {
      const { there, press, pass, type, open, onError, end } = await linked([400]);
      drafts.set(threadDraftKey(ID), "Before");
      there.starts = true;
      press("Edit");
      type("One");
      press("Save");
      type(newer);
      await pass(5000, 50);
      expect([there.saves, open()]).toEqual([["One"], false]);
      expect(drafts.get(threadDraftKey(ID))).toBe(newer === "One" ? "Before" : "Before\nOne, two");
      expect(onError.mock.calls.length).toBeLessThan(2);
      await end();
    }
  });

  it("takes a save back on Cancel until it's on its way", async () => {
    for (const [cancelAt, saves] of [[100, []], [1200, ["One"]]] as const) {
      const { there, press, pass, type, open, end } = await linked([400]);
      press("Edit");
      type("One");
      press("Save");
      await pass(cancelAt, 50);
      press("Cancel");
      await pass(4000, 50);
      expect([there.saves, there.held, open()], `${cancelAt}`).toEqual([saves, null, false]);
      await end();
    }
  });

  it("still saves when the thread is left meanwhile, and keeps what was typed since for coming back", async () => {
    for (const newer of ["One", "One, two"]) {
      const { there, press, pass, type, leave, end } = await linked([400]);
      press("Edit");
      type("One");
      press("Save");
      type(newer);
      leave();
      await vi.advanceTimersByTimeAsync(6000);
      expect([there.saves, there.held]).toEqual([["One"], null]);
      expect(queueEdits.find({ ...item, id: Q, threadId: ID, text: "One" } as never)?.text).toBe(newer === "One" ? undefined : newer);
      await end();
    }
  });
});
