import { expect, it, vi } from "vitest";
import { makeBackend, tempDir, waitFor } from "../test/helpers";
import type { CaptureRequest } from "@shared/captureDestination";
import { transferCapture } from "../renderer/src/captureTransfer";

const image = { kind: "upload", name: "demo.png", mediaType: "image/png", data: "iVBORw0KGgo=" } as const;

async function setup() {
  const t = await makeBackend(tempDir());
  await t.backend.updateSettings({ voiceModel: "base.en" });
  const first = await t.backend.createAssistant({});
  const second = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  const speech = vi.fn(async (_audio: string, _id: string) => "Synthetic note");
  const capture = (request: CaptureRequest, device = "phone") => t.backend.capture(request, device, speech);
  const choices = async () => (await capture({ op: "choices" })).choices!;
  const selected = (await choices()).find(c => c.assistantId === second.projectId)!;
  expect(selected).toMatchObject({ name: "Second", assistantId: second.projectId });
  const target = { scopeId: selected.scopeId, assistantId: selected.assistantId };
  return { ...t, first, second, speech, capture, choices, selected, target };
}

it("transcribes and sends only to the previewed non-default assistant", async () => {
  const t = await setup();
  try {
    const api = { capture: t.capture };
    t.speech.mockRejectedValueOnce(new Error("private service details"));
    expect(await transferCapture(api, t.selected, { op: "transcribe", audio: "failed" }, () => true))
      .toEqual({ ok: false, speechFailed: true });
    const note = await transferCapture(api, t.selected, { op: "transcribe", audio: "synthetic" }, () => true);
    expect(t.speech).toHaveBeenCalledWith("synthetic", t.second.id);
    expect(note.transcript).toBe("Synthetic note");
    expect(t.runnersCreated()).toBe(0);
    expect(await transferCapture(api, t.selected, { op: "send", text: note.transcript!, image }, () => true)).toEqual({ ok: true });
    await waitFor(() => t.results(t.second.id).length > 0, "capture reply");
    expect(t.backend.getEvents(t.second.id).map(e => e.event)).toContainEqual(expect.objectContaining({
      kind: "user", text: note.transcript, attachments: [expect.objectContaining({ mediaType: "image/png" })],
    }));
    expect(t.backend.getEvents(t.first.id)).toEqual([]);
  } finally { await t.backend.shutdown(); }
});

it("drops a transcript when disabled mid-transcription and stops subsequent transfers before payload", async () => {
  const t = await setup();
  try {
    const { target, selected } = t;
    t.speech.mockImplementationOnce(async () => {
      t.store.setSetting(t.store.assistantKey("assistantDisabled", target.assistantId), true);
      return "must stay hidden";
    });
    expect(await t.capture({ op: "transcribe", target, audio: "synthetic" })).toEqual({ ok: false });
    const api = { capture: vi.fn(t.capture) };
    for (const payload of [{ op: "send", text: "draft", image }, { op: "transcribe", audio: "samples" }] as const) {
      expect(await transferCapture(api, selected, payload, () => true)).toEqual({ ok: false });
    }
    expect(api.capture.mock.calls).toEqual([[{ op: "check", operation: "send", target }], [{ op: "check", operation: "transcribe", target }]]);
    expect(t.runnersCreated()).toBe(0);
  } finally { await t.backend.shutdown(); }
});

it("rejects another pairing and a private replacement after preflight without metadata or fallback", async () => {
  const t = await setup();
  try {
    const { target, second } = t;
    const send = { op: "send", target, text: "draft", image } as const;
    expect(await t.capture(send, "other")).toEqual({ ok: false });
    expect(await t.backend.capture(send, undefined, t.speech)).toEqual({ ok: false });
    expect(await t.capture({ op: "check", operation: "send", target })).toEqual({ ok: true });
    t.store.deleteThread(second.id);
    t.store.insertThread({ ...second, id: "replacement", privacy: "private" });
    expect((await t.choices()).map(c => c.assistantId)).toEqual([t.first.projectId]);
    expect(await t.capture(send)).toEqual({ ok: false });
    expect(await t.capture({ op: "transcribe", target, audio: "samples" })).toEqual({ ok: false });
    expect(t.speech).not.toHaveBeenCalled();
    expect(t.runnersCreated()).toBe(0);
    expect(t.backend.getEvents(t.first.id)).toEqual([]);
  } finally { await t.backend.shutdown(); }
});

it("does not transfer content if disconnected or dismissed during preflight", async () => {
  const t = await setup();
  try {
    let online = true;
    const capture = vi.fn(async (request: CaptureRequest) => {
      const result = await t.capture(request);
      online = false;
      return result;
    });
    expect(await transferCapture({ capture }, t.selected, { op: "send", text: "draft", image }, () => online)).toEqual({ ok: false });
    expect(capture.mock.calls).toEqual([[{ op: "check", operation: "send", target: t.target }]]);
  } finally { await t.backend.shutdown(); }
});

it("rejects session commands with or without images, then accepts a screenshot alone", async () => {
  const t = await setup();
  try {
    const { target } = t;
    for (const data of ["YmFk", image.data + "A".repeat(5 * 1024 * 1024)]) {
      expect(await t.capture({ op: "send", target, text: "", image: { ...image, data } })).toEqual({ ok: false });
    }
    for (const text of [" /compact keep this note", "/model", "/clear"]) {
      for (const attachment of [undefined, image]) {
        expect(await t.capture({ op: "send", target, text, image: attachment })).toEqual({ ok: false });
      }
    }
    expect(t.runnersCreated()).toBe(0);
    expect(await t.capture({ op: "send", target, text: "", image })).toEqual({ ok: true });
    await waitFor(() => t.results(t.second.id).length > 0, "screenshot reply");
    expect(t.backend.getEvents(t.second.id).map(e => e.event)).toContainEqual(expect.objectContaining({
      kind: "user", attachments: [expect.objectContaining({ mediaType: "image/png" })],
    }));
    expect(t.backend.getEvents(t.first.id)).toEqual([]);
  } finally { await t.backend.shutdown(); }
});

it("checks voice input before upload and again when audio arrives", async () => {
  const t = await setup();
  try {
    const api = { capture: vi.fn(t.capture) };
    const target = t.target;
    expect(await t.capture({ op: "check", operation: "transcribe", target })).toEqual({ ok: true });
    await t.backend.updateSettings({ voiceModel: "off" });
    const payload = { op: "transcribe", audio: "synthetic" } as const;
    expect(await t.capture({ ...payload, target })).toEqual({ ok: false });
    expect(await transferCapture(api, t.selected, payload, () => true)).toEqual({ ok: false });
    expect(api.capture.mock.calls).toEqual([[{ op: "check", operation: "transcribe", target }]]);
    expect(t.speech).not.toHaveBeenCalled();
    expect(await t.capture({ op: "check", operation: "send", target })).toEqual({ ok: true });
  } finally { await t.backend.shutdown(); }
});
