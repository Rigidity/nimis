// A queued message's editor while its computer is slow to answer. The panel's state is kept between renders here, and its effects
// run. Those of the editor inside it don't, so what becomes of a file's copy when that closes isn't tested here.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DesktopAction, DesktopState } from "@shared/desktop";
import { PAIRED_CALLS, PAIRED_CALLS_FEATURE } from "@shared/pairedCalls";
import type { BackendEvent, NimisApi, ThreadQueue } from "@shared/types";
import { pairedSession, setPairedPeers, withPairedThreads } from "./pairedApi";
import { toast } from "sonner";
import { replyBlock } from "@shared/messageRefs";
import { drafts, replyDraftKey, threadDraftKey } from "./drafts";
import { pairedId, pairedPart } from "./pairedId";
import { QueuePanel } from "./QueuePanel";
import { queueEdits } from "./queueEdits";

const kept = vi.hoisted(() => ({ on: false, changed: false, at: 0, values: [] as unknown[], refs: [] as { current: unknown }[], refAt: 0, effects: [] as { run: () => unknown; deps?: unknown[]; due: boolean; clean?: unknown }[], effectAt: 0, buttons: {} as Record<string, () => void>, type: (_: string) => {}, paste: (_: File) => {} }));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));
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

vi.mock("@/components/ui/textarea", () => ({ Textarea: ({ value, onChange, onPaste }: { value: string; onChange: (e: unknown) => void; onPaste: (e: unknown) => void }) => {
  kept.paste = (file) => onPaste({ clipboardData: { files: [file] }, preventDefault() {} });
  kept.type = (text) => onChange({ target: { value: text, selectionStart: text.length } });
  return createElement("textarea", { value, readOnly: true });
} }));

const item = { id: "q", threadId: "t", text: "Later", attachments: [], createdAt: 1, position: 0, editor: null, sending: false };
const begin = () => void ([kept.on, kept.at, kept.refAt, kept.effectAt] = [true, 0, 0, 0]);
beforeEach(() => {
  vi.mocked(toast.info).mockClear();
  [kept.values, kept.refs, kept.effects] = [[], [], []];
});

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
  const there = { text: "Later", held: null as string | null, sent: false, starts: false, saves: [] as string[], attached: [] as string[], staged: [] as string[][], refuses: "", away: false, answersLate: 0, answerLost: false };
  let queue: ThreadQueue | null = null;
  const travel = () => new Promise((done) => setTimeout(done, (delays.push(delays.shift()!), delays.at(-1))));
  const nimis = {
    ...Object.fromEntries(Object.keys(PAIRED_CALLS).map((name) => [name, async () => ({})])),
    onEvent: () => () => {},
    desktop: async (action: DesktopAction) => {
      const { request } = action as unknown as { request: { kind: string; call?: string; args: [string, { editor: string; editing?: boolean; text?: string; attachments?: { kind: string; name: string }[] }] } };
      await travel();
      let answer: object = { outcome: { state: "done" } }, refused = "";
      if (request.kind === "read") answer = { events: [], conversation: { thread: { id: "t", status: "running", links: [] }, approvals: [], partial: null, turns: [], more: false, revision: "r", queue: { threadId: "t", paused: null, items: there.sent ? [] : [{ ...item, text: there.text, attachments: there.attached.map((name) => ({ kind: "file", name, path: `/there/${name}`, size: 1 })), editor: there.held }] }, page: { sideChat: null, browser: null, tasks: null, totals: null } } };
      else if (request.call === "startUpload") answer = { outcome: { state: "done", value: `up${++uploads}` } };
      else if (request.call === "updateQueuedMessage") {
        const { editor, editing, text, attachments } = request.args[1];
        if (there.sent) refused = "That message isn't queued any more; it may have been sent.";
        else if (text !== undefined && there.refuses) [refused, there.refuses] = [there.refuses, ""];
        else if (editing) there.held = editor;
        else if (text !== undefined && there.held !== null && there.held !== editor) refused = "This message is being edited in another window.";
        else if (there.held === null || there.held === editor) {
          there.held = null;
          if (text !== undefined) {
            there.saves.push((there.text = text));
            // One staged there is used up once it's attached, and one it has goes by its path.
            if (attachments) {
              there.staged.push(attachments.filter((file) => file.kind === "staged").map((file) => file.name));
              there.attached = attachments.map((file) => file.name);
            }
            there.sent = there.starts;
            await new Promise((done) => setTimeout(done, there.answersLate));
            if (there.answerLost) refused = "It may or may not have happened.";
          }
        }
      }
      await travel();
      if (refused) throw new Error(refused);
      // Nothing that comes over a connection is the same object twice.
      return structuredClone(answer);
    },
  };
  setPairedPeers([]);
  const on: Record<string, () => void> = {};
  let left = false, uploads = 0;
  const api = withPairedThreads(nimis as unknown as NimisApi);
  vi.stubGlobal("window", { addEventListener: (name: string, listener: () => void) => void (on[name] = listener), removeEventListener: (name: string) => void delete on[name], matchMedia: () => ({ matches: false }), clearTimeout, setTimeout, nimis: api });
  setPairedPeers([peer]);
  const Kept = () => {
    begin();
    const shown = QueuePanel({ threadId: ID, locked: there.away, load: { queue, missing: null }, codex: false, busy: true, canSend: true, onError } as never);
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
  const off = api.onEvent((event: BackendEvent) => {
    if (event.type !== "queue-updated" || left) return;
    queue = event.queue;
    render();
  });
  const close = pairedSession(ID).open();
  await vi.advanceTimersByTimeAsync(3000);
  queue ??= pairedSession(ID).get().conversation!.queue;
  return {
    there, onError, render, on,
    open: () => render().includes("<textarea"),
    pass: async (ms: number, step = 10) => {
      for (let at = 0; at < ms; at += step) {
        await vi.advanceTimersByTimeAsync(step);
        if (kept.changed && !left) render();
      }
    },
    press: (name: string) => {
      render();
      kept.buttons[name]?.();
      render();
    },
    leave: () => {
      left = true;
      kept.effects.forEach((effect) => (effect.clean as (() => void) | undefined)?.());
    },
    paste: async (name: string) => {
      render();
      kept.paste(new File(["x"], name));
      await vi.advanceTimersByTimeAsync(3000);
    },
    type: (text: string) => {
      render();
      kept.type(text);
      render();
    },
    end: async () => {
      off();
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

  it("closes on a quick Save, however late the message is seen held", async () => {
    const wrong: string[] = [];
    for (const way of [[10], [40], [150], [400]]) for (const trips of [0, 0.5, 1, 1.5, 2, 3]) {
      const { there, press, pass, type, open, end } = await linked(way);
      press("Edit");
      type("One");
      await pass(trips * way[0]! * 2);
      press("Save");
      await pass(6000, 50);
      if (there.held || open() || there.saves.join() !== "One") wrong.push(JSON.stringify({ way, trips, saves: there.saves, held: !!there.held, open: open() }));
      await end();
    }
    expect(wrong).toEqual([]);
  });

  it("keeps the text to save again, or for the message box, when it couldn't be saved", async () => {
    // Refused while the message waits on.
    const again = await linked([200]);
    again.there.refuses = "No room there.";
    again.press("Edit");
    again.type("One");
    again.press("Save");
    await again.pass(3000, 50);
    expect(again.onError.mock.calls.map(([e]) => (e as Error).message)).toEqual(["No room there."]);
    expect([again.there.saves, !!again.there.held, again.render().includes("One</textarea>")]).toEqual([[], true, true]);
    again.press("Save");
    await again.pass(3000, 50);
    expect([again.there.saves, again.there.held, again.open()]).toEqual([["One"], null, false]);
    await again.end();
    // The message goes before it's held, whether the text was saved, saved and gone on with, or only typed.
    for (const typed of [["One"], ["One", "One, two"], [null, "One"]]) {
      const { there, press, pass, type, open, onError, end } = await linked([600]);
      drafts.set(threadDraftKey(ID), "");
      vi.mocked(toast.info).mockClear();
      press("Edit");
      if (typed[0]) {
        type(typed[0]);
        press("Save");
      }
      if (typed[1]) type(typed[1]);
      there.sent = true;
      await pass(6000, 50);
      expect([there.saves, open(), drafts.get(threadDraftKey(ID))], `${typed}`).toEqual([[], false, typed.at(-1)]);
      expect([vi.mocked(toast.info).mock.calls.length, onError.mock.calls.length]).toEqual([1, 0]);
      await end();
    }
  });

  it("doesn't bring back an edit that arrived without an answer", async () => {
    const { there, press, pass, type, open, onError, end } = await linked([200]);
    drafts.set(threadDraftKey(ID), "");
    there.answerLost = true;
    there.answersLate = 3000;
    press("Edit");
    await pass(2500, 50);
    type("One");
    press("Save");
    await pass(8000, 50);
    expect([there.saves, open(), onError.mock.calls.length]).toEqual([["One"], false, 1]);
    there.sent = true;
    await pass(3000, 50);
    expect([drafts.get(threadDraftKey(ID)), vi.mocked(toast.info).mock.calls]).toEqual(["", []]);
    await end();
  });

  it("moves the message it replies to along with the text", async () => {
    const quote = replyBlock({ threadId: "x", seq: 3, title: "Login", author: "Claude", sent: "Tue", text: "It expires early." });
    const { there, press, pass, type, end } = await linked([200]);
    there.text = `${quote}\n\nWhy?`;
    await pass(3000, 50);
    press("Edit");
    type("Why now?");
    there.sent = true;
    await pass(4000, 50);
    expect([drafts.get(replyDraftKey(ID)), drafts.get(threadDraftKey(ID))]).toEqual([quote, "Why now?"]);
    await end();
  });

  it("says when another window takes the message over", async () => {
    const { there, press, pass, open, end } = await linked([200]);
    press("Edit");
    await pass(2500, 50);
    there.held = "another";
    await pass(3000, 50);
    expect([open(), there.held, vi.mocked(toast.info).mock.calls]).toEqual([false, "another", [["That message is being edited in another window now."]]]);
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
    for (const late of [0, 2000]) for (const newer of ["One, two", "One"]) {
      const { there, press, pass, type, open, onError, end } = await linked([400]);
      there.answersLate = late;
      drafts.set(threadDraftKey(ID), "Before");
      there.starts = true;
      press("Edit");
      type("One");
      press("Save");
      type(newer);
      await pass(7000, 50);
      expect([there.saves, open()]).toEqual([["One"], false]);
      expect(drafts.get(threadDraftKey(ID))).toBe(newer === "One" ? "Before" : "Before\nOne, two");
      expect(onError.mock.calls.length).toBeLessThan(2);
      await end();
    }
  });

  it("attaches a file once, however often it's saved with", async () => {
    for (const late of [0, 4000]) {
      const { there, press, pass, type, paste, end } = await linked([200]);
      there.answersLate = late;
      press("Edit");
      await pass(1500, 50);
      await paste("a.txt");
      press("Save");
      await pass(300, 50);
      type("Later, too");
      await pass(8000, 50);
      expect(there.attached).toEqual(["a.txt"]);
      await paste("b.txt");
      press("Save");
      await pass(8000, 50);
      expect([there.attached, there.staged, there.text]).toEqual([["a.txt", "b.txt"], [["a.txt"], ["b.txt"]], "Later, too"]);
      await end();
    }
  });

  it("lets go when the window closes, and says so when that has to wait for the computer to be back", async () => {
    const closing = await linked([200]);
    closing.press("Edit");
    await closing.pass(1500, 50);
    expect(closing.there.held).toBeTruthy();
    closing.on.beforeunload!();
    await closing.pass(1500, 50);
    expect(closing.there.held).toBeNull();
    await closing.end();
    const { there, press, pass, render, onError, end } = await linked([200]);
    press("Edit");
    await pass(1500, 50);
    there.away = true;
    setPairedPeers([{ ...peer, online: false }]);
    expect(render()).toContain("You can save once Studio is back.");
    press("Cancel");
    await pass(1500, 50);
    expect([vi.mocked(toast.info).mock.calls, onError.mock.calls, !!there.held]).toEqual([[["Studio will let this message go once it's back in contact."]], [], true]);
    there.away = false;
    setPairedPeers([peer]);
    await pass(8000, 50);
    expect(there.held).toBeNull();
    await end();
  });

  it("takes a save back on Cancel until it's on its way", async () => {
    for (const [cancelAt, saves, told] of [[100, [], []], [1200, ["One"], [["Your change was already on its way, so it may still be saved."]]]] as const) {
      const { there, press, pass, type, open, end } = await linked([400]);
      press("Edit");
      type("One");
      press("Save");
      await pass(cancelAt, 50);
      press("Cancel");
      await pass(4000, 50);
      expect([there.saves, there.held, open()], `${cancelAt}`).toEqual([saves, null, false]);
      expect(vi.mocked(toast.info).mock.calls).toEqual(told);
      vi.mocked(toast.info).mockClear();
      await end();
    }
  });

  it("doesn't attach a file again when it's saved twice in quick succession", async () => {
    const { there, press, pass, type, paste, render, end } = await linked([400]);
    press("Edit");
    await paste("a.txt");
    press("Save");
    type("Later, too");
    // The save is answered, but the message isn't seen held again yet.
    while (render().includes("Saving on")) await pass(20);
    press("Save");
    await pass(6000, 50);
    expect([there.saves, there.staged, there.attached]).toEqual([["Later", "Later, too"], [["a.txt"]], ["a.txt"]]);
    await end();
  });

  it("leaves other unsaved edits alone when a save is refused after the thread was left", async () => {
    const { there, press, type, leave, end } = await linked([400]);
    const other = { ...item, id: pairedPart(ID, "new"), threadId: ID } as never;
    press("Edit");
    type("One");
    press("Save");
    leave();
    there.sent = true;
    queueEdits.keep(other, { quote: "", text: "Queued since", plainNames: [] });
    await vi.advanceTimersByTimeAsync(6000);
    expect(queueEdits.find(other)?.text).toBe("Queued since");
    // The refused one is there for the message box when the thread is opened again.
    expect(queueEdits.prune(ID, [pairedPart(ID, "new")])).toMatchObject([{ message: { text: "One" } }]);
    await end();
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
