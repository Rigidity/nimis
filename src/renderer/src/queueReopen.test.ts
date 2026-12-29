// Opening a queued message's editor again before the first opening or closing was answered. State is kept between renders here, and effects run.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DesktopAction, DesktopState } from "@shared/desktop";
import { PAIRED_CALLS, PAIRED_CALLS_FEATURE } from "@shared/pairedCalls";
import type { BackendEvent, NimisApi, ThreadQueue } from "@shared/types";
import { pairedSession, setPairedPeers, withPairedThreads } from "./pairedApi";
import { pairedId } from "./pairedId";
import { QueuePanel } from "./QueuePanel";

const kept = vi.hoisted(() => ({ on: false, changed: false, at: 0, values: [] as unknown[], refs: [] as { current: unknown }[], refAt: 0, effects: [] as { run: () => unknown; deps?: unknown[]; due: boolean }[], effectAt: 0, buttons: {} as Record<string, () => void> }));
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
      kept.effects[i] = { run, deps, due: !!old?.due || !old?.deps || !deps || deps.some((d, n) => !Object.is(d, old.deps![n])) };
    },
    useRef: (first: unknown) => (kept.on ? (kept.refs[kept.refAt++] ??= { current: first }) : real.useRef(first)),
  };
});
vi.mock("@/components/ui/button", () => ({ Button: (props: { "aria-label"?: string; children?: unknown; onClick: () => void }) => {
  kept.buttons[props["aria-label"] ?? String(props.children)] = props.onClick;
  return null;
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

it("keeps the editor open, and its message held, when it's opened again while a slow linked computer's news is older", async () => {
  vi.useFakeTimers();
  try {
    const ID = pairedId("trust", "t");
    const peer = { trustId: "trust", device: "d", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE], directory: { grant: "g", control: true, projects: [], threads: [{ id: "t" }], tasks: {} } } as unknown as DesktopState;
    let held: string | null, delays: number[], queue: ThreadQueue | null;
    const there = {
      ...Object.fromEntries(Object.keys(PAIRED_CALLS).map((name) => [name, async () => ({})])),
      onEvent: () => () => {},
      desktop: async (action: DesktopAction) => {
        const { request } = action as unknown as { request: { kind: string; args: [string, { editor: string; editing?: boolean }] } };
        const travel = () => new Promise((done) => setTimeout(done, (delays.push(delays.shift()!), delays.at(-1))));
        await travel();
        let answer: object = { outcome: { state: "done" } };
        if (request.kind === "read") answer = { events: [], conversation: { thread: { id: "t", status: "running", links: [] }, approvals: [], partial: null, turns: [], more: false, revision: "r", queue: { threadId: "t", paused: null, items: [{ ...item, editor: held }] }, page: { sideChat: null, browser: null, tasks: null, totals: null } } };
        else if (request.args[1].editing) held = request.args[1].editor;
        else if (held === request.args[1].editor) held = null;
        await travel();
        return answer;
      },
    };
    const wrong: string[] = [];
    // Even delays, then ones where a read overtakes a change or the other way round.
    for (const way of [[75], [200], [400], [20, 300, 60], [300, 20, 20, 150, 40]]) for (const cancelAt of [100, 260, 420]) for (const againAfter of [20, 90, 200, 450]) {
      [kept.values, kept.refs, kept.effects, held, delays, queue] = [[], [], [], null, [...way], null];
      setPairedPeers([]);
      const api = withPairedThreads(there as unknown as NimisApi);
      vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {}, clearTimeout, setTimeout, nimis: api });
      setPairedPeers([peer]);
      const Kept = () => {
        begin();
        const shown = QueuePanel({ threadId: ID, load: { queue, missing: null }, codex: false, busy: true, canSend: true, onError() {} } as never);
        kept.on = false;
        return shown;
      };
      /** Renders until its effects change nothing more. */
      const render = (): boolean => {
        kept.buttons = {};
        const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Kept)));
        kept.changed = false;
        for (const effect of kept.effects.filter((e) => e.due)) {
          effect.due = false;
          effect.run();
        }
        return kept.changed ? render() : html.includes("<textarea");
      };
      const pass = async (ms: number, step = 10) => {
        for (let at = 0; at < ms; at += step) {
          await vi.advanceTimersByTimeAsync(step);
          if (kept.changed) render();
        }
      };
      api.onEvent((event: BackendEvent) => {
        if (event.type !== "queue-updated") return;
        queue = event.queue;
        render();
      });
      const close = pairedSession(ID).open();
      await vi.advanceTimersByTimeAsync(3000);
      queue ??= pairedSession(ID).get().conversation!.queue;
      const press = (name: string) => {
        render();
        kept.buttons[name]?.();
        render();
      };
      press("Edit");
      await pass(cancelAt);
      press("Cancel");
      await pass(againAfter);
      press("Edit");
      await pass(4000, 50);
      const open = render();
      // News that's much too late can still close it, but never leaves the message held for no one.
      if (!!held !== open || (way.length === 1 && !open)) wrong.push(JSON.stringify({ way, cancelAt, againAfter, held: !!held, open }));
      close();
      setPairedPeers([]);
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(wrong).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
