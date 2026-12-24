import type { BuildOutputThread } from "@shared/types";

/** The threads worth listing, the most build output first. */
export function withBuildOutput(threads: BuildOutputThread[]): BuildOutputThread[] {
  return threads.filter((t) => t.size.bytes > 0).sort((a, b) => b.size.bytes - a.size.bytes);
}

/** The ones "Clear all" clears. */
export function clearable(threads: BuildOutputThread[]): BuildOutputThread[] {
  return threads.filter((t) => t.blocked === null);
}
