import { describe, expect, it } from "vitest";
import { packPartial, type SentEvent, unpackPartial } from "./partialDelta";

const partial = (threadId: string, text: string | null) => ({ type: "thread-partial" as const, threadId, text });

describe("streaming text sent to a paired device", () => {
  it("carries only what was added, and comes out whole", () => {
    const [sent, received] = [new Map<string, string>(), new Map<string, string>()];
    const wire: SentEvent[] = [];
    const send = (event: ReturnType<typeof partial>) => {
      const packed = JSON.parse(JSON.stringify(packPartial(sent, event))) as SentEvent;
      wire.push(packed);
      expect(unpackPartial(received, packed)).toEqual(event);
    };
    send(partial("a", "One"));
    send(partial("b", "Other"));
    // Cut in the middle of a character made of two code units.
    send(partial("a", "One 👍".slice(0, 5)));
    send(partial("a", "One 👍 two"));
    send(partial("a", null));
    send(partial("a", "Next reply"));
    // Not a continuation of what was sent.
    send(partial("b", "Changed"));
    expect(wire.map((e) => (e.type === "thread-partial" ? e.text : e.type))).toEqual(["One", "Other", " \ud83d", "\udc4d two", null, "Next reply", "Changed"]);
  });

  it("starts whole on a new stream, whatever the page still has from the last one", () => {
    const received = new Map([["a", "Older text"]]);
    const packed = packPartial(new Map(), partial("a", "Older text, and more"));
    expect(unpackPartial(received, packed)).toEqual(partial("a", "Older text, and more"));
  });

  it("leaves other events and marks alone", () => {
    const sent = new Map([["a", "x"]]);
    expect(unpackPartial(new Map([["a", "x"]]), packPartial(sent, { ...partial("a", "xy"), quiet: true }))).toEqual({ ...partial("a", "xy"), quiet: true });
    expect(unpackPartial(new Map(), { type: "resync" })).toEqual({ type: "resync" });
  });
});
