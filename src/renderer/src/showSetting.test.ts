import { beforeEach, expect, it, vi } from "vitest";
import { showSetting } from "./showSetting";

/** As much of an element as showing a setting uses. */
function element(top: number) {
  const listeners = new Map<string, () => void>();
  const attributes = new Map<string, string>();
  const place = { top };
  const el = {
    dataset: {} as Record<string, string>,
    place,
    attributes,
    setAttribute: (name: string, value: string) => void attributes.set(name, value),
    removeAttribute: (name: string) => void attributes.delete(name),
    set tabIndex(_: number) { attributes.set("tabindex", "-1"); },
    addEventListener: (type: string, run: () => void) => void listeners.set(type, run),
    removeEventListener: (type: string) => void listeners.delete(type),
    focus: vi.fn(() => {
      const before = doc.activeElement;
      doc.activeElement = el;
      before?.blur();
    }),
    blur: () => listeners.get("blur")?.(),
    getBoundingClientRect: () => ({ ...place }),
  };
  return el;
}
const doc: { activeElement: ReturnType<typeof element> | null } = { activeElement: null };
let grow = () => {};
const input = new Map<string, () => void>();

beforeEach(() => {
  doc.activeElement = null;
  vi.stubGlobal("document", doc);
  vi.stubGlobal("CSS", { escape: (s: string) => s });
  vi.stubGlobal("getComputedStyle", () => ({ scrollMarginTop: "10px" }));
  vi.stubGlobal("ResizeObserver", class {
    constructor(run: () => void) { grow = run; }
    observe() { grow(); }
    disconnect() { grow = () => {}; }
  });
  vi.stubGlobal("window", { addEventListener: (type: string, run: () => void) => input.set(type, run), removeEventListener: (type: string) => input.delete(type) });
});

function open(row: string | undefined, rows: Record<string, ReturnType<typeof element>>) {
  const heading = element(0);
  const list = { scrollTop: 0, clientTop: 0, getBoundingClientRect: () => ({ top: 0 }) };
  const page = { querySelector: (q: string) => (q === "h2" ? heading : Object.entries(rows).find(([name]) => q === `[data-setting="${name}"]`)?.[1] ?? null) };
  const stop = showSetting(list as never, page as never, row);
  return { heading, list, stop };
}

it("focuses and marks the setting, until the focus goes elsewhere", () => {
  const port = element(300);
  const { list } = open("Port", { Port: port });
  expect(doc.activeElement).toBe(port);
  expect(port.dataset).toEqual({ shown: "" });
  expect(Object.fromEntries(port.attributes)).toEqual({ tabindex: "-1", role: "group", "aria-label": "Port" });
  expect(list.scrollTop).toBe(290);
  // A card above it loads.
  port.place.top = 50;
  grow();
  expect(list.scrollTop).toBe(330);
  expect(port.focus).toHaveBeenCalledOnce();
  // Only the window lost the focus.
  port.blur();
  expect(port.dataset).toEqual({ shown: "" });
  element(0).focus();
  expect(port.dataset).toEqual({});
  // It can take the focus back from a dialog.
  expect([...port.attributes.keys()]).toEqual(["tabindex"]);
});

it("starts at the heading, and goes to a setting that loads late unless the user did something", () => {
  const rows: Record<string, ReturnType<typeof element>> = {};
  const { heading } = open("Port", rows);
  expect(doc.activeElement).toBe(heading);
  rows.Port = element(300);
  grow();
  expect(doc.activeElement).toBe(rows.Port);

  const later: typeof rows = {};
  const second = open("Port", later);
  input.get("keydown")!();
  later.Port = element(300);
  grow();
  expect(doc.activeElement).toBe(second.heading);
  expect(input.size).toBe(0);
});
