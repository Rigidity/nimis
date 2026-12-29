// Opening a queued message's editor again before the first opening turned out to have failed. State is kept between renders here.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueuePanel } from "./QueuePanel";

const kept = vi.hoisted(() => ({ on: false, at: 0, values: [] as unknown[], refs: [] as { current: unknown }[], refAt: 0, buttons: {} as Record<string, () => void> }));
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    useState: (first: unknown) => {
      if (!kept.on) return real.useState(first);
      const i = kept.at++;
      if (!(i in kept.values)) kept.values[i] = typeof first === "function" ? (first as () => unknown)() : first;
      return [kept.values[i], (next: unknown) => (kept.values[i] = typeof next === "function" ? (next as (old: unknown) => unknown)(kept.values[i]) : next)];
    },
    useRef: (first: unknown) => (kept.on ? (kept.refs[kept.refAt++] ??= { current: first }) : real.useRef(first)),
  };
});
vi.mock("@/components/ui/button", () => ({ Button: (props: { "aria-label"?: string; children?: unknown; onClick: () => void }) => {
  kept.buttons[props["aria-label"] ?? String(props.children)] = props.onClick;
  return null;
} }));

const item = { id: "q", threadId: "t", text: "Later", attachments: [], createdAt: 1, position: 0, editor: null, sending: false };
beforeEach(() => void ([kept.values, kept.refs] = [[], []]));

it("uses the same state whether or not anything is queued, as React needs", () => {
  const uses = (queue: object | null) => {
    const Counted = () => {
      [kept.on, kept.at, kept.refAt] = [true, 0, 0];
      const shown = QueuePanel({ threadId: "t", load: { queue, missing: null }, codex: false, busy: true, canSend: true, onError() {} } as never);
      kept.on = false;
      return shown;
    };
    renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Counted)));
    return [kept.at, kept.refAt];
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
    [kept.on, kept.at, kept.refAt] = [true, 0, 0];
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
});
