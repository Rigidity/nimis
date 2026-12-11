import { describe, expect, it } from "vitest";
import { downloadReporter, type ProgressEvent } from "./speechProgress";

const SIZES: Record<string, number> = { "tokenizer.json": 400, "onnx/decoder.onnx": 600 };

/** The events transformers.js sends while it reads one file: a running total, then the file's own progress. */
function fileEvents(seen: Record<string, number>, file: string, steps: number[]): ProgressEvent[] {
  return steps.flatMap((loaded) => {
    seen[file] = loaded;
    const sum = Object.values(seen).reduce((a, b) => a + b, 0);
    return [
      { status: "progress_total", name: "repo", loaded: sum, total: 1000 },
      { status: "progress", name: "repo", file, loaded, total: SIZES[file] },
    ];
  });
}

function run(onDisk: string[], events: ProgressEvent[]): [number, number][] {
  const reports: [number, number][] = [];
  const reporter = downloadReporter((name, file) => name === "repo" && onDisk.includes(file), (loaded, total) => reports.push([loaded, total]));
  for (const e of [{ status: "initiate", name: "repo", file: "x" }, ...events, { status: "done" }]) reporter(e);
  return reports;
}

describe("downloadReporter", () => {
  it("says nothing when every file is read from disk, even one read in pieces", () => {
    const seen = {};
    const events = [...fileEvents(seen, "tokenizer.json", [100, 250, 400]), ...fileEvents(seen, "onnx/decoder.onnx", [600])];
    expect(run(["tokenizer.json", "onnx/decoder.onnx"], events)).toEqual([]);
  });

  it("reports a download as it goes, once per whole percent", () => {
    const seen = {};
    const events = [...fileEvents(seen, "tokenizer.json", [100, 101, 400]), ...fileEvents(seen, "onnx/decoder.onnx", [300, 600])];
    // The first piece shows it's a download; the total sent just before it isn't reported.
    expect(run([], events)).toEqual([
      [101, 1000],
      [400, 1000],
      [700, 1000],
      [1000, 1000],
    ]);
  });

  it("starts reporting once a file turns out not to be on disk", () => {
    const seen = {};
    const events = [...fileEvents(seen, "tokenizer.json", [400]), ...fileEvents(seen, "onnx/decoder.onnx", [100, 350, 600])];
    expect(run(["tokenizer.json"], events)).toEqual([
      [750, 1000],
      [1000, 1000],
    ]);
  });
});
