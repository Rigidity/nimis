import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeBackend, makeProject, waitFor } from "../../test/helpers";
import { call, freePort, pair } from "../../test/pairedClient";
import { RemoteAccess, type CallTable } from "../remote";
import { imageName } from "../images";
import { DashboardImages } from "./dashboardImages";
import { FakeCodexServer } from "./fakeServer";
import { CodexRunner } from "./runner";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const image = (data: string) => ({ type: "input_image", image_url: "data:image/png;base64," + data });
const wrapped = { type: "custom_tool_call", namespace: "functions", name: "exec", call_id: "cell" };
const output = { type: "custom_tool_call_output", call_id: "cell", output: [{ type: "input_text", text: "private output" }, image(png)] };
const normal = { type: "function_call", name: "view_image", call_id: "read" };
const preview = { source: "tool", number: 1, alt: "Blue badge" };
const question = {
  question: "Which badge should we use?", context: "Both fit on the card.", held: "Badge design",
  options: [{ label: "Blue", consequence: "Matches the logo." }, { label: "Green", consequence: "Stands out." }],
  recommended: "Blue", why: "It matches.", image: preview, userRequested: true,
};

it("attaches the first wrapped view immediately and pins only selected model outputs across restart", async () => {
  const turnId = "turn";
  const server = new FakeCodexServer({ "turn/start": () => ({ turn: { id: turnId } }) });
  const t = await makeProject({
    backend: { findAgent: () => "/opt/codex" },
    runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []),
  });
  const { backend, project } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await backend.createThread({ projectId: project.id, prompt: "Compare", workspace: "local", provider: "codex" });
  await waitFor(() => !!server.last("turn/start"), "start");
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(server.last("thread/start")?.experimentalRawEvents).toBe(true);
  const ctx = { threadId: "codex-thread", turnId };
  server.notify("turn/started", { ...ctx, turn: { id: turnId } });
  server.notify("item/started", { ...ctx, item: { type: "userMessage", clientId: server.last("turn/start")!.clientUserMessageId } });
  const raw = (item: object, context = ctx) => server.notify("rawResponseItem/completed", { ...context, item });
  const completed = (item: object) => server.notify("item/completed", { ...ctx, item });
  let calls = 0;
  const ask = async (args: object, context = ctx) => {
    const { result } = await server.request("item/tool/call", {
      ...context, callId: "ask-" + ++calls, namespace: "nimis", tool: "ask_user", arguments: args,
    }).answer;
    const { contentItems, success } = result as { contentItems: { text: string }[]; success: boolean };
    return success ? JSON.parse(contentItems[0].text) : { error: contentItems[0].text };
  };
  for (const context of [{ ...ctx, turnId: "old" }, { ...ctx, threadId: "child" }]) {
    raw(wrapped, context);
    raw(output, context);
    expect((await ask(question, context)).error).toMatch(/current thread/);
  }
  raw(output);
  raw({ type: "message", role: "user", content: [image(png)] });
  raw(wrapped);
  completed({ type: "imageView", id: "exec-nested", path: "missing.png" });
  expect((await ask(question)).error).toMatch(/No saved image.*path/);
  expect(backend.getDashboard().items).toHaveLength(0);
  raw(output);
  raw(wrapped);
  raw(output);
  expect(() => backend.questionImage(id, "tool", 2)).toThrow(/No saved image/);
  const file = imageName("image/png", png)!;
  expect(backend.toolImage(id, file)).toBeNull();
  const options = [{ ...question.options[0], image: { ...preview, number: 2 } }, question.options[1]];
  expect((await ask({ ...question, options })).error).toMatch(/No saved image/);
  expect(backend.toolImage(id, file)).toBeNull();
  const result = await ask(question);
  expect(result.images).toEqual({ question: "saved", options: ["none", "none"] });
  expect(backend.toolImage(id, file)).toEqual(image(png).image_url);
  expect(JSON.stringify(result)).not.toMatch(/\.png|Blue badge|base64/);

  const other = Buffer.concat([Buffer.from(png, "base64"), Buffer.from("two")]).toString("base64");
  const unused = Buffer.concat([Buffer.from(png, "base64"), Buffer.from("three")]).toString("base64");
  raw(normal);
  completed({ type: "imageView", id: "read", path: "missing.png" });
  raw({ type: "function_call_output", call_id: "read", output: [image(other), image(unused)] });
  const updated = await ask({ ...question, itemId: result.itemId, image: undefined, options });
  expect(updated.images).toEqual({ question: "none", options: ["saved", "none"] });
  expect(backend.toolImage(id, imageName("image/png", unused)!)).toBeNull();
  raw({ ...wrapped, call_id: "shot" });
  completed({ type: "dynamicToolCall", id: "exec-shot", contentItems: [{ type: "inputImage", imageUrl: image(png).image_url }] });
  raw({ ...output, call_id: "shot" });
  expect(backend.questionImage(id, "tool", 4)).toBe(file);
  expect(() => backend.questionImage(id, "tool", 5)).toThrow(/No saved image/);
  expect(JSON.stringify(backend.getEvents(id))).not.toMatch(/private output|iVBOR/);
  raw({ ...wrapped, call_id: "gap" });
  raw({ ...output, call_id: "gap", output: [{ type: "input_image", file_id: "missing" }, image(png)] });
  expect((await ask(question)).error).toMatch(/numbers are uncertain/);
  server.notify("turn/completed", { ...ctx, turn: { id: turnId, status: "completed" } });
  await waitFor(() => t.statusOf(id) === "idle", "turn end");
  expect(() => backend.questionImage(id, "tool", 1)).toThrow(/active turn/);
  await backend.shutdown();
  const { backend: reopened, store } = await makeBackend(t.dir);
  expect(reopened.dashboardAgents.list(id, {}).items[0]).toMatchObject({ images: updated.images });
  const saved = reopened.getDashboard().items[0].images!;
  expect(saved).toEqual([{ file: imageName("image/png", other), alt: preview.alt, option: "Blue" }]);
  expect(reopened.toolImage(id, saved[0].file)).toEqual(image(other).image_url);
  expect(existsSync(join(t.dir, "images", id, file))).toBe(true);

  const remote = new RemoteAccess({ store, serveApp: (_req, res) => res.end(), onChange: () => {},
    proposal: key => reopened.remoteProposal(key), approvalThread: key => reopened.approvalThread(key) });
  onTestFinished(() => remote.stop());
  await remote.start({ getDashboard: () => reopened.getDashboard(), toolImage: reopened.toolImage.bind(reopened) } as unknown as CallTable);
  const port = await freePort();
  await remote.update({ enabled: true, port });
  const phone = { base: `http://127.0.0.1:${port}` };
  const cookie = (await pair(phone, remote.startPairing().pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  expect(await (await call(phone, "getDashboard", [], cookie)).json()).toMatchObject({ items: [{ images: saved }] });
  const args = [id, saved[0].file];
  expect((await call(phone, "toolImage", args)).ok).toBe(false);
  expect(await (await call(phone, "toolImage", args, cookie)).json()).toBe(image(other).image_url);
  expect(await (await call(phone, "toolImage", ["different", saved[0].file], cookie)).json()).toBeNull();
  expect(await (await call(phone, "toolImage", [id, "../" + file], cookie)).json()).toBeNull();
});

it("counts forwarded wrapper images once and refuses missing or invalid bytes without following URLs", () => {
  const previews = new DashboardImages();
  const take = vi.fn();
  previews.accept(wrapped, take);
  expect(previews.nested("exec-tool")).toBe(true);
  previews.accept(output, take);
  expect(previews.nested("exec-late")).toBe(true);
  expect(previews.nested("ordinary")).toBe(false);
  previews.accept(output, take);
  expect(take.mock.calls).toEqual([[{ mediaType: "image/png", data: png }]]);
  for (const url of ["https://example.invalid", "file:///tmp/test.png", "data:image/png;base64,AAAA", "data:image/png;base64,iVBORw0KGgo=!!!!"]) {
    const call_id = url;
    previews.accept({ type: "function_call", namespace: "functions", name: "wait", call_id }, take);
    previews.accept({ type: "function_call_output", call_id, output: [{ type: "input_image", image_url: url }] }, take);
    expect(take).toHaveBeenLastCalledWith(null);
  }
});
