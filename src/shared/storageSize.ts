import type { StorageSize } from "./types";

/** Nothing, measured. */
export const NO_SIZE: StorageSize = { bytes: 0, buildBytes: 0, measuring: false, partial: false, measuredAt: null };

/** Several sizes together: measuring or partial if any is, measured when the oldest of them was. */
export function addSizes(sizes: StorageSize[]): StorageSize {
  let measuredAt: number | null = null;
  for (const s of sizes) if (s.measuredAt !== null && (measuredAt === null || s.measuredAt < measuredAt)) measuredAt = s.measuredAt;
  return {
    bytes: sizes.reduce((n, s) => n + s.bytes, 0),
    buildBytes: sizes.reduce((n, s) => n + s.buildBytes, 0),
    measuring: sizes.some((s) => s.measuring),
    partial: sizes.some((s) => s.partial),
    measuredAt,
  };
}
