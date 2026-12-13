import { expect, it } from "vitest";
import { repliesToRead, turnReplies } from "../renderer/src/readAloudView";
import { speakableText, speechPieces } from "@shared/speakable";
import type { StoredEvent } from "@shared/types";
import { makeProject, waitFor } from "./helpers";

it("offers one reading of the completed Markdown reply after streaming", async () => {
  const t = await makeProject({ fake: { timeScale: 0.1 }, backend: { partialIntervalMs: 20 } });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "long", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "idle", "the streamed turn");

  const stored: StoredEvent[] = [];
  const seen = { threadId: id, seqs: new Set<number>() };
  const readings: string[][] = [];
  let partials = 0;
  for (const event of t.events) {
    if (event.type === "thread-partial" && event.text) partials++;
    if (event.type !== "thread-event" || event.event.threadId !== id) continue;
    stored.push(event.event);
    for (const reply of repliesToRead(seen, id, turnReplies(stored))) {
      expect(event.event.event.kind).toBe("turn-end");
      seen.seqs.add(reply.seq);
      readings.push(speechPieces(speakableText(reply.text)));
    }
  }
  expect(partials).toBeGreaterThan(1);
  expect(readings).toHaveLength(1);
  expect(readings[0]).toContain("Extract the parser into parse.ts so it can be tested on its own.");
  expect(readings[0]).toContain("src/parse.ts, Change New module, Risk Low.");
  expect(readings[0]).toContain("src/client.ts, Change Uses withRetry(), Risk Medium.");
  t.backend.shutdown();
});
