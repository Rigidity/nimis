// Reads a file for a Claude Code session only if its agent could read it now. Claude Code itself decides, by the same
// rules as its Read tool. What it can't tell counts as no.

import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import { mayCover } from "../mayCover";

interface Hook {
  event: string;
  /** '' for every tool. */
  matcher: string;
  disabled?: boolean;
  runsInBackground?: boolean;
}

interface Rule {
  behavior: string;
  source: string;
  /** Such as "Read" for the whole tool, or "Read(./a/**)". */
  rule: string;
}

/** What the SDK's Query has but its type leaves out. */
interface Session extends Pick<Query, "readFile"> {
  getHooksListing(): Promise<{ hooks: Hook[] }>;
  listPermissionRules(): Promise<{ state: { rules: Rule[] } }>;
  getSettings(): Promise<{ applied?: { outsideFileToolReadsBlocked?: boolean } }>;
}

/** Less than the backend waits, so a helper that hangs doesn't outlast the question. */
const HELPER_MS = 12_000;

/** Whether a hook could stop a Read. Only running it would tell, so any that can counts. */
const guardsRead = ({ event, matcher, disabled, runsInBackground }: Hook) =>
  event === "PreToolUse" && !disabled && !runsInBackground && mayCover(matcher, ["Read"]);

/** Whether a rule limits Read in a way readFile leaves out: it goes only by rules about paths, and a helper only by those in settings. */
function limitsRead({ behavior, source, rule }: Rule): boolean {
  const [, tool, about] = /^([^(]*)(\(.*)?$/s.exec(rule)!;
  const named = new RegExp(`^${tool!.split("*").map((part) => part.replace(/[^\w]/g, "\\$&")).join(".*")}$`).test("Read");
  return behavior !== "allow" && named && (!about || !source.endsWith("Settings"));
}

/** The start of the file as base64, up to `maxBytes`, or null. `mode` is what the session last said it's in, and `whole` starts a helper (see wholeDisk). */
export async function readAsClaude(q: Query, mode: () => string | null, path: string, maxBytes: number, whole: () => Query): Promise<string | null> {
  const session = q as unknown as Session;
  const [{ hooks }, { state }] = await Promise.all([session.getHooksListing(), session.listPermissionRules()]);
  if (hooks.some(guardsRead) || state.rules.some(limitsRead)) return null;
  const read = async (from: Pick<Query, "readFile">) => {
    const file = await from.readFile(path, { encoding: "base64", maxBytes });
    return file?.encoding === "base64" ? file.contents : null;
  };
  const data = await read(session);
  // Outside the session's folders it says no even in bypass, where Read goes anywhere that no rule or setting forbids.
  if (data !== null || mode() !== "bypassPermissions" || (await session.getSettings()).applied?.outsideFileToolReadsBlocked !== false) return data;
  const helper = whole();
  const late = setTimeout(() => helper.close(), HELPER_MS);
  try {
    const outside = await read(helper);
    return mode() === "bypassPermissions" ? outside : null;
  } finally {
    clearTimeout(late);
    helper.close();
  }
}

/** A session for that one question: its folders are the whole disk, so only the user's rules can say no. It's sent no prompt, and runs no hooks, servers or tools. */
export const wholeDisk = (options: Pick<Options, "cwd" | "settings" | "spawnClaudeCodeProcess">): Options => ({
  ...options,
  additionalDirectories: ["/"],
  permissionMode: "dontAsk",
  tools: ["Read"],
  mcpServers: {},
  strictMcpConfig: true,
  persistSession: false,
  settings: { disableAllHooks: true, disableSkillShellExecution: true, ...(options.settings as object | undefined) },
  settingsDelivery: "argv",
  extraArgs: { "disable-slash-commands": null },
});
