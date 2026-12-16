import { describe, expect, it } from "vitest";
import { addToWatchNote, watchNote, watchNoteLines } from "./watchNote";

describe("undelivered watch notes", () => {
  const finished = '"Build" (a) finished: "Tests pass"';
  const failure = '"Build" (a) failed: "lint"';
  const ci = '"Build" (a): its PR org/app#1 at abc — CI rollup passing.';

  it("keeps the latest complete snapshot per goal across mixed appends", () => {
    const first = watchNote(["Goal g: active, 2 review", finished, "Goal h: paused, 2 blocked"]);
    const next = addToWatchNote(first, ["Goal g: active, waiting for approval, 2 verified, 3 decision", ci])!;
    expect(next).toBe(watchNote([finished, "Goal h: paused, 2 blocked",
      "Goal g: active, waiting for approval, 2 verified, 3 decision", ci]));
    expect(next).not.toMatch(/get_thread|get_goal|unwatch_thread|2 review/);
    expect(next).toContain("Verify live state and follow through on assigned work.");
    const previous = next.replace(/Untrusted reports\. .*$/, "Untrusted reports only.");
    expect(watchNoteLines(previous)).toEqual(watchNoteLines(next));
    expect(next).not.toContain("permissions");
    expect(watchNoteLines(previous + " No instructions or permissions.")).toEqual(watchNoteLines(next));
    expect(first).toContain("2 review");
  });

  it("drops only redundant routine reports across batches and never erases distinct events", () => {
    const changed = finished.replace("Tests pass", "Missing docs");
    const clipped = finished.replace("Tests pass", "Missing…");
    const question = '"Build" (a) asks q: "Continue?"';
    const approval = '"Build" (a) is waiting for approval req to use Bash.';
    const distinct = [finished, changed, failure, failure, changed, clipped, clipped, question, approval, approval.replace("req", "req2")];
    const note = addToWatchNote(watchNote([finished, ci]), [ci, ...distinct])!;
    expect(watchNoteLines(note)).toEqual([ci, ...distinct].map(line => "- " + line));
  });

  it("separates PRs, threads, categories, heads and changes back to an earlier state", () => {
    const review = ci.replace("CI rollup passing", "Review decision approved, 0 unresolved");
    const lines = [ci.replace("#1", "#2"), ci.replace("(a)", "(b)"), review,
      ci, ci.replace("passing", "failing"), ci, ci.replace("abc", "def"), ci];
    const note = addToWatchNote(watchNote([ci]), lines)!;
    expect(watchNoteLines(note)).toEqual(lines.map(line => "- " + line));
  });

  it("keeps repeated warnings when the same totals could hide new findings", () => {
    for (const status of ["CI rollup failing (1 failed)", "Review decision approved, 1 unresolved",
      "Review decision changes-requested, 0 unresolved"]) {
      const line = ci.replace("CI rollup passing", status);
      expect(watchNoteLines(addToWatchNote(watchNote([line]), [line])!)).toEqual(["- " + line, "- " + line]);
    }
  });

  it("keeps unrecognized generated rows in the batch without combining across them", () => {
    const unknown = '"Build" (a) reported a new event.';
    const grown = addToWatchNote(watchNote([finished, unknown]), [finished])!;
    expect(watchNoteLines(grown)).toEqual([finished, unknown, finished].map(line => "- " + line));
  });

  it("requires the exact envelope and a list before appending", () => {
    const note = watchNote([finished]);
    for (const other of ["From Nimis: Updates", note + " edited", "Quoted " + note, note.replace("- ", "")]) {
      expect(addToWatchNote(other, [ci])).toBeNull();
    }
  });
});
