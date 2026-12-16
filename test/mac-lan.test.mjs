import { execFileSync } from "node:child_process";
import { test } from "node:test";
import electron from "electron";

// Stock Node and the app's BoringSSL build validate self-signed leaves differently.
// Run the existing two-backend tests with the installed runtime, without a GUI.
test("LAN pairing in Electron's Node runtime", () => {
  execFileSync(electron, ["node_modules/vitest/vitest.mjs", "run", "src/main/desktops.test.ts", "-t", "LAN"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NIMIS_ISOLATED_TEST: "1" },
    stdio: "inherit",
  });
});
