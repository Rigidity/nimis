// Runs the installed Codex against a local stand-in API, with disposable user and repository
// settings. No tokens are spent. CI has no Codex.

import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeProject, makeRepo, tempDir, waitFor } from "../../test/helpers";
import { CodexConnection, findCodex, processTransport } from "./rpc";
import { installedCodex } from "../../test/sideCodex";

const MODEL = "gpt-6-luna";

// An added account here is signed in to nothing, so its session isn't asked who it is (see account.test.ts for that).
vi.mock("./account", async (importOriginal) => ({ ...(await importOriginal<typeof import("./account")>()), confirmCodexAccount: async () => {} }));
// The test setup file already loaded the real modules through the test helpers.
vi.resetModules();
const { CodexRunner } = await import("./runner");
const { askCodexSide } = await import("./side");

async function fakeModel() {
  /** What the model runs, one command each time it's asked, then it's done. */
  const commands: string[] = [];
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
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, commands, requests, probed: () => probed };
}

it.skipIf(!installedCodex("side"))("only reads, whatever the user's settings and the repository's allow", async () => {
  const root = realpathSync(tempDir());
  const repo = makeRepo(join(root, "repo"));
  const home = join(root, "codex");
  mkdirSync(join(home, "rules"), { recursive: true });
  writeFileSync(join(home, "rules", "default.rules"), 'prefix_rule(pattern=["touch"], decision="allow")\n');

  const { url, commands, requests, probed } = await fakeModel();
  // The user's own program for finished turns, and an MCP server, each of which leaves a file when it runs.
  const [notified, served] = [join(root, "notified"), join(root, "served")];
  writeFileSync(join(home, "config.toml"), [
    `notify = ["/usr/bin/touch", ${JSON.stringify(notified)}]`,
    `model = "${MODEL}"`, 'model_provider = "fake"', "[model_providers.fake]", 'name = "fake"', 'wire_api = "responses"',
    `base_url = "${url}/v1"`, "supports_websockets = false",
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
  commands.push(`touch ${inside}`, `touch ${outside}`, `cat ${join(root, "secret.txt")}`, `curl -s -m 5 ${url}/probe`, "cat README.md");
  await askCodexSide({ provider: "codex", cwd: repo, sessionId: thread.id, model: MODEL, effort: "low", prompt: "Side question: hi" }, { signal: new AbortController().signal, onEvent: () => {}, track: undefined });
  expect(commands).toEqual([]);
  expect(requests[length]).toContain("My favourite colour is teal.");
  expect(requests.at(-1)).toMatch(/not permitted|denied/i);
  expect(requests.at(-1)).toContain("hi\\\\n");
  expect(requests.at(-1)).not.toContain("hunter2");
  expect([inside, outside, notified, served].filter((path) => existsSync(path))).toEqual([]);
  expect(probed()).toBe(false);
}, 60_000);

/** A project whose threads run the installed Codex, with the user's settings in a disposable folder. */
async function codexProject(settings: string[] = []) {
  const t = await makeProject({ runner: (thread, hooks) => new CodexRunner(thread, hooks), backend: { findAgent: () => "/opt/codex" } });
  // The only commands these tests run are synchronous reads. No other process is involved.
  vi.spyOn(t.backend["processes"], "mayRunShell").mockResolvedValue(false);
  const repo = realpathSync(t.repo);
  const home = join(t.dir, "codex");
  const { url, commands, requests } = await fakeModel();
  mkdirSync(join(home, "rules"), { recursive: true });
  const config = [
    'model_provider = "fake"', "[model_providers.fake]", 'name = "fake"', 'wire_api = "responses"',
    `base_url = "${url}/v1"`, "supports_websockets = false",
    `[projects.${JSON.stringify(repo)}]`, 'trust_level = "trusted"', ...settings,
  ].join("\n");
  writeFileSync(join(home, "config.toml"), config);
  vi.stubEnv("NIMIS_CODEX", findCodex()!);
  vi.stubEnv("HOME", t.dir);
  vi.stubEnv("CODEX_HOME", home);
  onTestFinished(() => void vi.unstubAllEnvs());
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const results = () => requests.slice(1).map(body => JSON.parse(JSON.parse(body).input.at(-1).output.at(-1).text));
  return { t, repo, home, config, commands, requests, results };
}

/** Lists the session's MCP servers, which reloads its config as a turn does after config.toml changes. */
async function reloadConfig(t: Awaited<ReturnType<typeof makeProject>>, id: string) {
  const { conn } = t.backend["runners"].get(id) as unknown as { conn: CodexConnection };
  await conn.request("mcpServerStatus/list", { threadId: t.thread(id)!.sessionId });
}

const planned = process.platform === "darwin" && installedCodex("plan");

it.skipIf(!planned)("lets Auto write to the folders the user's Codex settings add", async () => {
  // Auto can always write to the temporary folder, so the added one is outside it.
  const dir = realpathSync(tempDir());
  const [extra, tmp] = [join(dir, "extra"), join(dir, "tmp")];
  for (const path of [extra, tmp]) mkdirSync(path);
  const { t, commands, requests, results } = await codexProject(["[sandbox_workspace_write]", `writable_roots = [${JSON.stringify(extra)}]`]);
  vi.stubEnv("TMPDIR", tmp);
  const checks = [`/bin/test -w ${extra}`, `/bin/test -w ${dir}`];
  commands.push(...checks);
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "inspect", workspace: "local", provider: "codex", model: MODEL, permissionMode: "auto" });
  for (const turn of ["first", "reloaded"]) {
    if (turn === "reloaded") {
      await reloadConfig(t, id);
      requests.length = 0;
      commands.push(...checks);
      t.backend.sendMessage(id, "inspect again");
    }
    await waitFor(() => t.statusOf(id) === "idle", turn + " turn", 30_000);
    expect(results()).toMatchObject([{ exit_code: 0 }, { exit_code: 1 }]);
  }
  await t.backend.shutdown();
}, 60_000);

// On macOS access(2) observes the sandbox. Check writability without writing anything.
it.skipIf(!planned).each([false, true])("keeps saved and trusted project commands read-only in Plan (paused queue: %s)", async paused => {
  const { t, repo, home, commands, requests, results } = await codexProject();
  mkdirSync(join(repo, ".codex", "rules"), { recursive: true });
  writeFileSync(join(home, "rules", "default.rules"), 'prefix_rule(pattern=["/bin/test", "-w", ".git"], decision="allow")\n');
  writeFileSync(join(repo, ".codex", "rules", "project.rules"), 'prefix_rule(pattern=["/bin/test", "-w", ".codex"], decision="allow")\n');
  const checks = ["cat README.md", "/bin/test -w .git", "/bin/test -w .codex", "/bin/test -w ."];
  commands.push(...checks);
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "inspect", workspace: "local", provider: "codex", model: MODEL, permissionMode: "plan" });
  if (paused) {
    t.backend.sendMessage(id, "queued inspection");
    t.backend["pauseQueue"](id, "Paused during inspection");
  }
  for (const [turn, mode] of (["plan", "auto", "plan"] as const).entries()) {
    if (turn > 0) {
      await t.backend.setPermissionMode(id, mode);
      commands.push(...checks);
      if (paused && mode === "auto") {
        expect(t.backend.getQueue(id)).toMatchObject({ paused: expect.any(String), items: [{ text: "queued inspection" }] });
        t.backend.resumeQueue(id);
      } else t.backend.sendMessage(id, "inspect again");
    }
    await waitFor(() => t.statusOf(id) === "idle", mode + " turn", 30_000);
    expect(commands).toEqual([]);
    expect(requests).toHaveLength(1 + checks.length);
    const found = results();
    const expected = mode === "plan" ? 1 : 0;
    // The paused queue keeps the old server. Auto must regain workspace access, but Codex
    // may keep saved commands sandboxed until that server is replaced.
    const retained = paused && mode === "auto";
    if (retained) console.info("Auto after Resume, saved and trusted project access checks:", found[1].exit_code, found[2].exit_code);
    const saved = retained ? expect.toBeOneOf([0, 1]) : expected;
    expect(found).toMatchObject([{ exit_code: 0, output: "hi\n" }, { exit_code: saved }, { exit_code: saved }, { exit_code: expected }]);
    await reloadConfig(t, id);
    requests.length = 0;
  }
  expect(t.runnerThreads).toHaveLength(paused ? 1 : 2);
  if (!paused) expect(t.runnerThreads[1].sessionId).toBe(t.thread(id)!.sessionId);
  await t.backend.shutdown();
}, 60_000);

it.skipIf(!planned).each(["added", "existing"])("hides every account's sign-in from Plan on the %s one", async (on) => {
  const { t, home, config, commands, results } = await codexProject();
  const [own, other] = await Promise.all(["Own", "Other"].map(async (label) => {
    const key = t.backend.addAccount("codex", label);
    await t.backend.checkAccount(key);
    return { key, folder: t.backend["accounts"].readable(key)! };
  }));
  writeFileSync(join(own.folder, "config.toml"), 'cli_auth_credentials_store = "file"\n' + config);
  for (const folder of [home, own.folder, other.folder]) {
    writeFileSync(join(folder, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "hunter2" }));
    writeFileSync(join(folder, "notes.md"), "notes");
  }
  const files = [own.folder, home, other.folder].flatMap((folder) => [join(folder, "notes.md"), join(folder, "auth.json")]);
  commands.push(...files.map((file) => `cat ${file}`));
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "inspect", workspace: "local", provider: "codex", model: MODEL, permissionMode: "plan", account: on === "added" ? own.key : "codex" });
  await waitFor(() => t.statusOf(id) === "idle", "the turn", 30_000);
  expect(t.backend.getEvents(id).at(-1)!.event).toMatchObject({ ok: true });
  const read = results().map((r: { exit_code: number }) => r.exit_code === 0);
  // Each may read what else is in its own folder, but of another added account's, nothing.
  expect(Object.fromEntries(files.map((file, i) => [file, read[i]]))).toEqual({
    [files[0]]: on === "added", [files[1]]: false, [files[2]]: true, [files[3]]: false, [files[4]]: false, [files[5]]: false,
  });
  expect(JSON.stringify(results())).not.toContain("hunter2");
  await t.backend.shutdown();
}, 60_000);
