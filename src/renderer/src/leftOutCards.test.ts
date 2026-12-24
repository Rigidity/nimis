import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ThreadEvent } from "@shared/types";
import { Timeline } from "./Timeline";

const loads = vi.hoisted(() => [] as (() => Promise<void>)[]);
vi.mock("./LeftOutOutput", () => ({
  LeftOutOutput({ load }: { load: () => Promise<void> }) {
    loads.push(load);
    return "LEFT OUT";
  },
}));

it("offers to fetch an open card's output when it was left out, by its event and call", async () => {
  const noop = () => {};
  const loadOutput = vi.fn(async () => {});
  /** The markup of a thread with two calls, every card open. The second returned `result`, in event 3. */
  const cards = (result: object) => {
    const events: ThreadEvent[] = [
      { kind: "user", text: "go" },
      { kind: "reply", blocks: ["a", "b"].map((id) => ({ type: "tool", id, name: "Bash", input: { command: "ls" } })) },
      { kind: "tool-results", results: [{ toolId: "a", text: "files", isError: false }, { toolId: "b", text: "", isError: false, ...result }] },
    ];
    return renderToStaticMarkup(createElement(Timeline, {
      threadId: "t", title: "Work", agent: "Claude", loaded: true, running: false, settingUp: false, compacting: false, readAloud: false, collapseToolCalls: "none", loadOutput,
      events: events.map((event, i) => ({ threadId: "t", seq: i + 1, at: 1, event })), approvals: [], forks: [], forkSeqs: new Set<number>(),
      onFork: noop, onOpenLocal: noop, onOpenThread: noop, onError: noop, openAgent: null, onOpenAgent: noop, agentPanel: null, onReply: noop,
    }));
  };
  expect(cards({})).toContain("(no output)");
  expect(cards({ text: "more" })).not.toContain("LEFT OUT");
  expect(loads).toHaveLength(0);
  const leftOut = cards({ leftOut: true });
  expect(leftOut).toContain("LEFT OUT");
  expect(leftOut).not.toContain("(no output)");
  expect(loads).toHaveLength(1);
  // Nor an empty error, for a call that failed.
  const failed = cards({ leftOut: true, isError: true });
  expect(failed).toContain("LEFT OUT");
  expect(failed.match(/>Error</g)).toHaveLength(1); // Its state.
  await loads[0]();
  expect(loadOutput.mock.calls).toEqual([[3, "b"]]);
});
