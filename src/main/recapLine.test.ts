import { expect, it } from "vitest";
import type { DashboardItem } from "@shared/dashboard";
import type { ApprovalRequest } from "@shared/types";
import { recapLine } from "./recapLine";

const item = (body: object, extra: Partial<DashboardItem> = {}) => ({ state: "open", held: null, body: { kind: "question", decided: null, ...body }, ...extra }) as DashboardItem;

it("counts questions that wait, not ones decided for now, answered or put aside", () => {
  const waiting = item({});
  expect(recapLine([
    item({ decided: {} }), item({ kind: "suggestion" }), item({ kind: "ready" }), { ...waiting, held: { at: 1, note: null } }, { ...waiting, state: "asked-back" },
  ], [])).toBeNull();
  expect(recapLine([waiting, waiting, waiting], [])).toBe("3 questions waiting");
});

it("counts threads stopped on a question or for permission, as the page does", () => {
  const ask = { threadId: "a", toolName: "AskUserQuestion", input: { questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] } } as unknown as ApprovalRequest;
  const permit = (threadId: string) => ({ threadId, toolName: "Bash", input: { command: "ls" } }) as unknown as ApprovalRequest;
  expect(recapLine([item({})], [ask, permit("b"), permit("b"), permit("c")])).toBe("2 questions waiting, 2 threads waiting for permission");
  expect(recapLine([], [permit("b")])).toBe("1 thread waiting for permission");
});
