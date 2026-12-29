import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { DesktopForms } from "../main/desktopForms";
import { Rpc } from "@shared/rpc";
import type { Prompt } from "@shared/elicitation";

it("keeps forms on the issuing desktop port through mount, withdrawal and replay", async () => {
  const ipc = Object.assign(new EventEmitter(), { send: vi.fn() });
  const exposed: Record<string, unknown> = {};
  vi.doMock("electron", () => ({
    ipcRenderer: ipc,
    contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { exposed[name] = value; } },
  }));
  await import("./index");
  const forms = new DesktopForms();
  const connect = () => {
    const port = { postMessage: (_message: unknown) => {}, onmessage: (_event: { data: unknown }) => {}, onclose: () => {} };
    const desktop = forms.attach((id, prompt) => rpc.emit("serverForm", id, prompt));
    const rpc = new Rpc({
      send: data => port.onmessage({ data }),
      listen: receive => { port.postMessage = receive; },
    }, { answerServerForm: desktop.answer });
    ipc.emit("nimis:port", { ports: [port] });
    return { port, rpc, desktop };
  };
  const first = connect();
  const ask = (signal = new AbortController().signal) => forms.ask({
    title: "Example", thread: "t", delegated: true, message: "Desktop only", server: "fixture", fields: [],
  }, signal);
  const pending = ask();
  const seen: [string, Prompt?][] = [];
  const listen = exposed.onServerForm as (listener: (id: string, prompt?: Prompt) => void) => () => void;
  const reply = exposed.answerServerForm as (id: string, answer: { action: string; values?: object }) => void;
  const unsubscribe = listen((id, prompt) => seen.push([id, prompt]));
  const [id, prompt] = seen[0];
  expect(prompt).toMatchObject({ message: "Desktop only", thread: "t" });
  expect(exposed.nimisHost).not.toHaveProperty("answerServerForm");
  reply(id, { action: "accept", values: {} });
  reply(id, { action: "decline" });
  expect(await pending).toEqual({ action: "accept", values: {} });
  expect(seen.at(-1)).toEqual([id, undefined]);
  const next = ask();
  const second = connect();
  expect(await next).toBeUndefined(); // Losing the port leaves a watcher free to answer.
  const count = seen.length;
  first.rpc.emit("serverForm", id, prompt);
  expect(seen).toHaveLength(count);
  const controller = new AbortController();
  const last = ask(controller.signal);
  controller.abort();
  expect(await last).toEqual({ action: "cancel" });
  expect(seen.at(-1)?.[1]).toBeUndefined();
  second.desktop.close();
  unsubscribe();
  vi.doUnmock("electron");
});
