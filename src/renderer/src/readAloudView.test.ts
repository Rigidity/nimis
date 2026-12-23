import { describe, expect, it } from "vitest";
import type { StoredEvent, ThreadEvent } from "@shared/types";
import { DEFAULT_READ_ALOUD_PREFS, loadReadAloudPrefs, repliesToRead, saveReadAloudPrefs, turnReplies } from "./readAloudView";

function events(...list: ThreadEvent[]): StoredEvent[] {
  return list.map((event, i) => ({ seq: i + 1, threadId: "t", at: 0, event }));
}

const user = (text = "hi"): ThreadEvent => ({ kind: "user", text });
const reply = (text: string, agent?: string): ThreadEvent => ({ kind: "reply", blocks: [{ type: "text", text }], ...(agent ? { agent } : {}) });
const tool = (): ThreadEvent => ({ kind: "reply", blocks: [{ type: "tool", id: "x", name: "Bash", input: {} }] }) as ThreadEvent;
const end = (ok = true, agent?: string): ThreadEvent => ({ kind: "turn-end", ok, durationMs: 1, turns: 1, sessionCostUsd: null, ...(agent ? { agent } : {}) }) as ThreadEvent;

describe("turnReplies", () => {
  it("is each finished turn's last reply with text", () => {
    const list = events(user(), reply("Looking."), tool(), reply("Done."), end(), user(), reply("Again."), end());
    expect(turnReplies(list)).toEqual([
      { seq: 4, text: "Done.", ok: true },
      { seq: 7, text: "Again.", ok: true },
    ]);
  });

  it("keeps the words before a turn's closing tool call, and skips sub-agents'", () => {
    const list = events(user(), reply("Which one?"), tool(), reply("Sub-agent's report.", "task-1"), end(true, "task-1"), end());
    expect(turnReplies(list)).toEqual([{ seq: 2, text: "Which one?", ok: true }]);
  });

  it("marks a turn that was stopped or failed, and has nothing for one still running", () => {
    const list = events(user(), reply("Part."), { kind: "interrupted" }, end(false), user(), reply("Oops."), end(false), user(), reply("Working…"));
    expect(turnReplies(list)).toEqual([
      { seq: 2, text: "Part.", ok: false },
      { seq: 6, text: "Oops.", ok: false },
    ]);
  });

  it("doesn't offer a reply quiet hours hold", () => {
    const quiet = { ...end(), quiet: true } as ThreadEvent;
    expect(turnReplies(events(user(), reply("An update."), quiet))).toEqual([{ seq: 2, text: "An update.", ok: false }]);
  });

  it("drops a turn cut off by a restart, and a reply without text", () => {
    const list = events(user(), reply("Before."), { kind: "resumed", covers: [] }, tool(), end(), user(), reply("   "), end());
    expect(turnReplies(list)).toEqual([]);
  });
});

describe("repliesToRead", () => {
  const r = (seq: number, ok = true) => ({ seq, text: `Reply ${seq}.`, ok });
  const seen = (threadId: string, ...seqs: number[]) => ({ threadId, seqs: new Set(seqs) });

  it("reads a reply that ends a turn after the thread was opened", () => {
    expect(repliesToRead(seen("t", 1), "t", [r(1), r(4)])).toEqual([r(4)]);
  });

  it("reads nothing as a thread opens, or when another thread opens", () => {
    expect(repliesToRead(null, "t", [r(1), r(2)])).toEqual([]);
    expect(repliesToRead(seen("u", 1), "t", [r(1), r(2)])).toEqual([]);
  });

  it("reads nothing already seen, such as a reload of the same replies after a resync", () => {
    expect(repliesToRead(seen("t", 1, 2), "t", [r(1), r(2)])).toEqual([]);
  });

  it("skips a turn that was stopped or failed", () => {
    expect(repliesToRead(seen("t", 1), "t", [r(1), r(2, false), r(3)])).toEqual([r(3)]);
  });
});

describe("read aloud prefs", () => {
  const storage = () => {
    const items = new Map<string, string>();
    return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  };

  it("round-trips through storage", () => {
    const s = storage();
    s.setItem("nimis.readAloud", JSON.stringify({ autoRead: true }));
    expect(loadReadAloudPrefs(s).briefFirst).toBe(true);
    saveReadAloudPrefs(s, { voice: "bm_george", rate: 1.5, autoRead: true, briefFirst: false });
    expect(loadReadAloudPrefs(s)).toEqual({ voice: "bm_george", rate: 1.5, autoRead: true, briefFirst: false });
  });

  it("falls back to the defaults for anything missing or not offered", () => {
    const s = storage();
    expect(loadReadAloudPrefs(s)).toEqual(DEFAULT_READ_ALOUD_PREFS);
    s.setItem("nimis.readAloud", JSON.stringify({ voice: "nobody", rate: 9, autoRead: "yes" }));
    expect(loadReadAloudPrefs(s)).toEqual(DEFAULT_READ_ALOUD_PREFS);
    s.setItem("nimis.readAloud", "{not json");
    expect(loadReadAloudPrefs(s)).toEqual(DEFAULT_READ_ALOUD_PREFS);
    expect(loadReadAloudPrefs(undefined)).toEqual(DEFAULT_READ_ALOUD_PREFS);
  });
});

it("keeps auto-read opt-in and reports unavailable device storage", () => {
  expect(loadReadAloudPrefs(undefined).autoRead).toBe(false);
  expect(saveReadAloudPrefs({ setItem() { throw new Error("blocked"); } }, DEFAULT_READ_ALOUD_PREFS)).toBe(false);
});
