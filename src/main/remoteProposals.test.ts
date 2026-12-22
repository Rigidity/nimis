// A paired phone reviews, edits, applies and cancels assistant settings and worker role proposals
// through remote access, against the real backend and handlers, as the Mac does.
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ASSISTANT_INSTRUCTIONS, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { defaultAttentionRules, hiddenPreview } from "@shared/attention";
import type { TemplateInput } from "@shared/templates";
import type { NimisToolName } from "./mcp";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { call, freePort, pair } from "../test/pairedClient";
import { makeProject, waitFor } from "../test/helpers";
import { createHandlers } from "./api";
import { RemoteAccess, type CallTable } from "./remote";
import type { RunnerHooks } from "./runner";

const running: RemoteAccess[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map(r => r.stop()));
});

async function fixture() {
  const sessions = new Map<string, RunnerHooks>();
  const fetch = vi.fn(async () => new Response("ok"));
  const t = await makeProject({
    backend: { fetch, snoozeTimer: false, scheduleTimer: false },
    runner(thread, hooks) {
      sessions.set(thread.id, hooks);
      const runner = new FakeRunner(thread, hooks);
      // Hold every turn open, as one waiting on the user's decision is.
      runner.send = () => {};
      return runner;
    },
  });
  const { backend, store, project } = t;
  onTestFinished(() => backend.shutdown());
  const handlers = createHandlers(backend, {
    pickDirectory: async () => null, openPath: async () => {}, launch: async () => {}, speech: new FakeSpeech(() => {}),
  });
  const remote = new RemoteAccess({
    store, serveApp: (_req, res) => res.end(), onChange: () => {}, proposal: id => backend.remoteProposal(id), approvalThread: id => backend.approvalThread(id),
  });
  running.push(remote);
  await remote.start(handlers as unknown as CallTable);
  const port = await freePort();
  await remote.update({ enabled: true, port });
  const phone = { base: `http://127.0.0.1:${port}` };
  const paired = await pair(phone, remote.startPairing().pairing!.code);
  const cookie = paired.headers.get("set-cookie")!.split(";")[0];
  const request = async (name: string, ...args: unknown[]) => {
    const res = await call(phone, name, args, cookie);
    return { status: res.status, body: await res.json() as unknown };
  };
  const start = async () => {
    const { id } = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", permissionMode: "auto" });
    await waitFor(() => sessions.has(id), "session ready");
    return id;
  };
  const assistant = await backend.createAssistant({ permissionMode: "auto" });
  backend.sendMessage(assistant.id, "hello");
  await waitFor(() => sessions.has(assistant.id), "assistant session ready");
  const ordinary = await start();
  const ask = (tool: NimisToolName, args: Record<string, unknown>, from = ordinary) => sessions.get(from)!.nimis.call(tool, args);
  const propose = (tool: NimisToolName, args: Record<string, unknown>, from = ordinary) => {
    const result = ask(tool, args, from);
    const card = backend.pendingApprovals().findLast(a => a.threadId === from && (a.assistantProposal || a.roleProposal));
    if (!card) throw new Error(`No proposal from ${from}`);
    return { result, id: card.id, card };
  };
  return { ...t, fetch, phone, cookie, request, sessions, start, assistant: assistant.id, home: assistant.projectId, ordinary, ask, propose };
}

it("upgrades permission selections from an older paired phone and rejects unknown modes", async () => {
  const t = await fixture();
  for (const mode of ["default", "acceptEdits"]) {
    await t.backend.updateSettings({ defaultPermissionMode: "plan" });
    expect(await t.request("updateSettings", { defaultPermissionMode: mode }, { defaultPermissionMode: "plan" }))
      .toMatchObject({ status: 200, body: { defaultPermissionMode: "auto" } });
    await t.backend.setPermissionMode(t.ordinary, "plan");
    expect((await t.request("setPermissionMode", t.ordinary, mode)).status).toBe(200);
    expect(t.thread(t.ordinary)?.permissionMode).toBe("auto");
  }
  expect((await t.request("setPermissionMode", t.ordinary, "unknown")).status).not.toBe(200);
  expect(t.thread(t.ordinary)?.permissionMode).toBe("auto");
});

it("applies a paired Reject selection to bypass safety and sandbox requests", async () => {
  const t = await fixture();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
  await waitFor(() => t.sessions.has(id), "bypass session ready");
  expect(await t.request("updateSettings", { bypassAsks: "reject" }, { bypassAsks: "ask" }))
    .toMatchObject({ status: 200, body: { bypassAsks: "reject" } });
  expect(t.backend.getSettings().bypassAsks).toBe("reject");
  for (const check of ["check", "wide-removal", "sandbox"] as const) {
    const decision = t.sessions.get(id)!.requestApproval("Bash", {}, check, undefined, new AbortController().signal, undefined, check);
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(await decision).toMatchObject({ allow: false, message: expect.stringMatching(/^Denied by Nimis:/) });
  }
});

it("reviews, edits and applies assistant settings from a paired phone, and tells the phone it's waiting", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ ntfyTopic: "https://ntfy.example.invalid/fixture" });
  const { result, id } = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "instructions", text: "Proposed" } });
  await waitFor(() => t.fetch.mock.calls.length > 0, "phone notification");
  expect(JSON.stringify(t.fetch.mock.calls[0])).toContain("Assistant settings proposal waiting");
  // Applying before reviewing is refused, as on the Mac.
  expect((await t.request("approveAssistantSettings", id, "Edited on the phone")).status).toBe(500);
  const review = await t.request("reviewAssistantSettings", id);
  expect(review).toMatchObject({ status: 200, body: { action: "instructions", primaryId: t.assistant, draft: "Proposed" } });
  expect((await t.request("approveAssistantSettings", id, "Edited on the phone")).status).toBe(200);
  expect(await result).toMatchObject({ content: [{ text: expect.stringContaining("User saved assistant settings") }] });
  expect((await result).isError).toBeFalsy();
  expect(t.backend.getAssistantInstructions(t.home)).toBe("Edited on the phone");
  expect(t.backend.pendingApprovals()).toEqual([]);
});

it("reviews a proposal against the text the assistant gets now, and keeps an edited copy from a paired phone", async () => {
  const t = await fixture();
  const old = readFileSync(join(import.meta.dirname, "../test/codingPreset1.txt"), "utf8");
  t.store.setSetting(`assistantInstructions:${t.home}`, old + "\nPrefer small changes.");
  const { id } = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "instructions", text: "Proposed" } });
  expect(await t.request("reviewAssistantSettings", id)).toMatchObject({ body: { before: ASSISTANT_INSTRUCTIONS + "\nPrefer small changes." } });
  expect(await t.request("getAssistantPresetUpdated", t.home)).toMatchObject({ status: 200, body: false });
  const edited = old.replace("## Review", "## Reviews");
  expect((await t.request("approveAssistantSettings", id, edited)).status).toBe(200);
  expect(await t.request("getAssistantPresetUpdated", t.home)).toMatchObject({ body: false });

  // The dialog doesn't show a waiting update, so approving there leaves it for Settings.
  t.store.compareCodingPreset(t.home, 1);
  const next = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "instructions", text: edited + "\nMine." } });
  await t.request("reviewAssistantSettings", next.id);
  expect((await t.request("approveAssistantSettings", next.id, edited + "\nMine.", undefined, CODING_PRESET_VERSION)).status).toBe(200);
  expect(await t.request("getAssistantPresetUpdated", t.home)).toMatchObject({ body: true });
  expect((await t.request("keepAssistantInstructions", t.home, 1)).status).toBe(500);
  expect((await t.request("keepAssistantInstructions", t.home, CODING_PRESET_VERSION)).status).toBe(200);
  expect(await t.request("getAssistantPresetUpdated", t.home)).toMatchObject({ body: false });
  expect(t.backend.getAssistantInstructions(t.home)).toBe(edited + "\nMine.");
});

it("keeps preset lines deleted while reviewing a new assistant deleted", async () => {
  const t = await fixture();
  const old = readFileSync(join(import.meta.dirname, "../test/codingPreset1.txt"), "utf8");
  const { id } = t.propose("propose_assistant_settings", { primaryId: null, change: { action: "create", name: "Second", preset: "coding" } });
  const { body } = await t.request("reviewAssistantSettings", id) as { body: { home: string } };
  expect((await t.request("approveAssistantSettings", id, old, "Second", CODING_PRESET_VERSION)).status).toBe(200);
  expect(t.backend.getAssistantInstructions(body.home)).toBe(old);
});

it("cancels from a paired phone, which frees the assistant for the next proposal", async () => {
  const t = await fixture();
  const first = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "First" } });
  const other = await t.start();
  // While one waits, another is refused with what to do rather than a bare "unavailable".
  const blocked = await t.ask("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Second" } }, other);
  expect(JSON.stringify(blocked)).toContain("approve or cancel it in Nimis on the Mac or from a paired phone");
  expect((await t.request("cancelAssistantSettings", first.id)).status).toBe(200);
  const declined = await first.result;
  expect(declined.isError).toBe(true);
  expect(JSON.stringify(declined)).toContain("Assistant settings not approved.");
  expect(t.backend.getAssistantPreferences(t.home).items).toEqual([]);
  const next = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Second" } }, other);
  await t.request("reviewAssistantSettings", next.id);
  expect((await t.request("approveAssistantSettings", next.id, "Second")).status).toBe(200);
  expect((await next.result).isError).toBeFalsy();
  expect(t.backend.getAssistantPreferences(t.home).items).toEqual(["Second"]);
});

it("keeps browser profile switches for the Mac but lets the phone cancel them", async () => {
  const t = await fixture();
  const { result, id } = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "profile", field: "browserProfile", value: "off" } });
  for (const [name, args] of [["reviewAssistantSettings", []], ["approveAssistantSettings", ["off"]]] as const) {
    expect(await t.request(name, id, ...args)).toEqual({ status: 500, body: { error: expect.stringMatching(/on the Mac/) } });
  }
  // Not reviewed: the phone's attempt never reached the backend.
  expect(() => t.backend.approveAssistantSettings(id, "off")).toThrow(/No reviewed proposal/);
  expect((await t.request("cancelAssistantSettings", id)).status).toBe(200);
  expect((await result).isError).toBe(true);
  expect(t.backend.getAssistantBrowserProfile(t.home, t.assistant).profile).not.toBe("off");
});

it("reviews and applies an edited worker role from a paired phone", async () => {
  const t = await fixture();
  const { result, id, card } = t.propose("propose_worker_role", { role: { projectId: null, name: "Docs", text: "Proposed" } });
  const edited: TemplateInput = { ...card.roleProposal!.draft, text: "Edited on the phone" };
  expect((await t.request("approveWorkerRole", id, edited)).status).toBe(200);
  expect((await result).isError).toBeFalsy();
  expect(t.backend.listTemplates()).toMatchObject([{ kind: "role", name: "Docs", text: "Edited on the phone" }]);
  // A role can be cancelled from the phone too, as before.
  const second = t.propose("propose_worker_role", { role: { projectId: null, name: "Tests", text: "Proposed" } });
  expect((await t.request("resolveApproval", second.id, false)).status).toBe(200);
  expect((await second.result).isError).toBe(true);
  expect(t.backend.listTemplates()).toHaveLength(1);
});

it("refuses proposals it can't scope: unknown ids, other approvals' calls, unpaired devices and an unwired host", async () => {
  const t = await fixture();
  const { result, id } = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Draft" } });
  const unpaired = await call(t.phone, "reviewAssistantSettings", [id]);
  expect(unpaired.status).toBe(401);
  expect(await t.request("reviewAssistantSettings", "missing")).toEqual({ status: 500, body: { error: "This proposal is no longer pending." } });
  // The proposal's own id never resolves it through the ordinary approval path.
  expect((await t.request("resolveApproval", id, true)).status).toBe(500);
  expect(t.backend.pendingApprovals().map(a => a.id)).toEqual([id]);
  t.backend.cancelAssistantSettings(id);
  await result;

  // Nor does an ordinary tool approval's id pass as a proposal.
  expect(t.backend.remoteProposal("missing")).toBeUndefined();
});

it("hides a proposal whose thread is local only", async () => {
  const t = await fixture();
  const { result, id } = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Draft" } });
  const hidden = vi.spyOn(t.store, "isLocalOnly").mockImplementation(thread => thread === t.ordinary);
  for (const name of ["reviewAssistantSettings", "cancelAssistantSettings"]) {
    expect(await t.request(name, id)).toEqual({ status: 500, body: { error: "This proposal is no longer pending." } });
  }
  hidden.mockRestore();
  expect(t.backend.pendingApprovals().map(a => a.id)).toEqual([id]);
  t.backend.cancelAssistantSettings(id);
  await result;
});

it("creates a new assistant from a paired phone with the name edited there", async () => {
  const t = await fixture();
  const { result, id } = t.propose("propose_assistant_settings", { primaryId: null, change: { action: "create", name: "Suggested", preset: "blank" } });
  const review = await t.request("reviewAssistantSettings", id);
  expect(review).toMatchObject({ status: 200, body: { action: "create", name: "Suggested" } });
  const { primaryId } = review.body as { primaryId: string };
  expect((await t.request("approveAssistantSettings", id, "", "Named on the phone")).status).toBe(200);
  expect((await result).isError).toBeFalsy();
  expect(t.store.getThread(primaryId)).toMatchObject({ assistant: true, title: "Named on the phone", permissionMode: "plan" });
});

it("sends the waiting notice only as the attention rules and preview setting allow", async () => {
  const t = await fixture();
  const notices = () => t.fetch.mock.calls.map(c => JSON.stringify(c));
  const settle = async (p: { id: string; result: Promise<unknown> }) => {
    if (t.backend.pendingApprovals().some(a => a.id === p.id && a.roleProposal)) t.backend.resolveApproval(p.id, false);
    else t.backend.cancelAssistantSettings(p.id);
    await p.result;
  };
  // No topic: nothing is sent.
  await settle(t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Draft" } }));
  expect(t.fetch).not.toHaveBeenCalled();
  await t.backend.updateSettings({ ntfyTopic: "https://ntfy.example.invalid/fixture" });
  // A worker role is announced too.
  await settle(t.propose("propose_worker_role", { role: { projectId: null, name: "Docs", text: "Proposed" } }));
  await waitFor(() => t.fetch.mock.calls.length === 1, "role notice");
  expect(notices()[0]).toContain("Worker role proposal waiting. Review it in Nimis on your Mac or paired phone.");
  // A browser profile switch points at the Mac only.
  await settle(t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "profile", field: "browserProfile", value: "off" } }));
  await waitFor(() => t.fetch.mock.calls.length === 2, "browser notice");
  expect(notices()[1]).toContain("Assistant settings proposal waiting. Review it in Nimis on your Mac.");
  // Hidden previews keep the thread's title and the proposal out of the notification.
  await t.backend.updateSettings({ alertPreview: false });
  await settle(t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Draft" } }));
  await waitFor(() => t.fetch.mock.calls.length === 3, "hidden notice");
  expect(notices()[2]).toContain(hiddenPreview);
  expect(notices()[2]).not.toContain("proposal");
  // The assistant's own proposals are announced, until its decision rule silences them.
  await t.backend.updateSettings({ alertPreview: true });
  await settle(t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Draft" } }, t.assistant));
  await waitFor(() => t.fetch.mock.calls.length === 4, "assistant notice");
  await t.backend.updateSettings({ attentionMode: "focus",
    attentionRules: { [t.home]: { ...defaultAttentionRules, focus: { routine: "silent", decision: "silent" } } } });
  await settle(t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Draft" } }, t.assistant));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(t.fetch).toHaveBeenCalledTimes(4);
});
