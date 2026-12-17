import "./hosted.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

// Fail on source drift instead of silently exercising an unintended build.
function replace(path, pattern, replacement) {
  const original = readFileSync(path, "utf8");
  const updated = original.replace(pattern, () => replacement);
  assert.notEqual(updated, original, path);
  writeFileSync(path, updated);
}

// Enabling Codex also triggers ordinary model discovery. Never start an
// installed app server, including one outside the fixture's PATH.
replace("src/main/codex/rpc.ts", "return codexCandidates(env).find((path) => existsSync(path)) ?? null;", "return null;");

replace("src/main/backendService.ts", 'import { Store } from "./db";',
  'import { Store } from "./db";\nimport { seed } from "../../test/packaged-incognito/fixtures.mjs";');
replace("src/main/backendService.ts", "const store = new Store(databaseFile);", "const store = new Store(databaseFile);\n  seed(store);");

// Keep the real runtime, including image validation, allocation, close and orphan
// sweep. Cut off both provider implementations before compilation. No API keys.
replace("src/main/incognitoRuntime.ts", /\nfunction claude\(cwd: string,[\s\S]+$/, `
import { synthetic } from "../../test/packaged-incognito/fixtures.mjs";
const claude = (cwd, env, model, track, instructions) => synthetic("claude", cwd, instructions);
const codex = (cwd, env, model, track, instructions) => synthetic("codex", cwd, instructions);
`);
replace("src/main/incognitoRuntime.ts", "if (!key || !process.env[key])", "if (!key)");
replace("src/main/backendProcess.ts", /^\/\/ The backend process/, 'import "../../test/packaged-incognito/offline.mjs";\n// The backend process');
replace("src/main/index.ts", /^\/\/ The main process/, 'import "../../test/packaged-incognito/driver.mjs";\n// The main process');
replace("src/preload/incognito.ts", 'contextBridge.exposeInMainWorld("incognito", api);',
  'if (!process.sandboxed || !process.contextIsolated) throw Error("Unsafe renderer");\ncontextBridge.exposeInMainWorld("incognito", api);');
replace("src/shared/incognito.ts", "export const INCOGNITO_ENABLED = false;", "export const INCOGNITO_ENABLED = true;");

// Exercise the real private dispatch and Claude options, replacing the SDK
// boundary in this checkout before enabling the desktop gate.
replace("src/main/claude/titler.ts", 'import { query } from "@anthropic-ai/claude-agent-sdk";',
  'import { privateQuery as query } from "../../../test/packaged-incognito/fixtures.mjs";');
replace("src/shared/privateThreads.ts", "export const DESKTOP_PRIVATE_THREADS = false;", "export const DESKTOP_PRIVATE_THREADS = true;");

// Never start native recording if a private trace check regresses.
replace("src/main/index.ts", "await contentTracing.startRecording({", 'throw Error("Unexpected native trace");\n  await contentTracing.startRecording({');
