import { expect, it } from "vitest";
import { makeProject, waitFor } from "../test/helpers";
import type { RunnerHooks } from "./runner";

it("keeps provider prompts and safety checks in Auto and Plan", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto" });
  await waitFor(() => t.statusOf(id) === "idle", "ready");
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  const signal = new AbortController().signal;
  const ask = (name: string, userOnly: boolean | "rule" = false, safety: "check" | null = null, agentId?: string) =>
    hooks.requestApproval(name, { threadId: "x", text: "hi" }, "call", undefined, signal, agentId, safety, userOnly);
  const prompted = async (call: ReturnType<typeof ask>) => {
    await waitFor(() => t.backend.pendingApprovals().length === 1, "a prompt");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    expect(await call).toMatchObject({ allow: false });
  };
  for (const mode of ["auto", "plan"] as const) {
    t.store.updateThread(id, { permissionMode: mode });
    await prompted(ask("mcp__nimis__send_message"));
    await prompted(ask("mcp__nimis__send_message", false, null, "helper"));
    // The user's own rules, what only they may allow, safety checks, schedule changes and other servers' tools still ask.
    await prompted(ask("mcp__nimis__send_message", "rule"));
    await prompted(ask("mcp__nimis__send_message", true));
    await prompted(ask("mcp__nimis__delete_schedule"));
    // Allowing another thread's approval still asks; so does denying it.
    await prompted(hooks.requestApproval("mcp__nimis__answer_approval", { threadId: "x", approvalId: "a", allow: true, userRequested: true }, "call", undefined, signal));
    await prompted(hooks.requestApproval("mcp__nimis__answer_approval", { threadId: "x", approvalId: "a", allow: false }, "call", undefined, signal));
    // Both ordinary and user-requested answers keep the provider prompt.
    await prompted(hooks.requestApproval("mcp__nimis__answer_question", { threadId: "x", approvalId: "q", answers: {}, userRequested: true }, "call", undefined, signal));
    await prompted(hooks.requestApproval("mcp__nimis__answer_question", { threadId: "x", approvalId: "q", answers: {} }, "call", undefined, signal));
    // A sub-agent completing a worker still asks.
    await prompted(ask("mcp__nimis__complete_worker", false, null, "helper"));
    await prompted(ask("mcp__nimis__send_message", false, "check"));
    await prompted(ask("mcp__other__send_message"));
    await prompted(ask("Bash"));
  }
  t.backend.shutdown();
});
