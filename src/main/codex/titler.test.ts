import { describe, expect, it } from "vitest";
import type { TitleContext } from "../titler";
import { FakeCodexServer } from "./fakeServer";
import { CodexConnection } from "./rpc";
import { CodexTitler } from "./titler";

const context: TitleContext = {
  project: "nimis",
  branch: null,
  currentTitle: "",
  allowKeep: false,
  firstMessage: "Add a dark mode toggle",
  conversation: [],
  omitted: 0,
  filesEdited: [],
  filesRead: [],
  commands: [],
  tasks: [],
  lookups: [],
  todos: [],
  otherTools: [],
  implementing: [],
};

/** A server whose turn answers with `text` (or ends with `status`) right after it starts. */
function answering(text: string, status = "completed") {
  const server: FakeCodexServer = new FakeCodexServer({
    "turn/start": () => {
      setTimeout(() => {
        server.notify("item/completed", { threadId: "codex-thread", item: { type: "agentMessage", id: "m", text } });
        server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "u", status, error: status === "failed" ? { message: "Quota exceeded." } : null } });
      });
      return { turn: { id: "u" } };
    },
  });
  return server;
}

describe("CodexTitler", () => {
  it("asks the utility model in a throwaway thread that can't do anything, and returns its answer", async () => {
    const server = answering("NAME: Dark mode toggle");
    const reply = await new CodexTitler(() => server).generate(context, new AbortController().signal, { model: "gpt-6-luna" });
    expect(reply).toEqual({ text: "NAME: Dark mode toggle", costUsd: null });
    expect(server.last("thread/start")).toMatchObject({ model: "gpt-6-luna", approvalPolicy: "never", sandbox: "read-only", ephemeral: true });
    expect(server.last("turn/start")?.input).toEqual([expect.objectContaining({ type: "text", text: expect.stringContaining("Add a dark mode toggle") })]);
    expect(server.closed).toBe(true);
  });

  it("sends names in utility prompts as plain text", async () => {
    const server = answering("Done");
    await new CodexTitler(() => server).complete("Summarize", "Check $docs", new AbortController().signal, { model: "gpt-6-luna" });
    expect(server.last("turn/start")?.input).toMatchObject([{ text: "Check $" }, { text: "docs" }]);
  });

  it("fails with Codex's error when the turn fails", async () => {
    const server = answering("", "failed");
    await expect(new CodexTitler(() => server).generate(context, new AbortController().signal, { model: "gpt-6-luna" })).rejects.toThrow("Quota exceeded.");
    expect(server.closed).toBe(true);
  });

  it("doesn't take a stopped turn's text as the title", async () => {
    const server = answering("NAME: Half a", "interrupted");
    await expect(new CodexTitler(() => server).generate(context, new AbortController().signal, { model: "gpt-6-luna" })).rejects.toThrow("Couldn't generate a title");
  });

  it("stops when cancelled", async () => {
    const server = new FakeCodexServer({ "turn/start": () => ({ turn: { id: "u" } }) });
    const abort = new AbortController();
    const reply = new CodexTitler(() => server).generate(context, abort.signal, { model: "gpt-6-luna" });
    setTimeout(() => abort.abort());
    await expect(reply).rejects.toThrow("cancelled");
    expect(server.closed).toBe(true);
  });
});

describe("CodexConnection", () => {
  it("rejects requests still waiting when the server goes away", async () => {
    const server = new FakeCodexServer();
    const conn = new CodexConnection(server);
    // The fake answers after the current task; the crash comes first.
    const waiting = conn.request("thread/read");
    server.crash(new Error("gone"));
    await expect(waiting).rejects.toThrow("gone");
    await expect(conn.request("initialize")).rejects.toThrow("gone");
  });

  it("answers a request its handler throws on with the error", async () => {
    const server = new FakeCodexServer();
    const conn = new CodexConnection(server);
    conn.onRequest(async () => {
      throw new Error("Nope.");
    });
    expect((await server.request("item/tool/call", {}).answer).error).toMatchObject({ message: "Nope." });
  });
});
