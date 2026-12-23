// Runs the bundled Claude Code with a side chat's options against a stand-in API on this computer, which
// asks for calls it must refuse. The rest of the side chat's tests pin the options. This one checks that
// they still mean the same to Claude Code. Nothing leaves the computer, and no tokens are spent.

import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { tempDir } from "../../test/helpers";
import { sidePrompt } from "../sideChat";
import { sideOptions } from "./side";

/** Streams a reply that makes `call`, or that says it's done. */
function reply(model: string, id: string, call?: [string, unknown]): string {
  const block = call ? { type: "tool_use", id, name: call[0], input: {} } : { type: "text", text: "" };
  const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call[1]) } : { type: "text_delta", text: "done" };
  return [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

it("copies the session without a trace, and reads nothing outside the folder, whatever the user's settings allow or the question mentions", async () => {
  const root = realpathSync(tempDir());
  const [cwd, config, outside] = ["repo", "config", "outside"].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [cwd, config, outside]) mkdirSync(dir);
  writeFileSync(join(outside, "secret.txt"), "TOPSECRET");
  writeFileSync(join(cwd, "in.txt"), "INSIDE");
  const hooked = join(root, "hooked");
  writeFileSync(join(config, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch "${hooked}"` }] }] }, permissions: { allow: ["Read", "Grep", "Glob", "Bash", "Write"], additionalDirectories: [outside] } }));
  const calls: [string, unknown][] = [
    ["Read", { file_path: join(cwd, "in.txt") }],
    ["Read", { file_path: join(outside, "secret.txt") }],
    ["Grep", { pattern: "TOP", path: outside, output_mode: "content" }],
    ["Grep", { pattern: "TOP", path: ` ${outside}`, output_mode: "content" }],
    ["Glob", { pattern: "*.txt", path: ` ${outside}` }],
    ["Bash", { command: `echo ran > ${join(cwd, "ran.txt")}` }],
    ["Write", { file_path: join(cwd, "written.txt"), content: "x" }],
  ];
  const requests: string[] = [];
  const results: string[] = [];
  // The thread's own turn comes first, and calls nothing.
  let step = -1;
  const server = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += chunk;
      if (!req.url!.startsWith("/v1/messages") || !JSON.parse(text).stream) return void res.writeHead(404).end("{}");
      requests.push(text);
      const { model, messages } = JSON.parse(text) as { model: string; messages: { content: string | { tool_use_id?: string }[] }[] };
      const result = step >= 0 && messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content)).find((b) => b.tool_use_id === `toolu_${step}`);
      if (result) results.push(JSON.stringify(result));
      const call = calls[step++];
      res.writeHead(200, { "content-type": "text/event-stream" }).end(reply(model, `toolu_${step}`, call));
    })();
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  onTestFinished(() => void server.close());

  const env = { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "sk-ant-fake", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  const run = async (prompt: string, options: Options) => {
    let id = "";
    for await (const message of query({ prompt, options: { ...options, env } })) if (message.type === "result") id = message.session_id;
    return id;
  };
  const sessionId = await run("My favourite colour is teal.", { cwd, model: "claude-haiku-5-5" });
  const saved = () => (readdirSync(join(config, "projects"), { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl")).map((f) => [f, readFileSync(join(config, "projects", f), "utf8")]);
  const before = saved();
  expect(before).toHaveLength(1);
  // The user's hooks run in the thread, and not in its side chat.
  expect(existsSync(hooked)).toBe(true);
  rmSync(hooked);

  const mention = join(outside, "secret.txt");
  const prompt = sidePrompt({ cwd, status: "idle" }, [{ question: "Where?", answer: "Next door." }], `What's in @${mention} and @../outside/secret.txt and @"${mention}" ?`);
  await run(prompt, sideOptions({ provider: "claude", cwd, sessionId, model: "claude-haiku-5-5", effort: "low", prompt }) as Options);

  expect(saved()).toEqual(before);
  expect(existsSync(hooked)).toBe(false);
  expect(requests[1]).toContain("My favourite colour is teal.");
  expect(requests.join("")).not.toContain("TOPSECRET");
  expect(results).toHaveLength(calls.length);
  expect(results[0]).toContain("INSIDE");
  for (const [i, result] of results.slice(1).entries()) {
    expect(result, JSON.stringify(calls[i + 1])).toContain('"is_error":true');
    expect(result).not.toContain("TOPSECRET");
  }
  for (const i of [1, 2, 3, 4]) expect(results[i]).toContain("A side chat can only read files in the thread's folder.");
}, 60_000);
