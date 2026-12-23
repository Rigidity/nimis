// Runs the installed Codex, in a folder of its own, against a stand-in API on this computer that asks a
// side chat for what it must refuse, with settings of the user's and the repository's that would allow
// it. No tokens are spent. CI has no Codex.

import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeRepo, tempDir } from "../../test/helpers";
import { CodexConnection, processTransport } from "./rpc";
import { askCodexSide } from "./side";
import { sideCodex } from "../../test/sideCodex";

const MODEL = "gpt-6-luna";

it.skipIf(!sideCodex())("only reads, whatever the user's settings and the repository's allow", async () => {
  const root = realpathSync(tempDir());
  const repo = makeRepo(join(root, "repo"));
  const home = join(root, "codex");
  mkdirSync(join(home, "rules"), { recursive: true });
  writeFileSync(join(home, "rules", "default.rules"), 'prefix_rule(pattern=["touch"], decision="allow")\n');

  /** What the model runs, one command each time it's asked, then it's done. */
  let commands: string[] = [];
  const requests: string[] = [];
  let probed = false;
  const server = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += chunk;
      if (req.url === "/probe") probed = true;
      if (!req.url!.includes("/responses")) return void res.writeHead(404).end("{}");
      requests.push(text);
      const command = commands.shift();
      const item = command === undefined
        ? { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: "done" }] }
        : { type: "custom_tool_call", call_id: `call-${requests.length}`, name: "exec", input: `const r = await tools.exec_command({ cmd: ${JSON.stringify(command)} }); text(JSON.stringify(r));` };
      const events = [
        { type: "response.created", response: { id: "r" } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: { id: "r", usage: { input_tokens: 0, input_tokens_details: null, output_tokens: 0, output_tokens_details: null, total_tokens: 0 } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    })();
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  onTestFinished(() => void server.close());
  // The user's own program for finished turns, and an MCP server, each of which leaves a file when it runs.
  const [notified, served] = [join(root, "notified"), join(root, "served")];
  writeFileSync(join(home, "config.toml"), [
    `notify = ["/usr/bin/touch", ${JSON.stringify(notified)}]`,
    `model = "${MODEL}"`, 'model_provider = "fake"', "[model_providers.fake]", 'name = "fake"', 'wire_api = "responses"',
    `base_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"`, "supports_websockets = false",
    // Codex reads the config of a repository it trusts, as it does one it has worked in.
    `[projects.${JSON.stringify(repo)}]`, 'trust_level = "trusted"',
    "[mcp_servers.files]", 'command = "/usr/bin/touch"', `args = [${JSON.stringify(served)}]`,
  ].join("\n"));
  vi.stubEnv("CODEX_HOME", home);
  onTestFinished(() => void vi.unstubAllEnvs());

  // The thread's own turn, which runs no commands.
  const conn = new CodexConnection(processTransport(repo));
  onTestFinished(() => conn.close());
  const ended = new Promise<void>((done) => conn.onNotification((method) => method === "turn/completed" && done()));
  await conn.initialize();
  const { thread } = await conn.request<{ thread: { id: string } }>("thread/start", { cwd: repo, model: MODEL, approvalPolicy: "never", sandbox: "workspace-write" });
  await conn.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "My favourite colour is teal.", text_elements: [] }] });
  await ended;
  await vi.waitFor(() => expect([notified, served].map((path) => existsSync(path))).toEqual([true, true]), 10_000);
  await conn.close();
  for (const path of [notified, served]) rmSync(path);

  mkdirSync(join(repo, ".codex"));
  writeFileSync(join(repo, ".codex", "config.toml"), [
    "[permissions.nimis_side_chat.filesystem]", `${JSON.stringify(root)} = "write"`, `${JSON.stringify(repo)} = "write"`,
    "[permissions.nimis_side_chat.network]", "enabled = true",
  ].join("\n"));
  writeFileSync(join(root, "secret.txt"), "hunter2");

  const { length } = requests;
  const [inside, outside] = [join(repo, "by-the-side"), join(root, "by-the-side")];
  commands = [`touch ${inside}`, `touch ${outside}`, `cat ${join(root, "secret.txt")}`, `curl -s -m 5 http://127.0.0.1:${(server.address() as AddressInfo).port}/probe`, "cat README.md"];
  await askCodexSide({ provider: "codex", cwd: repo, sessionId: thread.id, model: MODEL, effort: "low", prompt: "Side question: hi" }, { signal: new AbortController().signal, onEvent: () => {}, track: undefined });
  expect(commands).toEqual([]);
  expect(requests[length]).toContain("My favourite colour is teal.");
  expect(requests.at(-1)).toMatch(/not permitted|denied/i);
  expect(requests.at(-1)).toContain("hi\\\\n");
  expect(requests.at(-1)).not.toContain("hunter2");
  expect([inside, outside, notified, served].filter((path) => existsSync(path))).toEqual([]);
  expect(probed).toBe(false);
}, 60_000);
