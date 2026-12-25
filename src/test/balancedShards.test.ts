import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { balance, SLOW } from "./balancedShards";

const root = resolve(import.meta.dirname, "../..");
const file = (path: string, bytes: number) => ({ path, bytes });

it("gives every file to exactly one shard, the same one whatever order they're found in", () => {
  const files = [...Object.keys(SLOW).map((path) => file(path, 1)), ...Array.from({ length: 50 }, (_, i) => file(`src/${i}.test.ts`, (i % 7) * 9000))];
  const shards = balance(files, 4);
  expect(shards.flat().map((f) => f.path).sort()).toEqual(files.map((f) => f.path).sort());
  expect(balance(files.toReversed(), 4)).toEqual(shards);
});

it("keeps large files apart, and small ones off the shard with a slow one", () => {
  const slow = "src/main/watches.test.ts";
  const shards = balance([file("a", 80_000), file("b", 80_000), file("c", 20_000), file(slow, 1)], 3).map((shard) => shard.map((f) => f.path));
  expect(shards).toEqual([[slow], ["a", "c"], ["b"]]);
});

it("knows only files that exist as slow", () => {
  expect(Object.keys(SLOW).filter((path) => !existsSync(join(root, path)))).toEqual([]);
});
