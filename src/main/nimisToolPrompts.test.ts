import { expect, it } from "vitest";
import { makeProject, waitFor } from "../test/helpers";
import type { RunnerHooks } from "./runner";

it("runs Nimis tool calls but schedule changes without a prompt in Default and Accept Edits only when the user turned asking off", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "default" });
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
  // On by default: Nimis tools ask like other MCP tools.
  await prompted(ask("mcp__nimis__send_message"));
  await t.backend.updateSettings({ askNimisTools: false });
  for (const mode of ["default", "acceptEdits"] as const) {
    t.store.updateThread(id, { permissionMode: mode });
    expect(await ask("mcp__nimis__send_message")).toMatchObject({ allow: true });
    // A sub-agent's call too.
    expect(await ask("mcp__nimis__send_message", false, null, "helper")).toMatchObject({ allow: true });
    expect(t.backend.pendingApprovals()).toEqual([]);
    // The user's own rules, what only they may allow, safety checks, schedule changes and other servers' tools still ask.
    await prompted(ask("mcp__nimis__send_message", "rule"));
    await prompted(ask("mcp__nimis__send_message", true));
    await prompted(ask("mcp__nimis__delete_schedule"));
    // Allowing another thread's approval still asks; denying it doesn't.
    await prompted(hooks.requestApproval("mcp__nimis__answer_approval", { threadId: "x", approvalId: "a", allow: true, userRequested: true }, "call", undefined, signal));
    expect(await hooks.requestApproval("mcp__nimis__answer_approval", { threadId: "x", approvalId: "a", allow: false }, "call", undefined, signal)).toMatchObject({ allow: true });
    // So does answering another thread's question on the user's behalf; an ordinary answer doesn't.
    await prompted(hooks.requestApproval("mcp__nimis__answer_question", { threadId: "x", approvalId: "q", answers: {}, userRequested: true }, "call", undefined, signal));
    expect(await hooks.requestApproval("mcp__nimis__answer_question", { threadId: "x", approvalId: "q", answers: {} }, "call", undefined, signal)).toMatchObject({ allow: true });
    // A sub-agent completing a worker still asks.
    await prompted(ask("mcp__nimis__complete_worker", false, null, "helper"));
    await prompted(ask("mcp__nimis__send_message", false, "check"));
    await prompted(ask("mcp__other__send_message"));
    await prompted(ask("Bash"));
  }
  t.store.updateThread(id, { permissionMode: "plan" });
  await prompted(ask("mcp__nimis__send_message"));
  await expect(t.backend.updateSettings({ askNimisTools: "no" as unknown as boolean })).rejects.toThrow(/on or off/);
  t.backend.shutdown();
});
