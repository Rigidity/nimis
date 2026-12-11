import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@shared/types";
import { mergeEvents } from "./mergeEvents";

const ev = (seq: number) => ({ seq, threadId: "t", at: seq, event: { kind: "user", text: String(seq) } }) as unknown as StoredEvent;
const seqs = (es: StoredEvent[]) => es.map((e) => e.seq);

describe("mergeEvents", () => {
  it("adds what the snapshot lacks, once, in order", () => {
    // After a resync: the page had 1-2, the snapshot has 1-4 (3 and 4 were missed), and 5 arrived while it loaded.
    expect(seqs(mergeEvents([ev(1), ev(2), ev(3), ev(4)], [ev(1), ev(2), ev(5), ev(5)]))).toEqual([1, 2, 3, 4, 5]);
    // An event that arrived live before the snapshot was taken is in both.
    expect(seqs(mergeEvents([ev(1), ev(2)], [ev(2)]))).toEqual([1, 2]);
    expect(seqs(mergeEvents([ev(2), ev(3)], [ev(1)]))).toEqual([1, 2, 3]);
  });

  it("keeps what the page has when the snapshot failed to load", () => {
    expect(seqs(mergeEvents([], [ev(1), ev(2), ev(3)]))).toEqual([1, 2, 3]);
  });
});
