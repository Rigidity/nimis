import { expect, it } from "vitest";
import { makeProject, waitFor } from "../test/helpers";
import type { RunnerHooks } from "./runner";

it("runs Nimis tool calls without a prompt in Default and Accept Edits only when the user turned asking off", async () => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "default" });
  await waitFor(() => t.statusOf(id) === "idle", "ready");
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  const signal = new AbortController().signal;
  const ask = (name: string, userOnly: boolean | "rule" = false, safety: "check" | null = null) =>
    hooks.requestApproval(name, { threadId: "x", text: "hi" }, "call", undefined, signal, undefined, safety, userOnly);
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
    expect(await ask("mcp__nimis__delete_schedule")).toMatchObject({ allow: true });
    expect(t.backend.pendingApprovals()).toEqual([]);
    // The user's own rules, safety checks and other servers' tools still ask.
    await prompted(ask("mcp__nimis__send_message", "rule"));
    await prompted(ask("mcp__nimis__send_message", false, "check"));
    await prompted(ask("mcp__other__send_message"));
    await prompted(ask("Bash"));
  }
  t.store.updateThread(id, { permissionMode: "plan" });
  await prompted(ask("mcp__nimis__send_message"));
  await expect(t.backend.updateSettings({ askNimisTools: "no" as unknown as boolean })).rejects.toThrow(/on or off/);
  t.backend.shutdown();
});
