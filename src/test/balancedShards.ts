// Splits the test files between CI's machines (`--shard`) so that each has about as much to do. Vitest's
// own split only evens out the number of files, though a few take minutes and most well under a second.

import { statSync } from "node:fs";
import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/** Roughly how many seconds the slowest files take on CI's Linux machines. Out of date, it only makes the split less even. */
export const SLOW: Record<string, number> = {
  "src/main/watches.test.ts": 110,
  "src/main/restarts.test.ts": 105,
  "src/main/mcpParityPaired.test.ts": 105,
  "src/main/backend.test.ts": 95,
  "src/main/rollback.test.ts": 80,
  "src/main/mcpParity.test.ts": 80,
  "src/main/prConflicts.test.ts": 80,
  "src/main/prFollowUp.test.ts": 70,
};
/** The other files' average. */
const BYTES_PER_SECOND = 4000;

export interface TestFile {
  path: string;
  bytes: number;
}

/** Gives each file, slowest first, to the shard with the least to do so far. */
export function balance<T extends TestFile>(files: T[], count: number): T[][] {
  const seconds = (file: T) => SLOW[file.path] ?? file.bytes / BYTES_PER_SECOND;
  const shards = Array.from({ length: count }, () => ({ files: [] as T[], seconds: 0 }));
  // By path too, so every machine makes the same split.
  for (const file of [...files].sort((a, b) => seconds(b) - seconds(a) || (a.path < b.path ? -1 : 1))) {
    const shard = shards.reduce((least, next) => (next.seconds < least.seconds ? next : least));
    shard.files.push(file);
    shard.seconds += seconds(file);
  }
  return shards.map((shard) => shard.files);
}

export class BalancedShards extends BaseSequencer {
  override async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    const files = specs.map((spec) => ({ spec, path: relative(root, spec.moduleId), bytes: statSync(spec.moduleId).size }));
    return balance(files, shard!.count)[shard!.index - 1].map((file) => file.spec);
  }
}
