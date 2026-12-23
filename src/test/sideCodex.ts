import { execFileSync } from "node:child_process";
import { findCodex } from "../main/codex/rpc";
import { newEnough } from "../main/codex/side";

/** Whether this computer has a Codex that side chats work with. */
export function sideCodex(): boolean {
  const codex = findCodex();
  if (!codex) return false;
  // "codex-cli 0.177.3"
  const version = execFileSync(codex, ["--version"], { encoding: "utf8" }).trim().split(" ").at(-1);
  return newEnough({ userAgent: `codex/${version}` });
}
