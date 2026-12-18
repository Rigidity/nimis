import { expect, it } from "vitest";
import { agentTime, DELIVERY_DELAY_NOTED_MS, messageSentAt, queuedSince, sentNote } from "./agentTime";

const at = new Date(2026, 11, 18, 15, 42).getTime();

it("formats a moment compactly, with the weekday and time zone", () => {
  expect(agentTime(at)).toMatch(/^Fri, Dec 18, 3:42 PM \S+$/);
});

it("says when a message was sent, and when it was delivered only after a wait", () => {
  expect(sentNote(at, at + DELIVERY_DELAY_NOTED_MS - 1)).toBe(`Sent ${agentTime(at)}.`);
  expect(sentNote(at, at + 10 * 60_000)).toBe(`Sent ${agentTime(at)}, delivered ${agentTime(at + 10 * 60_000)}.`);
});

it("dates a message from when it was queued, and records that only after a noticeable wait", () => {
  expect(messageSentAt({ at })).toBe(at);
  expect(messageSentAt({ at, queuedAt: at - 5 })).toBe(at - 5);
  expect(queuedSince(at, at + DELIVERY_DELAY_NOTED_MS - 1)).toEqual({});
  expect(queuedSince(at, at + DELIVERY_DELAY_NOTED_MS)).toEqual({ queuedAt: at });
});
