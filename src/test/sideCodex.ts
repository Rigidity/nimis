import { execFileSync } from "node:child_process";
import { findCodex, supportsProfile } from "../main/codex/rpc";

/** Whether the installed Codex supports the profile under test. */
export function installedCodex(profile: "side" | "plan"): boolean {
  const codex = findCodex();
  if (!codex) return false;
  // "codex-cli 0.177.3"
  const version = execFileSync(codex, ["--version"], { encoding: "utf8" }).trim().split(" ").at(-1);
  return supportsProfile({ userAgent: `codex/${version}` }, profile);
}
