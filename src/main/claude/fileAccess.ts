// Reads a file for a Claude Code session only if its agent could read it now. Claude Code itself decides, by the same
// rules as its Read tool. What it can't tell counts as no.

import type { Options, PermissionMode, Query } from "@anthropic-ai/claude-agent-sdk";

interface Hook {
  event: string;
  /** '' for every tool. */
  matcher: string;
  disabled?: boolean;
  runsInBackground?: boolean;
}

/** What the SDK's Query has but its type leaves out. */
interface Session extends Pick<Query, "readFile" | "close"> {
  getHooksListing(): Promise<{ hooks: Hook[] }>;
  getSettings(): Promise<{ applied?: { outsideFileToolReadsBlocked?: boolean } }>;
}

/** Whether a hook could stop a Read. Only running it would tell, so any that can counts. */
function guardsRead({ event, matcher, disabled, runsInBackground }: Hook): boolean {
  if (event !== "PreToolUse" || disabled || runsInBackground) return false;
  if (!matcher || matcher === "*") return true;
  if (/^[\w\s,|]+$/.test(matcher)) return matcher.split(/[,|]/).some((name) => name.trim() === "Read");
  try {
    return new RegExp(matcher).test("Read");
  } catch {
    return true;
  }
}

/** The start of the file as base64, up to `maxBytes`, or null. `mode` is what the session last said it's in, and `whole` starts a helper (see wholeDisk). */
export async function readAsClaude(q: Query, mode: () => string | null, path: string, maxBytes: number, whole: () => Query): Promise<string | null> {
  const session = q as unknown as Session;
  if ((await session.getHooksListing()).hooks.some(guardsRead)) return null;
  const read = async (from: Pick<Query, "readFile">) => {
    const file = await from.readFile(path, { encoding: "base64", maxBytes });
    return file?.encoding === "base64" ? file.contents : null;
  };
  const data = await read(session);
  // Outside the session's folders it says no even in bypass, where Read goes anywhere that no rule or setting forbids.
  if (data !== null || mode() !== "bypassPermissions" || (await session.getSettings()).applied?.outsideFileToolReadsBlocked !== false) return data;
  const helper = whole();
  try {
    const outside = await read(helper);
    return mode() === "bypassPermissions" ? outside : null;
  } finally {
    helper.close();
  }
}

/** A session for that one question: its folders are the whole disk, so only the user's rules can say no. It's sent no prompt, and runs no hooks, servers or tools. */
export const wholeDisk = (options: Pick<Options, "cwd" | "settings" | "spawnClaudeCodeProcess">): Options => ({
  ...options,
  additionalDirectories: ["/"],
  permissionMode: "dontAsk" satisfies PermissionMode,
  tools: ["Read"],
  mcpServers: {},
  strictMcpConfig: true,
  persistSession: false,
  settings: { disableAllHooks: true, disableSkillShellExecution: true, ...(options.settings as object | undefined) },
  settingsDelivery: "argv",
  extraArgs: { "disable-slash-commands": null },
});
