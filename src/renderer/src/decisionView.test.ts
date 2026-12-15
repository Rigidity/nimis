import { describe, expect, it } from "vitest";
import type { TrackedWork } from "@shared/tracker";
import type { ApprovalRequest, Thread } from "@shared/types";
import { pendingDecisions } from "./decisionView";

const thread = (id: string) => ({ id, title: `T ${id}` }) as Thread;
const approval = (id: string, threadId: string, extra: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id,
  threadId,
  toolUseId: `tu-${id}`,
  toolName: "Bash",
  input: { command: "npm publish" },
  ...extra,
});
const work = (id: string, extra: Partial<TrackedWork> = {}) =>
  ({ id, title: `Work ${id}`, nextStep: `Next for ${id}`, status: "open", waitingOnUser: true, threadIds: [], progressAt: 10, ...extra }) as TrackedWork;
const assistant = { ...thread("asst"), assistant: true } as Thread;

describe("pendingDecisions", () => {
  it("says what each approval and question needs, oldest first", () => {
    const question = approval("q", "b", {
      toolName: "AskUserQuestion",
      input: { questions: [{ question: "Which database?", header: "DB", options: [{ label: "SQLite" }], multiSelect: false }, { question: "Port?", header: "P", options: [{ label: "80" }], multiSelect: false }] },
      requestedAt: 100,
    });
    const call = approval("a", "a", { reason: "Ships the release", requestedAt: 200, agentId: "task-1" });
    const result = pendingDecisions([call, question], [thread("a"), thread("b")], []);
    expect(result.map((d) => [d.kind, d.action, d.detail, d.since])).toEqual([
      ["question", "Answer 2 questions", "Which database? (and 1 more)", 100],
      ["approval", "Allow or deny Bash for a sub-agent", "npm publish — Ships the release", 200],
    ]);
  });

  it("words a single question and a plain approval", () => {
    const one = approval("q", "a", { toolName: "AskUserQuestion", input: { questions: [{ question: "Ship it?", header: "", options: [{ label: "Yes" }], multiSelect: false }] }, requestedAt: 1 });
    const plain = approval("b", "a", { requestedAt: 2 });
    expect(pendingDecisions([one, plain], [thread("a")], []).map((d) => [d.action, d.detail])).toEqual([
      ["Answer a question", "Ship it?"],
      ["Allow or deny Bash", "npm publish"],
    ]);
  });

  it("includes open tracked work waiting on the user, answered in the assistant", () => {
    const items = [work("w1"), work("w2", { waitingOnUser: false }), work("w3", { status: "done" }), work("w4", { status: "dropped" })];
    // progressAt also moves for other reasons, so it isn't shown as the wait.
    expect(pendingDecisions([], [thread("a"), assistant], items)).toEqual([
      { key: "work:w1", kind: "work", thread: assistant, action: "Decide on Work w1", detail: "Next for w1", since: null, deadline: null },
    ]);
    // Without an assistant there's nowhere to answer it.
    expect(pendingDecisions([], [thread("a")], items)).toEqual([]);
  });

  it("leaves out what belongs to a deleted thread and puts unknown times last", () => {
    const result = pendingDecisions([approval("x", "gone", { requestedAt: 1 }), approval("y", "a"), approval("z", "a", { requestedAt: 5 })], [thread("a")], []);
    expect(result.map((d) => d.key)).toEqual(["z", "y"]);
  });
});
