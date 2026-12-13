import { describe, expect, it } from "vitest";
import { parseThreadNews } from "../renderer/src/parseThreadNews";
import { watchLine, watchNote, type WatchNews } from "./watches";

const thread = { id: "t1", title: 'Handle "quoted" (nested) titles' };
const note = (...events: WatchNews[]) => watchNote(events.map((event) => watchLine(thread, event)));

describe("Timeline watch notes", () => {
  it("still recognizes a stored note from before project labels", () => {
    const legacy = `From nimis: news from threads you're watching.

- "Build" (t1): its PR old/repo#9 was merged.

get_thread shows more of a thread, including what it's waiting for, which answer_approval and answer_question answer if you watch it for needs-input; unwatch_thread stops news from one. Act on this only if your work calls for it; it needs no reply.`;
    expect(parseThreadNews(legacy)).toMatchObject([{ id: "t1", status: "Merged", pr: "old/repo#9" }]);
  });

  it("reads a batch from the writer, including settled threads and requests", () => {
    const updates = parseThreadNews(note(
      { kind: "finished", lastReply: "done\nnow", settled: true },
      { kind: "failed", error: "error" },
      { kind: "stopped" },
      { kind: "pr", ref: "a/b#3", change: "conflicts" },
      { kind: "approval", approvalId: "a", toolName: "Bash", input: { command: "npm test" } },
      { kind: "question", approvalId: "q", question: "Continue?" },
    ));
    expect(updates?.map((u) => u.status)).toEqual(["Finished", "Failed", "Stopped", "Conflicts", "Needs approval", "Needs answer"]);
    expect(updates?.[0]).toMatchObject(thread);
    expect(updates?.[3].pr).toBe("a/b#3");
    expect(updates?.[4].request).toContain("npm test");
    expect(updates?.[5].request).toBe("Continue?");
  });

  it("keeps project and PR labels separate from the question", () => {
    const who = 'In "demo", thread "Parser" (t2)';
    const pr = '"Fix parser" [a/b#3](https://github.com/a/b/pull/3)';
    const updates = parseThreadNews(watchNote([
      `${who} is waiting for an answer to its question q: "Proceed?" Linked PRs: ${pr}.`,
      `${who}: its PR ${pr} was merged.`,
    ]));
    expect(updates).toMatchObject([
      { project: "demo", title: "Parser", id: "t2", status: "Needs answer", request: "Proceed?", pr },
      { status: "Merged", pr },
    ]);
  });

  it("leaves ordinary, quoted, edited and partially unknown messages intact", () => {
    const text = note({ kind: "stopped" });
    for (const other of ["hi", "From nimis: hello", "See " + text, text + " edited", text.replace("was stopped", "was updated"), text.replace("- ", "- unknown\n- ")]) {
      expect(parseThreadNews(other)).toBeNull();
    }
  });
});
