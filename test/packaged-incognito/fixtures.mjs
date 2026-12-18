// Backend only. These values must never be visible in the selector.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROVIDERS } from "../../src/shared/providers";

const selected = "Use concise sentences.";
const state = process.env.NIMIS_SMOKE_DIR;

export function seed(store) {
  const record = join(state, "private.json");
  if (!existsSync(record)) {
    const model = PROVIDERS.claude.defaultModel;
    for (const [projectId, title, instructions] of [
      ["default-home", "Writer", "Default instructions."],
      ["selected-home", "Editor", selected],
    ]) {
      const cwd = join(state, projectId);
      mkdirSync(cwd);
      writeFileSync(join(cwd, "AGENTS.md"), "Ordinary home file.");
      const now = Date.now();
      const primary = store.setupAssistant({
        id: projectId + "-primary", projectId, assistant: true, title, titleSource: "user", titledAtTurn: 0,
        workspace: "local", cwd, worktreePath: null, branch: null, sessionId: null, provider: "claude", model,
        permissionMode: "default", effort: "medium", status: "idle", costUsd: 0, error: null, createdAt: now, updatedAt: now,
      }, { defaultAssistant: projectId === "default-home" }, instructions);
      store.appendEvent(primary.id, { kind: "user", text: "Existing ordinary conversation." });
    }
    const { projectId, id } = store.createPrivateAssistant("Hidden profile", "claude", model);
    const { version } = store.privateAssistantMemory(projectId, id);
    store.savePrivateAssistantMemory(projectId, id, version, "Private memory.");
    writeFileSync(record, JSON.stringify({ projectId, id }));
  }
  const { projectId, id } = JSON.parse(readFileSync(record, "utf8"));
  assert.equal(store.privateAssistantMemory(projectId, id).text, "Private memory.");
  assert.equal(store.getAssistantThread(projectId), undefined);
}

export function synthetic(provider, cwd, instructions) {
  writeFileSync(join(state, "provider-started"), "");
  // Check the complete argument, including the absence of a preset on opt-out.
  assert(instructions === undefined || instructions === selected);
  const mode = instructions === undefined ? "plain" : "selected";
  let turn = 0;
  return {
    async send(input) {
      assert.deepEqual(Object.keys(input).sort(), ["images", "text"]);
      const { text, images } = input;
      assert.equal(text, "incognitoPackagedFixture498" + (turn + 1));
      if (turn === 0) {
        assert.equal(images.length, 1);
        assert.equal(images[0].mediaType, "image/png");
        writeFileSync(join(cwd, "attachment.png"), Buffer.from(images[0].data, "base64"));
      } else {
        assert.deepEqual(images, []);
      }
      writeFileSync(join(cwd, "prompt"), text);
      return "incognitoPackagedFixture498" + provider + " " + mode + " reply " + (++turn);
    },
    async close() {},
  };
}

export async function* privateQuery({ prompt, options }) {
  assert.equal(options.model, PROVIDERS.claude.defaultModel);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.mcpServers, {});
  assert(options.strictMcpConfig && options.settings.disableAllHooks);
  assert.equal(options.verbatimPrompts, true);
  assert.equal(options.settings.autoMemoryEnabled, false);
  assert.deepEqual(options.settingSources, ["user"]);
  assert.equal(options.persistSession, false);
  assert.equal(options.maxTurns, 1);
  const input = JSON.parse(prompt);
  const tag = "privatePackagedFixture782";
  const messages = [{ role: "user", text: tag + (Array.isArray(input) ? "thread" : "assistant") }];
  assert.deepEqual(input, Array.isArray(input) ? messages : { memory: tag + "memory", messages });
  yield { type: "result", subtype: "success", result: messages[0].text + " reply", total_cost_usd: 0 };
}
