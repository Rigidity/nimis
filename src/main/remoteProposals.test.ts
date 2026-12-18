// A paired phone reviews, edits, applies and cancels assistant settings and worker role proposals
// through remote access, against the real backend and handlers, as the Mac does.
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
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

async function fixture(wired = true) {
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
    store, serveApp: (_req, res) => res.end(), onChange: () => {},
    ...(wired && { proposal: (id: string) => backend.remoteProposal(id) }),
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
    const { id } = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", permissionMode: "default" });
    await waitFor(() => sessions.has(id), "session ready");
    return id;
  };
  const assistant = await backend.createAssistant({ permissionMode: "default" });
  const ordinary = await start();
  const propose = (tool: NimisToolName, args: Record<string, unknown>, from = ordinary) => {
    const result = sessions.get(from)!.nimis.call(tool, args);
    const card = backend.pendingApprovals().at(-1)!;
    return { result, id: card.id, card };
  };
  return { ...t, fetch, phone, cookie, request, start, assistant: assistant.id, home: assistant.projectId, ordinary, propose };
}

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

it("cancels from a paired phone, which frees the assistant for the next proposal", async () => {
  const t = await fixture();
  const first = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "First" } });
  const other = await t.start();
  // While one waits, another is refused with what to do rather than a bare "unavailable".
  const blocked = await t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Second" } }, other).result;
  expect(JSON.stringify(blocked)).toContain("approve or cancel it in Nimis on the Mac or from a paired phone");
  expect((await t.request("cancelAssistantSettings", first.id)).status).toBe(200);
  const declined = await first.result;
  expect(declined.isError).toBe(true);
  expect(JSON.stringify(declined)).toContain("Assistant settings not approved. The user denied this tool call.");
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

  const unwired = await fixture(false);
  const pending = unwired.propose("propose_assistant_settings", { primaryId: unwired.assistant, change: { action: "add", text: "Draft" } });
  for (const name of ["reviewAssistantSettings", "cancelAssistantSettings"]) {
    expect(await unwired.request(name, pending.id)).toEqual({ status: 500, body: { error: "Unavailable." } });
  }
  expect(unwired.backend.pendingApprovals().map(a => a.id)).toEqual([pending.id]);
  unwired.backend.cancelAssistantSettings(pending.id);
  await pending.result;
});

it("hides a proposal whose thread is local only", async () => {
  const t = await fixture();
  const { result, id } = t.propose("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Draft" } });
  const hidden = vi.spyOn(t.store, "isLocalOnly").mockImplementation(thread => thread === t.ordinary);
  for (const name of ["reviewAssistantSettings", "cancelAssistantSettings"]) {
    expect(await t.request(name, id)).toEqual({ status: 500, body: { error: "Unavailable." } });
  }
  hidden.mockRestore();
  expect(t.backend.pendingApprovals().map(a => a.id)).toEqual([id]);
  t.backend.cancelAssistantSettings(id);
  await result;
});
