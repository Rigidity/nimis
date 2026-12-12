import { describe, expect, it } from "vitest";
import { DISMISSED_MESSAGE } from "@shared/questions";
import { buildItems, toolCallState } from "../renderer/src/timelineItems";
import { makeProject, waitFor } from "../test/helpers";

async function asking() {
  const t = await makeProject();
  // Claude Code asks its questions in every permission mode, bypass included.
  const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "ask me a question", workspace: "local", permissionMode: "bypassPermissions" });
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the question");
  const request = t.backend.pendingApprovals()[0]!;
  return { t, thread, request };
}

function questionTool(t: Awaited<ReturnType<typeof asking>>["t"], threadId: string) {
  return buildItems(t.backend.getEvents(threadId))
    .flatMap((i) => (i.kind === "tools" ? i.tools : []))
    .find((tool) => tool.name === "AskUserQuestion")!;
}

describe("questions", () => {
  it("waits for the user, then gives Claude their answers", async () => {
    const { t, thread, request } = await asking();
    expect(request.toolName).toBe("AskUserQuestion");
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");

    t.backend.answerQuestion(request.id, { "Which date library should I use?": "Day.js", "Which checks should run before each commit?": "Typecheck, Lint" });

    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    const tool = questionTool(t, thread.id);
    expect(toolCallState(tool, false, false)).toBe("output-available");
    expect(tool.result?.isError).toBe(false);
    expect(tool.result?.text).toContain('"Which date library should I use?"="Day.js"');
    expect(tool.result?.text).toContain('"Which checks should run before each commit?"="Typecheck, Lint"');
  });

  it("refuses answers that leave a question out, and keeps waiting", async () => {
    const { t, thread, request } = await asking();
    expect(() => t.backend.answerQuestion(request.id, { "Which date library should I use?": "Day.js" })).toThrow(/Answer "Which checks/);
    expect(t.backend.pendingApprovals()).toHaveLength(1);
    expect(t.statusOf(thread.id)).toBe("awaiting-approval");
    // Dismissing tells Claude the user would rather not answer.
    t.backend.resolveApproval(request.id, false, DISMISSED_MESSAGE);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to finish");
    const tool = questionTool(t, thread.id);
    expect(toolCallState(tool, false, false)).toBe("output-denied");
    expect(tool.result?.text).toBe(DISMISSED_MESSAGE);
  });

  it("won't allow a question without its answers", async () => {
    const { t, request } = await asking();
    expect(() => t.backend.resolveApproval(request.id, true)).toThrow(/Answer this question/);
    expect(t.backend.pendingApprovals()).toHaveLength(1);
  });

  it("only answers questions", async () => {
    const t = await makeProject();
    await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local", permissionMode: "default" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    const request = t.backend.pendingApprovals()[0]!;
    expect(() => t.backend.answerQuestion(request.id, {})).toThrow(/isn't a question/);
    expect(() => t.backend.answerQuestion("gone", {})).toThrow(/already answered/);
    expect(t.backend.pendingApprovals()).toHaveLength(1);
  });
});
