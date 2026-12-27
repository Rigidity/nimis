// Local only. No account or token needed, no upload. Only the package and
// ignored staging files contain the user's HTTPS origin.
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "vite";

const origin = process.argv[2];
const web = origin === "--web";
const version = process.argv[3] ?? "0.1.0";
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Use a version like 0.1.1");
if (!web && (!origin || !/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(origin) || new URL(origin).origin !== origin)) {
  throw Error("Pass the exact HTTPS origin, e.g. pnpm run even https://computer.example.com");
}
const [bundle] = await build({
  configFile: false,
  define: { HUB_ORIGIN: web ? "globalThis.location.origin" : JSON.stringify(origin), HUB_WEB: JSON.stringify(web) },
  build: { write: false, target: "es2022", lib: { entry: "src/even/main.ts", name: "Nimis", formats: ["iife"] } },
});
const script = bundle.output[0].code;
if (/<\/script/i.test(script)) throw Error("Unexpected closing tag");
const read = file => readFileSync(file, "utf8");
const license = read("node_modules/@evenrealities/even_hub_sdk/LICENSE");
const html = read("src/even/index.html").replace("/* bundle */", () => `/* ${license} */\n${script}`);
// The QR page is the same self-contained client. No address or credential in the build.
if (web) {
  // This standalone page has no hashed asset references for worktree cleanup to check.
  writeFileSync("out/renderer/even-hub.html", html + `<!-- nimis-even ${hash("sha256", html)} -->`);
  process.exit(0);
}
const dir = "dist/even";
mkdirSync(dir + "/app", { recursive: true });
writeFileSync(dir + "/app/index.html", html);
writeFileSync(dir + "/app.json", JSON.stringify({
  package_id: "app.nimis.glasses", edition: "202601", name: "Nimis", version,
  min_sdk_version: "0.0.16", entrypoint: "index.html", supported_languages: ["en"],
  permissions: [
    { name: "g2-microphone", desc: "Check taught phrases on your phone and record questions while listening." },
    { name: "network", desc: "Send speech to your own Nimis computer for transcription and assistant replies.", whitelist: [origin] },
  ],
}));
execFileSync("evenhub", ["pack", "app.json", "app", "--sdk-ver", "0.0.16", "-o", "Nimis.ehpk"], { cwd: dir, stdio: "inherit" });
