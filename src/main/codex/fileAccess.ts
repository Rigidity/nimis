// Reads a file for a Codex session only if its agent could read it now: by a command, as its agent would, in the sandbox
// its turn has. What that can't tell counts as no.

import { realPath } from "../git";
import { withinFolder } from "../insideFolder";
import { mayCover } from "../mayCover";
import { isObj, type Json } from "./events";
import type { CodexConnection } from "./rpc";

/** Base64 so the bytes survive as text. Nothing is read if the file can't be opened. */
const READ = 'exec < "$1" || exit 1; head -c "$2" | base64';

/** What its agent opens files with, by the names a hook can match. */
const OPENERS = ["Bash", "shell", "shell_command", "local_shell", "exec_command", "unified_exec", "view_image"];

export interface CodexAccess {
  threadId: string;
  cwd: string;
  sandboxPolicy: Json;
  /** What the turn's own profile hides beyond that policy, which a command outside the thread can't be given. */
  hidden: Record<string, "read" | "deny">;
}

/** Whether the most specific of these that holds the path denies it. */
function denied(hidden: CodexAccess["hidden"], path: string): boolean {
  const real = realPath(path);
  const holding = Object.keys(hidden).filter((folder) => withinFolder(real, realPath(folder)));
  return hidden[holding.sort((a, b) => b.length - a.length)[0] ?? ""] === "deny";
}

/** The start of the file as base64, up to `maxBytes`, or null. */
export async function readAsCodex(conn: Pick<CodexConnection, "request">, { threadId, cwd, sandboxPolicy, hidden }: CodexAccess, path: string, maxBytes: number): Promise<string | null> {
  if (denied(hidden, path)) return null;
  const [managed, listed] = await Promise.all([
    conn.request<Json>("configRequirements/read", {}),
    conn.request<{ data?: { hooks?: Json[]; errors?: unknown[] }[] }>("hooks/list", { threadId }),
  ]);
  // An administrator's rules can forbid reading some files, which Codex doesn't say here.
  if (managed?.requirements !== null || !Array.isArray(listed?.data)) return null;
  // Only running a hook would tell whether it stops this.
  const stops = (hook: Json) => mayCover(typeof hook.matcher === "string" ? hook.matcher : null, OPENERS) && hook.eventName === "preToolUse" && hook.enabled !== false && hook.async !== true && hook.trustStatus !== "untrusted" && hook.trustStatus !== "modified";
  if (listed.data.some(({ hooks, errors }) => !Array.isArray(hooks) || !!errors?.length || hooks.some(stops))) return null;
  const result = await conn.request<Json>("command/exec", {
    command: ["/bin/sh", "-c", READ, "sh", path, String(maxBytes)],
    cwd,
    sandboxPolicy,
    timeoutMs: 10_000,
    // Base64 takes a third more, and some systems break it into lines.
    outputBytesCap: Math.ceil(maxBytes * 1.5) + 1024,
  });
  return isObj(result) && result.exitCode === 0 && typeof result.stdout === "string" ? result.stdout.replace(/\s/g, "") : null;
}
