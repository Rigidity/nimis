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

// Keep the real runtime, including image validation, allocation, close and orphan
// sweep. Cut off both provider implementations before compilation. No API keys.
replace("src/main/incognitoRuntime.ts", /\nfunction claude\(cwd: string,[\s\S]+$/, `
import { writeFileSync } from "node:fs";
function synthetic(provider, cwd) {
  let turn = 0;
  return {
    async send({ text, images }) {
      if (text !== "incognitoPackagedFixture498" + (turn + 1)) throw Error("Unexpected prompt");
      if (turn === 0) {
        if (images.length !== 1 || images[0].mediaType !== "image/png") throw Error();
        writeFileSync(cwd + "/attachment.png", Buffer.from(images[0].data, "base64"));
      }
      writeFileSync(cwd + "/prompt", text);
      return "incognitoPackagedFixture498" + provider + " synthetic reply " + (++turn);
    },
    async close() {},
  };
}
const claude = cwd => synthetic("claude", cwd);
const codex = cwd => synthetic("codex", cwd);
`);
replace("src/main/incognitoRuntime.ts", "if (!key || !process.env[key])", "if (!key)");
replace("src/main/backendProcess.ts", /^\/\/ The backend process/, 'import "../../test/packaged-incognito/offline.mjs";\n// The backend process');
replace("src/main/index.ts", /^\/\/ The main process/, 'import "../../test/packaged-incognito/driver.mjs";\n// The main process');
replace("src/preload/incognito.ts", 'contextBridge.exposeInMainWorld("incognito", api);',
  'if (!process.sandboxed || !process.contextIsolated) throw Error("Unsafe renderer");\ncontextBridge.exposeInMainWorld("incognito", api);');
replace("src/shared/incognito.ts", "export const INCOGNITO_ENABLED = false;", "export const INCOGNITO_ENABLED = true;");
