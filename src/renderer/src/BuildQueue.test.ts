import { expect, it } from "vitest";
import { enabledQueues } from "./BuildQueue";

it("shows slot navigation only for enabled local or linked queues", () => {
  const local = { name: "Here", control: true };
  const peer = { name: "There", control: false, trustId: "peer" };
  const queue = { limit: 2, draining: false, held: [], waiting: [] };
  const held = [{ slotId: "id", threadId: "thread", title: "Build", project: "demo", label: "test", since: "2026-01-01" }];
  const off = { ...local, queue: { ...queue, limit: null, held } };

  expect(enabledQueues([local, { ...peer, error: "Unavailable" }])).toEqual([]);
  expect(enabledQueues([off])).toEqual([]);
  expect(enabledQueues([off, { ...peer, queue }])).toEqual([queue]);
  expect(enabledQueues([{ ...local, queue }, peer])).toEqual([queue]);
});
