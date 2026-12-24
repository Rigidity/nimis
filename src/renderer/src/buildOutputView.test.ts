import { NO_SIZE } from "@shared/storageSize";
import type { BuildOutputThread } from "@shared/types";
import { expect, it } from "vitest";
import { clearable, withBuildOutput } from "./buildOutputView";

it("lists threads with build output, largest first, and clears only the ones not in use", () => {
  const row = (threadId: string, bytes: number, blocked: string | null = null): BuildOutputThread => ({ threadId, size: { ...NO_SIZE, bytes }, blocked, idleSince: 0 });
  const rows = withBuildOutput([row("small", 1), row("none", 0), row("busy", 5, "The thread is working."), row("big", 9)]);
  expect(rows.map((r) => r.threadId)).toEqual(["big", "busy", "small"]);
  expect(clearable(rows).map((r) => r.threadId)).toEqual(["big", "small"]);
});
