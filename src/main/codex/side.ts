// Asks a read-only, in-memory copy of a Codex session one question (see ../sideChat.ts).
//
// Codex reads files by running commands, so the copy keeps its shell, inside a sandbox that only
// reads. That's a permission profile of the copy's own, whatever the thread, the user or the repository
// has set, and nothing is asked unless Codex confirms it.

import { plainNames } from "@shared/plainNames";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { git, realPath } from "../git";
import type { SideHooks, SideRequest } from "../sideChat";
import { CodexEvents, codexInput, isObj, type Json } from "./events";
import { type CodexLaunch, CodexConnection, CodexRpcError, findCodex, processTransport, type TransportFactory } from "./rpc";
import { checkFork } from "./runner";

/**
 * A name for the copy's permission profile, new each time: Codex merges a profile given at launch with
 * one of the same name in the repository's own config, which could then add to what the copy may do.
 */
const sideProfile = () => `nimis_side_chat_${randomBytes(8).toString("hex")}`;
/** The first version side chats were checked with. */
const MIN_VERSION = [0, 177];
export const OLD_CODEX = "Side chats need a newer Codex. Update Codex and try again.";

/** Features that could act, spend or run something beyond answering. */
const OFF = ["apps", "browser_use", "computer_use", "goals", "hooks", "image_generation", "memories", "multi_agent", "multi_agent_v2", "plugins"];

/** Where the installed Codex is: its sandbox runs its own binary, so that has to be readable. */
function codexFolder(binary: string): string {
  // An npm install's launcher starts a binary from a neighbouring package.
  const parts = binary.split(sep);
  const modules = parts.indexOf("node_modules");
  if (modules > 0) return parts.slice(0, modules + 1).join(sep);
  const folder = dirname(binary);
  // The standalone install keeps the tools it brings, such as rg, beside bin.
  return binary.includes(join("packages", "standalone", "releases")) ? dirname(folder) : folder;
}

/** How the copy's app server is started: with a permission profile called `profile`, which reads the thread's folder and what commands and Git need, and writes nothing. */
export async function sideLaunch(cwd: string, profile: string, codex = findCodex()): Promise<CodexLaunch | undefined> {
  if (!codex) return undefined;
  const binary = realpathSync(codex);
  const home = homedir();
  const reads = [codexFolder(binary), join(home, ".gitconfig"), join(home, ".config", "git")];
  // What those include from elsewhere, without which no Git command runs. Only the user's own: a repository could name any file.
  const settings = (await git(cwd, "config", "--list", "--includes", "--show-scope", "--show-origin", "--name-only", "-z").catch(() => "")).split("\0");
  // Each is a scope, an origin and a name.
  for (let i = 0; i + 1 < settings.length; i += 3) if (settings[i] === "global" && settings[i + 1]!.startsWith("file:/")) reads.push(settings[i + 1]!.slice("file:".length));
  // Where macOS remembers which Git to run. Without it, every Git command looks for several seconds.
  if (process.platform === "darwin") reads.push(join(realPath(tmpdir()), "xcrun_db"));
  // A worktree's history is in the main repository.
  const common = await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").then((out) => out.trim(), () => "");
  if (common) reads.push(realPath(common));
  const entries = [
    `":minimal"="read"`,
    `":workspace_roots"={"."="read"}`,
    // Codex doesn't start with a pattern here, so a path that looks like one is left out.
    ...new Set(reads.filter((path) => !/[*?[\]\x7f]/.test(path)).map((path) => `${JSON.stringify(path)}="read"`)),
    // The minimal system files come with macOS's shared temporary folders, which every command could write to.
    // On Linux, the sandbox has none of the computer's own.
    ...(process.platform === "darwin" ? [`"/private/tmp"="deny"`, `"/private/var/tmp"="deny"`] : []),
    // Codex's sign-in, which no answer needs. The profile is checked with this in it, so keep it.
    `${JSON.stringify(join(process.env.CODEX_HOME || join(home, ".codex"), "auth.json"))}="deny"`,
  ];
  return { binary, args: ["-c", `permissions.${profile}={filesystem={${entries.join(",")}}}`, "-c", `default_permissions="${profile}"`,
    // The user's own program for finished turns, which would run outside the sandbox and be sent the answer.
    "-c", "notify=[]"] };
}

/** Whether the version Codex gave when it was initialized ("nimis/0.177.3 (…)") is one side chats can rely on. */
export function newEnough(server: Json): boolean {
  const version = /\/(\d+)\.(\d+)\./.exec(typeof server.userAgent === "string" ? server.userAgent : "");
  if (!version) return false;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > MIN_VERSION[0]! || (major === MIN_VERSION[0] && minor >= MIN_VERSION[1]!);
}

export async function askCodexSide(request: SideRequest, hooks: SideHooks, transport: TransportFactory = processTransport): Promise<void> {
  const { cwd, model } = request;
  const profile = sideProfile();
  const launch = await sideLaunch(cwd, profile);
  if (hooks.signal.aborted) return;
  const conn = new CodexConnection(transport(cwd, hooks.track, launch));
  const events = new CodexEvents();
  let threadId: string | null = null;
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const answered = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const abort = () => fail(new Error("Stopped."));
  hooks.signal.addEventListener("abort", abort, { once: true });
  conn.onClose((error) => fail(error ?? new Error("Codex's app server stopped.")));
  conn.onNotification((method, params) => {
    if (!threadId) return;
    for (const event of events.notification(method, params)) hooks.onEvent(event);
    if (method === "turn/completed" && isObj(params) && params.threadId === threadId) finish();
  });
  // The copy still lists the thread's tools, Nimis's own among them. None of them runs here, nor is anything approved.
  conn.onRequest(async (method) => {
    if (method !== "item/tool/call") throw new CodexRpcError("Not available in a side chat.", -32601);
    // @prompt Codex side chat restriction
    return { contentItems: [{ type: "inputText", text: "Not available in a side chat." }], success: false };
    // @endprompt
  });
  const ask = async () => {
    if (!newEnough(await conn.initialize())) throw new Error(OLD_CODEX);
    // The user's MCP servers can act, so each is turned off by name.
    const current = await conn.request<Json>("config/read", { cwd, includeLayers: false });
    if (!isObj(current) || !isObj(current.config)) throw new Error(OLD_CODEX);
    const servers = isObj(current.config.mcp_servers) ? Object.keys(current.config.mcp_servers) : [];
    const result = await conn.request<Json>("thread/fork", {
      threadId: request.sessionId,
      cwd,
      ...(model && { model }),
      // Never saved. The original isn't written to, and its running turn goes on.
      ephemeral: true,
      excludeTurns: true,
      approvalPolicy: "never",
      permissions: profile,
      config: {
        web_search: "disabled",
        mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])),
        ...Object.fromEntries(OFF.map((feature) => [`features.${feature}`, false])),
      },
    });
    checkFork(result, { sessionId: request.sessionId }, cwd);
    const { thread, activePermissionProfile: active, approvalPolicy } = result;
    if (!isObj(thread) || typeof thread.id !== "string" || !isObj(active) || active.id !== profile || approvalPolicy !== "never") throw new Error(OLD_CODEX);
    events.setThread(thread.id);
    threadId = thread.id;
    // No policy here: one would replace the profile.
    const names = plainNames(request.prompt.slice(0, request.prompt.length - (request.questionLength ?? 0)));
    await conn.request("turn/start", { threadId, input: codexInput({ text: request.prompt, plainNames: names, images: [] }), effort: request.effort });
  };
  try {
    // Whichever fails first (starting, the turn, a stop) is the error.
    await Promise.race([answered, ask()]);
    await answered;
  } finally {
    hooks.signal.removeEventListener("abort", abort);
    await conn.close().catch(() => {});
  }
}
