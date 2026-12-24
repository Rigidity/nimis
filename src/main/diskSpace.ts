// How much space is left on the disk worktrees are on, and one warning when it runs low.

import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import type { DiskSpace } from "@shared/types";

const GB = 1024 ** 3;
/** Space is low below this, or below this share of a disk too small for that to make sense. */
const LOW_BYTES = 60 * GB;
const LOW_SHARE = 0.1;
/** It has recovered once there's this much more than that, so hovering around the threshold doesn't warn again and again. */
const RECOVERED = 1.25;

export const lowBelow = (total: number) => Math.min(LOW_BYTES, total * LOW_SHARE);

/** The space on the disk `path` is (or will be) on. */
export async function readSpace(path: string): Promise<{ free: number; total: number }> {
  let folder = path;
  while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
  const { bavail, blocks, bsize } = await statfs(folder);
  return { free: bavail * bsize, total: blocks * bsize };
}

/** Whether the user still has to see the warning, or has. Nothing is saved while there's enough space. */
type Saved = "shown" | "dismissed" | null;

export interface SpaceWatchHost {
  load(): Saved;
  save(state: Saved): void;
  read(): Promise<{ free: number; total: number }>;
  /** The warning came or went. */
  changed(): void;
}

export class SpaceWatch {
  constructor(private host: SpaceWatchHost) {}

  /** The space now, or null if it can't be read. Starts the warning if it just became low, and ends it once it has recovered. */
  async check(): Promise<DiskSpace | null> {
    const space = await this.host.read().catch(() => null);
    if (!space || !(space.total > 0)) return null;
    const lowAt = lowBelow(space.total);
    const saved = this.host.load();
    if (space.free < lowAt ? !saved : saved && space.free >= lowAt * RECOVERED) {
      this.host.save(saved ? null : "shown");
      this.host.changed();
    }
    return { ...space, low: space.free < lowAt, warn: this.host.load() === "shown" };
  }

  dismiss(): void {
    if (this.host.load() !== "shown") return;
    this.host.save("dismissed");
    this.host.changed();
  }
}
