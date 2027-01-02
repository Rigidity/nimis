// What agents can do on the dashboard: ask, decide for now, look and close, and what they can't.
import { describe, expect, it, vi } from "vitest";
import { MAX_CLOSED_SHOWN, type QuestionItem } from "@shared/dashboard";
import { replyText, type PermissionMode, type Settings, type ThreadEvent } from "@shared/types";
import { joinReply, referenceText, replyBlock } from "@shared/messageRefs";
import { askBack, holdNextTurn, makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { ImageFiles } from "./images";
import { MAX_ASKED, MAX_ASKED_ASSISTANT, questionBody, says } from "./dashboardAgents";
import { nimisMcp, type NimisToolName } from "./mcp";
import type { RunnerHooks } from "./runner";

const ask = {
  question: "Should guests still see a booking after they cancel it?", context: "The cancellation email links to the booking page.",
  options: [{ label: "Keep it", consequence: "Their list gets longer." }, { label: "Hide it", consequence: "The email link stops working." }],
  recommended: "Keep it", why: "The link keeps working.", held: "Cancellation emails",
};
const noImages = { question: "none", options: ["none", "none"] };
const { held: _, ...unheld } = ask;
const now = { costNow: "One short turn", costLater: "Moving files", until: "merge" as const };
const choice = { ...unheld, decidedForNow: now };

async function setup(settings: Partial<Settings> = { questionModes: { agents: "decide", own: "dashboard" } }) {
  const t = await makeProject();
  await t.backend.updateSettings(settings);
  const start = async (prompt = "hello", lead?: string, permissionMode: PermissionMode = "bypassPermissions") => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode }, lead);
    await waitFor(() => t.statusOf(id) === "idle" && (!lead || t.statusOf(lead) === "idle"), `${prompt} to finish`);
    return id;
  };
  const call = async (thread: string, name: NimisToolName, input: object) => {
    const { content: [{ text }], isError } = await nimisMcp(t.backend, thread).call(name, input as Record<string, unknown>, { toolUseId: "toolu_1" });
    return isError ? { error: text } : JSON.parse(text);
  };
  const item = (id: string) => t.store.dashboard.get(id) as QuestionItem;
  return { ...t, start, call, item, answer: (id: string, pick: string | null, note?: string) => t.backend.dashboard.answer({ id, revision: item(id).revision, choice: pick, note }) };
}

describe("ask_user", () => {
  it("records a question and lets the agent carry on", async () => {
    const t = await setup();
    const id = await t.start();
    const asked = await t.call(id, "ask_user", { ...ask, question: "Should guests still see\n a booking?", carryingOn: "Receipts" });
    expect(asked).toEqual({ images: noImages, itemId: expect.any(String), note: "Recorded, not answered. Carry on with work that doesn't depend on this. If none is left, say what's held and finish your turn." });
    expect(t.item(asked.itemId)).toMatchObject({
      state: "open", threadId: id, projectName: t.project.name, toolUseId: "toolu_1", revision: 1, pr: null, stage: null,
      body: { question: "Should guests still see a booking?", held: "Cancellation emails", carryingOn: "Receipts", decided: null },
    });
    expect(t.backend.pendingApprovals()).toEqual([]);
  });

  const png = {
    kind: "upload", name: "original.png", mediaType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC",
  } as const;

  it("keeps image numbers stable through a steer and never reuses an answer for different visuals", async () => {
    const t = await setup();
    const id = await t.start();
    const other = await t.start("Other");
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendUserMessage(id, "Compare", [png]);
    t.backend.sendUserMessage(id, "Next", [{ ...png, data: png.data + "AAAA" }]);
    await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "steer");
    const { itemId } = await t.call(id, "ask_user", { ...ask, image: { source: "attachment", number: 1, alt: "Booking" } });
    const [item] = t.backend.dashboard.snapshot().items;
    const file = item.images![0].file;
    expect(t.backend.toolImage(id, file)).toBe("data:image/png;base64," + png.data);
    expect(t.backend.toolImage(other, file)).toBeNull();
    expect(JSON.stringify(item)).not.toContain(png.data);
    release();
    await waitFor(() => t.statusOf(id) === "idle", "both messages read");
    t.answer(itemId, "Hide it");
    await waitFor(() => t.statusOf(id) === "idle", "answer delivered");
    const next = await t.call(id, "ask_user", ask);
    expect(next.itemId).toEqual(expect.any(String));
    expect(next.itemId).not.toBe(itemId);
    expect(t.item(next.itemId).state).toBe("open");
  });

  it("refuses ambiguous positions when a message or tool result lost an image", async () => {
    const t = await setup();
    const id = await t.start();
    const release = holdNextTurn(t.runners[0]);
    const read = vi.spyOn(ImageFiles.prototype, "readBase64").mockReturnValueOnce(null);
    t.backend.sendUserMessage(id, "Compare", [png, { ...png, data: png.data + "AAAA" }]);
    read.mockRestore();
    const save = vi.spyOn(ImageFiles.prototype, "save").mockReturnValueOnce(null);
    const image = { type: "image", mimeType: "image/png", data: png.data };
    feedSdk(t.backend, id, { type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "read", content: [image, image] },
    ] } });
    save.mockRestore();
    for (const source of ["attachment", "tool"]) {
      expect((await t.call(id, "ask_user", { ...ask, image: { source, number: 1, alt: "Booking" } })).error).toMatch(/missing/);
    }
    expect(t.backend.dashboard.snapshot().items).toEqual([]);
    release();
  });

  it("starts fresh image lists when a steer runs as the next turn", async () => {
    const t = await setup();
    const id = await t.start();
    const send = vi.spyOn(t.runners[0], "send").mockImplementation(() => {});
    t.backend.sendUserMessage(id, "Compare", [png]);
    t.backend.sendUserMessage(id, "Next", [{ ...png, data: png.data + "AAAA" }]);
    await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "steer");
    const screenshot = (data: string) => feedSdk(t.backend, id, { type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "read", content: [{ type: "image", mimeType: "image/png", data }] },
    ] } });
    screenshot(png.data);
    feedSdk(t.backend, id, { type: "result", subtype: "success", is_error: false, user_message_uuid: send.mock.calls[0][1] });
    expect(() => t.backend.numberedImage(id, "tool", 1).file).toThrow(/No saved image/);
    screenshot(png.data + "BBBB");
    expect(t.backend.toolImage(id, t.backend.numberedImage(id, "tool", 1).file)).toBe("data:image/png;base64," + png.data + "BBBB");
    expect(t.backend.toolImage(id, t.backend.numberedImage(id, "attachment", 1).file)).toBe("data:image/png;base64," + png.data + "AAAA");
    send.mockRestore();
  });

  it("excludes screenshots between a saved follow-up and its redispatch on recovery", async () => {
    const t = await setup();
    const id = await t.start();
    t.store.appendEvent(id, { kind: "user", text: "Compare", uuid: "followup" });
    t.store.appendEvent(id, { kind: "tool-results", results: [
      { toolId: "old", text: "", isError: false, images: [{ mediaType: "image/png", file: "old.png" }] },
    ] });
    const release = holdNextTurn(t.runners[0]);
    t.backend["startTurn"](id, "Compare", "followup");
    const illustrated = { ...ask, image: { source: "tool", number: 1, alt: "Current toolbar" } };
    expect((await t.call(id, "ask_user", illustrated)).error).toMatch(/No saved image/);
    feedSdk(t.backend, id, { type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "new", content: [{ type: "image", mimeType: "image/png", data: png.data }] },
    ] } });
    const { itemId } = await t.call(id, "ask_user", illustrated);
    expect(t.backend.toolImage(id, t.item(itemId).images![0].file)).toBe("data:image/png;base64," + png.data);
    release();
  });

  it("pins question and choice images to this turn and the main agent's tool results", async () => {
    const t = await setup();
    const id = await t.start();
    const result = (suffix: string, agent?: string) => feedSdk(t.backend, id, {
      type: "user", parent_tool_use_id: agent ?? null, message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "read", content: [{ type: "image", mimeType: "image/png", data: png.data + suffix }] },
      ] },
    });
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendUserMessage(id, "Compare", [png]);
    result("CCCC", "helper");
    result("AAAA");
    result("BBBB");
    const image = { source: "attachment", number: 1, alt: "Original toolbar" };
    const options = ask.options.map((o, i) => ({ ...o, image: { source: "tool", number: i + 1, alt: i ? "Rocket" : "Ship" } }));
    const illustrated = { ...ask, image, options };
    const { itemId, images } = await t.call(id, "ask_user", illustrated);
    expect(images).toEqual({ question: "saved", options: ["saved", "saved"] });
    expect((await t.call(id, "list_dashboard", {})).items[0].images).toEqual(images);
    const missing = vi.spyOn(ImageFiles.prototype, "path").mockReturnValueOnce(null);
    expect((await t.call(id, "list_dashboard", {})).items[0].images).toEqual({ ...images, question: "unavailable" });
    missing.mockRestore();
    result("DDDD");
    const saved = t.item(itemId);
    expect(saved.images).toEqual([
      { file: expect.stringMatching(/^[a-f0-9]{64}\.png$/), alt: image.alt, option: null },
      { file: expect.stringMatching(/^[a-f0-9]{64}\.png$/), alt: "Ship", option: ask.options[0].label },
      { file: expect.stringMatching(/^[a-f0-9]{64}\.png$/), alt: "Rocket", option: ask.options[1].label },
    ]);
    expect(t.backend.toolImage(id, saved.images![1].file)).toBe("data:image/png;base64," + png.data + "AAAA");
    expect(t.backend.toolImage(id, saved.images![2].file)).toBe("data:image/png;base64," + png.data + "BBBB");
    expect(JSON.stringify(saved.body)).not.toMatch(/\.png|Original toolbar|Ship|Rocket/);
    expect(JSON.stringify(await t.call(id, "list_dashboard", { scope: "all" }))).not.toMatch(/\.png|Original toolbar|Ship|Rocket/);
    const reversed = options.toReversed().map(o => ({ ...o, label: o.label.toUpperCase() }));
    expect(await t.call(id, "ask_user", { ...illustrated, options: reversed })).toMatchObject({ itemId, images });
    const swapped = options.map((o, i) => ({ ...o, image: options[1-i].image }));
    const another = await t.call(id, "ask_user", { ...illustrated, options: swapped });
    expect(another.itemId).toEqual(expect.any(String));
    expect(another.itemId).not.toBe(itemId);
    for (const bad of [{ path: "/tmp/x.png" }, { source: undefined }, { url: "https://example.org" }, { threadId: id }, { alt: " " },
      { number: 0 }, { number: 2 }, { alt: "See ghp_abcdefghij0123456789" }]) {
      expect(await t.call(id, "ask_user", { ...illustrated, itemId, image: { ...image, ...bad } })).toHaveProperty("error");
    }
    expect(t.item(itemId)).toEqual(saved);
    release();
    await waitFor(() => t.statusOf(id) === "idle", "the turn to end");
    expect((await t.call(id, "ask_user", { ...illustrated, itemId })).error).toMatch(/active turn/);
    const removed = { ...ask, image: null, options: ask.options.map(o => ({ ...o, image: null })) };
    expect(await t.call(id, "ask_user", { ...removed, itemId })).toMatchObject({ itemId, images: noImages });
    expect((await t.call(id, "list_dashboard", {})).items.find((i: { itemId: string }) => i.itemId === itemId).images).toEqual(noImages);
    expect(t.item(itemId).images).toBeUndefined();
    expect(t.item(itemId).revision).toBe(2);
  });

  it("records a choice made for now, and whether the user told it to make it", async () => {
    const t = await setup();
    const lead = await t.start("lead");
    const worker = await t.start("worker", lead);
    const made = await t.call(worker, "ask_user", { ...choice, pr: "https://github.com/acme/harbor/pull/7" });
    expect(made.note).toMatch(/^Recorded as your choice for now, not the user's approval\./);
    expect(t.item(made.itemId)).toMatchObject({ leadId: lead, pr: "acme/harbor#7", stage: "cheap", body: { held: null, decided: { ...now, instructed: false, reliedOnBy: [] } } });
    expect((await t.call(lead, "ask_user", choice)).error).toMatch(/The user makes the choices in this thread/);
    const told = await t.call(lead, "ask_user", { ...choice, userRequested: true });
    expect(t.item(told.itemId).body.decided!.instructed).toBe(true);
  });

  it("follows the thread's setting, and Plan mode over it", async () => {
    const t = await setup({ questionModes: { agents: "ask", own: "ask" } });
    const id = await t.start();
    expect((await t.call(id, "ask_user", ask)).error).toMatch(/wants this thread to stop and ask/);
    const { itemId } = await t.call(id, "ask_user", { ...ask, userRequested: true });
    // What's already there can still be put right.
    expect(await t.call(id, "ask_user", { ...ask, itemId, why: "It's simpler." })).toMatchObject({ itemId });
    t.backend.dashboard.setMode(id, "decide");
    expect(await t.call(id, "ask_user", choice)).toMatchObject({ itemId });
    expect(await t.call(id, "ask_user", { ...choice, question: "Which first?" })).toMatchObject({ note: expect.stringContaining("your choice for now") });
    t.store.updateThread(id, { permissionMode: "plan" });
    expect((await t.call(id, "ask_user", { ...ask, question: "Third?", userRequested: true })).error).toMatch(/In Plan mode/);
    // It can still reply to what the user asks back.
    expect(await t.call(id, "ask_user", { ...ask, itemId, reply: "Guests asked for it." })).toMatchObject({ itemId });
  });

  it("is about the one PR the thread implements unless it says otherwise", async () => {
    const t = await setup();
    const id = await t.start();
    await t.backend.addLink(id, "https://github.com/acme/harbor/pull/12", "implementing");
    await t.backend.addLink(id, "https://github.com/acme/harbor/pull/13", "reviewing");
    const pr = async (question: string, more = {}) => {
      const result = await t.call(id, "ask_user", { ...ask, question, ...more });
      return result.error ?? t.item(result.itemId).pr;
    };
    expect(await pr("One?")).toBe("acme/harbor#12");
    expect(await pr("Two?", { pr: "#13" })).toBe("acme/harbor#13");
    expect(await pr("Three?", { pr: "#99" })).toMatch(/^pr: give a pull request/);
    await t.backend.addLink(id, "https://github.com/acme/harbor/pull/14", "implementing");
    expect(await pr("Four?")).toBeNull();
  });

  it("doesn't ask twice, and gives the answer it already has", async () => {
    const t = await setup();
    const id = await t.start();
    const { itemId } = await t.call(id, "ask_user", ask);
    expect(await t.call(id, "ask_user", { ...ask, question: "should guests still see a  booking after they cancel it?" })).toEqual({ images: noImages, itemId, note: expect.stringContaining("already on the dashboard and unanswered") });
    t.answer(itemId, "Hide it", "for guests");
    await waitFor(() => t.statusOf(id) === "idle", "the answer's turn");
    expect(await t.call(id, "ask_user", ask)).toEqual({ images: noImages, itemId, note: "The user already answered this: Hide it — for guests. To ask what's still open, pass this itemId." });
    // With other choices, or about another PR, it's another question.
    const others = await t.call(id, "ask_user", { ...ask, pr: "acme/harbor#1", options: [...ask.options, { label: "Grey it out", consequence: "Both work." }] });
    expect(others.itemId).not.toBe(itemId);
    t.answer(others.itemId, "Keep it");
    await waitFor(() => t.statusOf(id) === "idle", "that answer's turn");
    expect((await t.call(id, "ask_user", { ...ask, pr: "acme/harbor#2", options: [...ask.options, { label: "Grey it out", consequence: "Both work." }] })).itemId).not.toBe(others.itemId);
    expect(await t.call(id, "ask_user", { ...ask, itemId, question: "And hosts?" })).toMatchObject({ itemId });
    expect(t.item(itemId)).toMatchObject({ state: "open", revision: 2, body: { question: "And hosts?" } });
    // Another thread's own question is another question.
    const other = await t.start("other");
    expect((await t.call(other, "ask_user", ask)).itemId).not.toBe(itemId);
    expect((await t.call(other, "ask_user", { ...ask, itemId })).error).toMatch(/Only the thread that asked/);
  });

  it.each([false, true])("applies the open question limit to optional Codex questions (assistant %s)", async assistant => {
    const t = await setup();
    await t.backend.updateSettings({ providers: ["codex"] });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider: "codex" });
    await waitFor(() => t.statusOf(id) === "idle", "Codex thread");
    if (assistant) t.store["db"].prepare("UPDATE threads SET assistant = 1 WHERE id = ?").run(id);
    const max = assistant ? MAX_ASKED_ASSISTANT : MAX_ASKED;
    const { itemId } = await t.call(id, "ask_user", ask);
    const route = (...titles: string[]) => t.backend.dashboardAgents.routeOptional(id, { type: "text", text: "",
      optionalQuestions: titles.map(title => ({ title, options: ["Hide it", "Keep it"] })) });
    route(...Array.from({ length: max - 1 }, (_, i) => `Number ${i}?`));
    const blocks = [route(ask.question, "One more?")].flat();
    expect(blocks).toMatchObject([
      { dashboardQuestionId: itemId }, { text: expect.stringContaining("too many") }, { optionalQuestions: [{ title: "One more?" }] },
    ]);
    expect(replyText({ kind: "reply", blocks }, "\n\n")).toContain("One more?\n- Hide it\n- Keep it");
    expect(t.store.dashboard.open({ threadId: id })).toHaveLength(max);
    t.store.dashboard.close(itemId, "withdrawn", Date.now());
    expect(t.backend.dashboardAgents.routeOptional(id, { type: "text", text: "", optionalQuestions: [
      { title: "Which?", options: ["Use blue", "Use  blue"] }, { title: "Use 0ac124b?" },
    ] })).toMatchObject([{ text: expect.stringContaining("look the same") }, { text: expect.stringContaining("Which?") },
      { text: expect.stringContaining("identifier") }]);
    const long = "One more? " + "Longer native context. ".repeat(10).trim();
    expect(route("token=abcdef123456", long)).toMatchObject([
      { text: expect.stringContaining("private"), optionalQuestions: [{ title: "token=abcdef123456" }] }, { dashboardQuestionId: expect.any(String) },
    ]);
    expect(t.store.dashboard.open({ threadId: id })).toHaveLength(max);
  });

  it("limits what's open per kind, more for an assistant", async () => {
    const t = await setup();
    const id = await t.start();
    const fill = (thread: string, n: number, body: object, at = 0) =>
      Promise.all(Array.from({ length: n }, (_, i) => t.call(thread, "ask_user", { ...body, question: `Number ${at + i}?`, userRequested: true })));
    const [{ itemId }] = await fill(id, MAX_ASKED, ask);
    const refused = await t.call(id, "ask_user", ask);
    expect(refused.error).toMatch(/You have 3 questions open, the most a thread can\.[^]*"Number 0\?" \([^]*native question tool/);
    expect((await fill(id, MAX_ASKED, choice, 10)).every((r) => r.itemId)).toBe(true);
    expect((await t.call(id, "ask_user", { ...choice, userRequested: true })).error).toMatch(/You have 3 choices made for now open/);
    t.store.dashboard.close(itemId, "withdrawn", Date.now());
    expect(await t.call(id, "ask_user", ask)).toHaveProperty("itemId");
    t.store["db"].prepare("UPDATE threads SET assistant = 1 WHERE id = ?").run(id);
    const more = await fill(id, MAX_ASKED_ASSISTANT - MAX_ASKED, ask, 20);
    expect(more.every((r) => r.itemId)).toBe(true);
    expect((await fill(id, 1, ask, 50))[0].error).toMatch(/You have 12 questions/);
  });

  it("tells it what the user said first, when it hasn't heard yet", async () => {
    const t = await setup({ questionModes: { agents: "decide", own: "decide" } });
    const id = await t.start();
    const { itemId } = await t.call(id, "ask_user", choice);
    t.backend.dashboard.answer({ id: itemId, revision: 1, choice: "Keep it" });
    expect((await t.call(id, "ask_user", { ...choice, itemId, why: "New reason." })).error).toMatch(/Nothing changed yet, since the user has answered this: Keep it/);
    expect(t.item(itemId)).toMatchObject({ state: "closed", answer: { delivery: "sent" } });
    expect(await t.call(id, "ask_user", { ...choice, itemId, why: "New reason." })).toMatchObject({ itemId });
  });

  it("names the field to fix", () => {
    const error = (args: object) => {
      try {
        questionBody(args as never, false);
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };
    const two = (a: string, b: string) => ({ options: [{ label: a, consequence: "x" }, { label: b, consequence: "y" }], recommended: a });
    expect([
      { ...ask, question: "Tell me about bookings" }, { ...ask, ...two("Keep it", "keep  it") }, { ...ask, ...two("Keep it", "Other") }, { ...ask, recommended: "Neither" },
      unheld, { ...choice, held: "Emails" }, { ...choice, decidedForNow: { costNow: "x", until: "merge" } }, { ...choice, decidedForNow: { ...now, until: "step" } },
      { ...ask, context: "The token: hunter2hunter2 is used" }, { ...ask, why: "See ghp_abcdefghij0123456789" }, { ...ask, held: "Work in 11111111-2222-4333-8444-555555555555" }, { ...ask, context: "Since abc1234" },
    ].map((args) => error(args)?.split(/[: ]/)[0])).toEqual([
      "question", "options", "options", "recommended", "held", "held", "decidedForNow.costLater", "decidedForNow.step", "context", "why", "held", "context",
    ]);
    // What doesn't go together but does no harm is left out.
    expect(questionBody({ ...choice, decidedForNow: { ...now, until: "never", step: "Launch", reached: "soon" } } as never, false).body.decided).toMatchObject({ costLater: null, step: null, reached: null });
    for (const fine of ["Should people reset their password by email?", "Do we keep 1234567 rows?", "Is the api key page public?"]) expect(error({ ...ask, question: fine })).toBeNull();
    expect(questionBody({ ...ask, context: "As we discussed, it's slow." } as never, false).warning).toMatch(/^context points at a conversation/);
    expect(questionBody(ask as never, false).warning).toBeNull();
  });

  it("checks what the choice is relied on by", async () => {
    const t = await setup();
    const lead = await t.start("lead");
    const id = await t.start("worker", lead);
    const relied = (reliedOnBy: object[]) => t.call(id, "ask_user", { ...choice, decidedForNow: { ...now, reliedOnBy } });
    expect((await relied([{ label: "Search", threadId: "nope" }])).error).toMatch(/no thread has that threadId/);
    expect((await relied([{ label: "Search", pr: "nope" }])).error).toMatch(/^pr: give/);
    const { itemId } = await relied([{ label: "Search", threadId: lead, pr: "https://github.com/acme/harbor/pull/4" }]);
    expect(t.item(itemId).body.decided!.reliedOnBy).toEqual([{ label: "Search", threadId: lead, pr: "acme/harbor#4" }]);
  });

  it("knows how late a release or step makes a change", async () => {
    const t = await setup();
    const lead = await t.start("lead");
    const id = await t.start("worker", lead);
    const decidedForNow = { ...now, until: "step", step: "The launch" };
    const { itemId } = await t.call(id, "ask_user", { ...choice, decidedForNow });
    expect(t.item(itemId).stage).toBe("cheap");
    for (const reached of ["soon", "hard"] as const) {
      await t.call(id, "ask_user", { ...choice, itemId, decidedForNow: { ...decidedForNow, reached } });
      expect(t.item(itemId).stage).toBe(reached);
    }
  });
});

describe("close_item", () => {
  it("keeps Plan decisions and quoted answers with the thread that asked", async () => {
    const t = await setup();
    const lead = await t.start();
    const worker = await t.start("work", lead);
    const own = await t.call(lead, "ask_user", { ...choice, userRequested: true });
    const { itemId } = await t.call(worker, "ask_user", ask);
    t.store.updateThread(lead, { permissionMode: "plan" });
    expect(await t.call(lead, "ask_user", { ...choice, itemId: own.itemId, why: "New reason." })).toMatchObject({ itemId: own.itemId });
    expect((await t.call(lead, "ask_user", { ...choice, itemId })).error).toMatch(/Only the thread that asked/);
    const quoted = { as: "answered-in-chat", note: "Use CSV." };
    expect((await t.call(lead, "close_item", { itemId: own.itemId, ...quoted })).error).toMatch(/user's own words/);
    for (const as of ["withdrawn", "answered-in-chat", "done"])
      expect((await t.call(lead, "close_item", { itemId, ...quoted, as })).error).toMatch(/Plan mode/);
    expect(t.item(itemId).state).toBe("open");
    expect(t.backend.getQueue(worker).items).toEqual([]);
  });

  it("tells the agent what the user asked back before it can close the question", async () => {
    const t = await setup();
    const id = await t.start();
    const { itemId } = await t.call(id, "ask_user", ask);
    const { answer } = t.store.dashboard.answer(itemId, 1, { kind: "ask-back", choice: null, note: "How long?", device: null, client: null }, Date.now()).item;
    t.store.dashboard.setDelivery([answer!.id], "unsent");
    const close = () => t.call(id, "close_item", { itemId, as: "withdrawn", note: "Because." });
    expect((await close()).error).toMatch(/the user asks something back: How long\?/);
    expect(t.item(itemId).state).toBe("asked-back");
    expect(await close()).toMatchObject({ note: "Closed." });
  });

  it("doesn't take a message that waited in the queue since before the question", async () => {
    const t = await setup();
    const id = await t.start();
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(id, "carry on");
    t.backend.sendUserMessage(id, "Yes, do that.");
    expect(t.queued(id)).toEqual(["Yes, do that."]);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const { itemId } = await t.call(id, "ask_user", ask);
    release();
    await waitFor(() => t.statusOf(id) === "idle" && !t.queued(id).length, "both turns");
    expect((await t.call(id, "close_item", { itemId, as: "answered-in-chat", note: "Yes, do that." })).error).toMatch(/after this was asked/);
  });

  it("takes back what waits in its queue once the user answers in chat", async () => {
    const t = await setup();
    const id = await t.start();
    const { itemId } = await t.call(id, "ask_user", ask);
    vi.spyOn(t.backend as unknown as { hasPendingApproval: () => boolean }, "hasPendingApproval").mockReturnValue(true);
    askBack(t.backend, itemId, "How long?");
    expect(t.queued(id)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 2));
    t.store.appendEvent(id, { kind: "user", text: "Hide it", fromUser: true } as ThreadEvent);
    expect(await t.call(id, "close_item", { itemId, as: "answered-in-chat", note: "Hide it" })).toMatchObject({ note: expect.stringContaining("Closed as answered") });
    expect(t.queued(id)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("takes the user's own words as an answer, and nobody else's", async () => {
    const t = await setup();
    const id = await t.start();
    t.backend.sendUserMessage(id, "Keep it");
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    await new Promise((resolve) => setTimeout(resolve, 2));
    const { itemId } = await t.call(id, "ask_user", ask);
    const quote = (note: string, thread = id) => t.call(thread, "close_item", { itemId, as: "answered-in-chat", note });
    // Said before it was asked, by a note, by another agent, or by nobody.
    t.store.appendEvent(id, { kind: "user", text: "From Nimis: Hide them all", fromNimis: true } as ThreadEvent);
    t.backend.sendMessage(id, "Hide from an agent");
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    for (const words of ["Keep it", "Hide them all", "Hide from an agent", "sure"]) expect((await quote(words)).error, words).toMatch(/copy the user's own words exactly/);
    await new Promise((resolve) => setTimeout(resolve, 2));
    t.backend.sendUserMessage(id, "I’d say “hide it”,\nbut not for hosts");
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect((await quote("hosts hide")).error).toMatch(/exactly/);
    // Nor what they only quoted.
    const ref = { threadId: id, seq: 1, title: "Bookings", author: "the agent", sent: "today", text: "There are two ways. Hide them all." };
    for (const text of [joinReply(replyBlock(ref), "Why?"), `What about ${referenceText(ref)}`]) t.store.appendEvent(id, { kind: "user", text, fromUser: true } as ThreadEvent);
    expect((await quote("Hide them all.")).error).toMatch(/exactly/);
    expect(says("Why?", "Why?")).toBe(true);
    for (const part of ["id", "hide it", "not for hosts"]) expect((await quote(part)).error, part).toMatch(/whole sentences/);
    expect(await quote(`I'd say "hide it", but not for hosts`)).toEqual({ itemId, note: "Closed as answered. This authorizes only what they said." });
    expect(t.item(itemId)).toMatchObject({ state: "closed", closed: { reason: "chat" }, answer: { kind: "chat", choice: null, delivery: "sent" } });
    // Said again before the user takes that back, perhaps about something else.
    await new Promise((resolve) => setTimeout(resolve, 2));
    t.store.appendEvent(id, { kind: "user", text: "Hide it.", fromUser: true } as ThreadEvent);
    await new Promise((resolve) => setTimeout(resolve, 2));
    // The user can say that wasn't one, and the thread is told to stop acting on it.
    t.backend.dashboard.reopen(itemId);
    expect(t.item(itemId).state).toBe("open");
    await waitFor(() => t.backend.getEvents(id).some((e) => e.event.kind === "user" && e.event.text.includes("the user says they haven't answered this")), "the note");
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect((await quote(`I'd say "hide it", but not for hosts`)).error).toMatch(/exactly/);
    expect((await quote("Hide it.")).error).toMatch(/exactly/);
    expect((await t.call(id, "list_dashboard", {})).items[0]).not.toHaveProperty("userSaid");
    // What they say from then on is one.
    t.store.appendEvent(id, { kind: "user", text: "Hide it.", fromUser: true } as ThreadEvent);
    expect(await quote("Hide it.")).toMatchObject({ note: expect.stringContaining("Closed as answered") });
  });

  it("lets a lead pass on what the user told it, and nobody else touch it", async () => {
    const t = await setup();
    const lead = await t.start("lead");
    const worker = await t.start("worker", lead);
    const { itemId } = await t.call(worker, "ask_user", ask);
    await new Promise((resolve) => setTimeout(resolve, 2));
    t.backend.sendUserMessage(lead, "tell it to hide them");
    await waitFor(() => t.statusOf(lead) === "idle", "the turn");
    const stranger = await t.start("other");
    expect((await t.call(stranger, "close_item", { itemId, as: "withdrawn", note: "x" })).error).toMatch(/Only the item's own thread or the one coordinating it/);
    // Words from before it was reworded were about something else.
    await t.call(worker, "ask_user", { ...ask, itemId, question: "Should hosts still see it?" });
    expect((await t.call(lead, "close_item", { itemId, as: "answered-in-chat", note: "tell it to hide them" })).error).toMatch(/after this was asked/);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const send = vi.spyOn(t.runners[t.runnerThreads.findIndex((r) => r.id === lead)], "send");
    t.backend.sendUserMessage(lead, "tell it to hide them");
    // The lead is reminded of what its worker waits for.
    expect(send.mock.calls[0][0].preferences).toContain(itemId);
    await waitFor(() => t.statusOf(lead) === "idle", "the turn");
    const passed = vi.spyOn(t.runners[t.runnerThreads.findIndex((r) => r.id === worker)], "send");
    expect(await t.call(lead, "close_item", { itemId, as: "answered-in-chat", note: "tell it to hide them" })).toMatchObject({ note: expect.stringContaining("its thread is told") });
    expect(passed.mock.calls[0][0].origin).toContain("The user's words, passed on by another thread.");
    await waitFor(() => t.item(itemId).answer!.delivery === "sent", "its thread to hear");
    const heard = t.backend.getEvents(worker).flatMap(({ event }) => (event.kind === "user" && event.dashboardAnswers ? [event.text] : []));
    expect(heard).toEqual([expect.stringMatching(/^From Nimis: another thread passed on the user's answer\.[^]*and quotes them\.[^]*> tell it to hide them/)]);
  });

  it("withdraws, and finishes only what the user changed", async () => {
    const t = await setup({ questionModes: { agents: "decide", own: "decide" } });
    const id = await t.start();
    const [{ itemId: question }, { itemId: made }] = [await t.call(id, "ask_user", ask), await t.call(id, "ask_user", { ...choice, question: "Which first?" })];
    const close = (itemId: string, as: string) => t.call(id, "close_item", { itemId, as, note: "Because." });
    expect((await close(made, "done")).error).toMatch(/done is for a choice the user changed/);
    expect(await close(question, "withdrawn")).toEqual({ itemId: question, note: "Closed." });
    expect(await close(question, "withdrawn")).toEqual({ itemId: question, note: "It was already closed (withdrawn)." });
    t.store.dashboard.answer(made, 1, { kind: "answer", choice: "Hide it", note: "", device: null, client: null }, 1);
    expect((await close(made, "withdrawn")).error).toMatch(/Redo the work/);
    t.store.dashboard.setDelivery([t.item(made).answer!.id], "sent");
    expect(await close(made, "done")).toMatchObject({ note: "Closed." });
    expect(t.item(made).closed).toMatchObject({ reason: "changed", note: "Because." });
    expect((await close("nope", "done")).error).toMatch(/No item/);
  });
});

it("finds whole sentences the user wrote, however they're spaced", () => {
  const text = "Please don't delete the data! Hide it instead.\n- keep the receipts\n2) yes";
  for (const quote of ["Hide it instead", "hide it  instead.", "“Hide it instead.”", "keep the receipts", "yes", text, "Hide it instead. keep the receipts"]) expect(says(text, quote), quote).toBe(true);
  for (const quote of ["delete the data", "don't delete the data", "Hide it", "keep", "", "...", "no"]) expect(says(text, quote), quote).toBe(false);
  // Nor is a question a statement.
  expect([says("Hide it?", "Hide it."), says("Hide it?", "Hide it?")]).toEqual([false, true]);
});

it("keeps what the user said about an earlier wording, asked back or took back apart from an answer", async () => {
  const t = await setup({ questionModes: { agents: "decide", own: "decide" } });
  const id = await t.start();
  // Nothing the thread does by itself about it.
  vi.spyOn((t.runners[0] as unknown as { hooks: RunnerHooks }).hooks.nimis, "call").mockResolvedValue({ content: [{ type: "text", text: "Refused" }], isError: true });
  const { itemId } = await t.call(id, "ask_user", choice);
  const listed = async () => (await t.call(id, "list_dashboard", {})).items[0];
  askBack(t.backend, itemId, "How long?");
  expect(await listed()).toMatchObject({ state: "asked-back", userAsks: "How long?" });
  expect(await listed()).not.toHaveProperty("userSaid");
  expect((await t.call(id, "ask_user", choice)).note).toMatch(/^The user asked something back: How long\?/);
  await waitFor(() => t.item(itemId).state === "open", "the turn to end without a reply");
  expect(await listed()).not.toHaveProperty("userAsks");
  t.answer(itemId, "Hide it");
  expect(await listed()).toMatchObject({ state: "changing", userSaid: "Hide it" });
  expect((await t.call(id, "ask_user", choice)).note).toMatch(/^The user already changed this\. They want: Hide it\. Redo/);
  await waitFor(() => t.statusOf(id) === "idle", "the turn");
  await t.call(id, "ask_user", { ...choice, itemId, why: "New reason." });
  expect(await listed()).not.toHaveProperty("userSaid");
});

it("lists its own and its workers' items, or all, saying what the user really said", async () => {
  const t = await setup();
  const lead = await t.start("lead");
  const worker = await t.start("worker", lead);
  const other = await t.start("other");
  const [{ itemId }, { itemId: elsewhere }] = [await t.call(worker, "ask_user", choice), await t.call(other, "ask_user", ask)];
  const ids = async (thread: string, input = {}) => (await t.call(thread, "list_dashboard", input)).items.map((i: { itemId: string }) => i.itemId);
  expect([await ids(lead), await ids(worker), (await ids(other, { scope: "all" })).sort()]).toEqual([[itemId], [itemId], [itemId, elsewhere].sort()]);
  const { note, items: [listed] } = await t.call(lead, "list_dashboard", {});
  expect(note).toMatch(/Without it there's none, which is never a yes/);
  expect(listed).toMatchObject({ kind: "question", state: "open", recommended: "Keep it", decidedForNow: { until: "merge", toChange: "cheap" }, threadId: worker });
  expect(listed).not.toHaveProperty("userSaid");
  t.answer(elsewhere, "Hide it", "for guests");
  expect(await ids(other)).toEqual([]);
  expect((await t.call(other, "list_dashboard", { closed: true })).items).toEqual([expect.objectContaining({ itemId: elsewhere, yours: true, userSaid: "Hide it — for guests", closed: "answered" })]);
  // However many of other threads were closed since.
  const later = Date.now() + 1000;
  for (let i = 0; i < MAX_CLOSED_SHOWN; i++) t.store.dashboard.close(t.store.dashboard.add({ body: t.item(elsewhere).body, ...t.backend.dashboard.about(t.thread(lead)!) }, later + i).id, "withdrawn", later + i);
  expect((await t.call(other, "list_dashboard", { closed: true })).items).toHaveLength(1);
  t.store.dashboard.close(itemId, "withdrawn", later + 1000);
  expect((await t.call(lead, "list_dashboard", { closed: true })).items[0]).toMatchObject({ itemId, threadId: worker });
});

it("asks without a permission prompt only from the thread's own agent", async () => {
  const t = await setup();
  const id = await t.start("hello", undefined, "auto");
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  const input = { itemId: "x" };
  const request = (name: string, more: { agent?: string; safety?: "check"; userOnly?: boolean | "rule" } = {}) =>
    hooks.requestApproval(name, input, "call", undefined, new AbortController().signal, more.agent, more.safety ?? null, more.userOnly ?? false);
  const prompted = async (call: Promise<unknown>) => {
    await waitFor(() => t.backend.pendingApprovals().length === 1, "a prompt");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    expect(await call).toMatchObject({ allow: false });
  };
  for (const tool of ["mcp__nimis__ask_user", "mcp__nimis__close_item"]) {
    expect(await request(tool)).toEqual({ allow: true, input });
    for (const more of [{ agent: "helper" }, { safety: "check" as const }, { userOnly: true }, { userOnly: "rule" as const }]) await prompted(request(tool, more));
  }
  for (const tool of ["mcp__other__ask_user", "mcp__nimis__ask_user2", "mcp__nimis__send_message"]) await prompted(request(tool));
  t.store.updateThread(id, { permissionMode: "plan" });
  for (const tool of ["mcp__nimis__ask_user", "mcp__nimis__close_item"]) {
    expect(await request(tool)).toEqual({ allow: true, input });
    await prompted(request(tool, { userOnly: "rule" }));
  }
});
