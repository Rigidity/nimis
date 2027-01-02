import { planWithoutApproval, RELAUNCH_TOOL, strictAction } from "../mcp";
import { scheduleRequestSchema } from "../scheduleTools";
// Runs a thread's Codex session through Codex's app server (`codex app-server`), one server process
// per thread, signed in the way the user's Codex CLI is.

import { answers, parseForm } from "@shared/elicitation";
import { plainNames } from "@shared/plainNames";
import { isOrdinary } from "@shared/privacy";
import { DashboardImages } from "./dashboardImages";
import { BackgroundTerminals } from "./terminals";
import { homedir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { EffortLevel, PermissionMode, Thread } from "@shared/types";
import { NO_PROJECT } from "@shared/types";
import { blockingQuestions, codexQuestions, inputInstructions, inputTool } from "./questions";
import { QUESTION_TOOL } from "@shared/questions";
import { git } from "../git";
import { NIMIS_NOTE } from "../prActivity";
import type { Transcript } from "../resume";
import { type AgentEvent, type AgentInput, type AgentRunner, type AgentToolResult, type ApprovalDecision, type InterruptOptions, type RunnerHooks, type SessionThread, sessionServers, type ToolServer, sessionPrompt, needsCurrentTurn, helperImages } from "../runner";
import { type AccountLogin, accountEnv } from "../accounts";
import { confirmCodexAccount } from "./account";
import { CodexEvents, codexItemKey, codexInput, codexText, isObj, type Json, mcpName, initialLimitReport, shellCommand, toolBlock } from "./events";
import { readAsCodex } from "./fileAccess";
import { CodexConnection, CodexRpcError, processTransport, supportsProfile, type TransportFactory } from "./rpc";

const PLAN_UNAVAILABLE = "Codex couldn't confirm read-only Plan mode. Update Codex and try again.";

// The legacy read-only sandbox can run saved user and trusted project commands outside it.
// A profile with a denied read keeps those commands sandboxed. Keep the sign-in file private
// and use a fresh name so another config layer can't extend the profile with writes.
// Codex rejects profiles without a default sandbox when it reloads a session's config, which fails
// every turn once config.toml changes. The sandbox each session and turn asks for wins over this one.
// A default_permissions here would drop the user's own sandbox_workspace_write folders from Auto.
function planConfig(name: string, hooks: Pick<RunnerHooks, "account" | "accountsRoot">) {
  return {
    [`permissions.${name}`]: { filesystem: { ":root": "read", ...hiddenSignIns(hooks.accountsRoot, hooks.account) }, network: { enabled: true } },
    sandbox_mode: "read-only",
  };
}

/**
 * What a sandbox that hides sign-ins is told: the existing sign-in's file, and every added account's
 * folder. A thread in Plan mode still reads its own account's, `own`, which has its skills. The most specific path wins.
 */
export function hiddenSignIns(accountsRoot: string | undefined, own?: AccountLogin): Record<string, "read" | "deny"> {
  return {
    [join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json")]: "deny",
    ...(accountsRoot && { [accountsRoot]: "deny" }),
    ...(own && { [own.home]: "read", [join(own.home, "auth.json")]: "deny" }),
  };
}

/**
 * How Codex is told to ask and sandbox in each of nimis's permission modes. `writableRoots` are the
 * folders its commands may write outside a read-only mode: the thread's folder, and the git folders it
 * commits to (see gitDirs).
 */
export function codexPolicy(mode: PermissionMode, writableRoots: string[], profile: string | null) {
  // Claude Code's commands reach the network; Codex's do the same, so a thread behaves alike on either.
  const workspace = { type: "workspaceWrite", writableRoots, networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  switch (mode) {
    case "auto":
      // Works in the worktree without asking; asks to go beyond it.
      return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: workspace };
    case "plan":
      if (!profile) throw new Error(PLAN_UNAVAILABLE);
      return { approvalPolicy: "on-request", permissions: profile };
    case "bypassPermissions":
      return { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } };
  }
}

/**
 * The git folders a worktree thread's commits write to, outside its own folder: the worktree's git
 * folder (its index and HEAD) and the main repository's objects, refs and logs. Without them Codex's
 * sandbox can't commit (index.lock: Operation not permitted) and doesn't ask to. The rest of the
 * repository's .git (config, hooks), which git runs outside the sandbox, stays read-only. A thread
 * in the project folder gets nothing: its index sits at the top of .git, which can't be opened
 * without its config and hooks, so committing there asks to leave the sandbox.
 */
export async function gitDirs(cwd: string): Promise<string[]> {
  let common: string;
  let own: string;
  try {
    [common, own] = (await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir")).split("\n").map((l) => l.trim());
  } catch {
    // Not a git repository: nothing more to write to.
    return [];
  }
  if (!common || !own || common === own) return [];
  return [own, join(common, "objects"), join(common, "refs"), join(common, "logs")];
}

/** The most Codex accepts for a dynamic tool namespace's description; longer ones fail thread/start. */
export const NAMESPACE_DESCRIPTION_LIMIT = 1024;

/** `text` cut to `limit` characters, ending in an ellipsis when cut. */
function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * A tool server's tools as Codex's dynamic tools, in a namespace named after the server. The
 * namespace description is clipped to Codex's limit; the full instructions reach the session
 * through developerInstructions anyway.
 */
export function dynamicTools(servers: ToolServer[]): Json[] {
  return servers.map((server) => ({
    type: "namespace",
    name: server.name,
    description: clip(server.instructions, NAMESPACE_DESCRIPTION_LIMIT),
    tools: server.tools.map((t) => ({ type: "function", name: t.name, description: t.description, inputSchema: z.toJSONSchema(z.object(t.shape)) })),
  }));
}

/** What the session is told on top of Codex's own instructions: how to use nimis's tools, then nimis's own (see sessionPrompt). */
function developerInstructions(servers: ToolServer[], thread: SessionThread): string {
  return [...servers.map((s) => s.instructions), sessionPrompt(thread), inputInstructions(thread.questionStep)].join("\n\n");
}

/** Changed instructions, told to a session that was started with others. */
export function restatement(instructions: string): string {
  return `${NIMIS_NOTE} the instructions Nimis gives you have changed. These replace prior Nimis instructions.\n\n${instructions}`;
}

/** An AgentToolResult as a dynamic tool call's response. */
function toolResponse(result: AgentToolResult): Json {
  return {
    contentItems: result.content.map((c) => (c.type === "text" ? { type: "inputText", text: c.text } : { type: "inputImage", imageUrl: `data:${c.mimeType};base64,${c.data}` })),
    success: !result.isError,
  };
}

const failed = (text: string): Json => toolResponse({ content: [{ type: "text", text }], isError: true });

interface Queued {
  input: AgentInput;
  uuid: string;
}

/**
 * Owns one Codex thread's app server. The server stays up between turns; after an app restart the
 * thread is resumed from its stored id (Codex's thread id, which nimis keeps as the session id).
 */
export class CodexRunner implements AgentRunner {
  /** Null when Codex couldn't be started at all. */
  private conn: CodexConnection | null = null;
  private terminals?: BackgroundTerminals;
  /** Whether a sub-agent has worked in this session. Commands it left running aren't in the terminals' list. */
  private hadSubagents = false;
  private events: CodexEvents;
  private ready: Promise<string | null>;
  private threadId: string | null = null;
  /** The running turn's id, or "" between asking for a turn and Codex saying it started. */
  private turnId: string | null = null;
  private startingInput?: string;
  private previewTurn?: string;
  private dashboardImages = new DashboardImages();
  private pathOnlyViews = false;
  private queue: Queued[] = [];
  private stopped = false;
  private exited = false;
  private exitedPromise: Promise<void>;
  private resolveExited!: () => void;
  private approvals = new Map<string, AbortController>();
  private forms = new Set<AbortController>();
  private interruptedFormTurn: string | null = null;
  private turnBoundCalls = new Set<AbortController>();
  /** Stop was pressed while a turn was starting: it's interrupted once Codex says which turn it is. */
  private interruptPending: ((result?: Promise<void>) => void)[] = [];
  /** How many times Stop was pressed, so a steer that comes back afterwards knows. */
  private interrupts = 0;
  /** turn/steer requests Codex hasn't answered yet, by message: the turn's end waits for them. */
  private steering = new Map<string, { input: AgentInput; answered: Promise<void> }>();
  /** Messages Codex took into the running turn, and how many times Stop had been pressed when they were sent. */
  private accepted: (Queued & { interrupts: number })[] = [];
  /**
   * The running turn was interrupted for another message, not by Stop. Codex forgets what it took into
   * the turn but hadn't shown the model, so the turn's end sends those messages again.
   */
  private keepUnread = false;
  /**
   * Messages meant for the running turn that it didn't take (Codex turned the steer down, or it came
   * while the turn's end was held): sent next, unless Stop was pressed since, when the turn closes them.
   */
  private refused: (Queued & { interrupts: number })[] = [];
  /** The completed turn awaiting steers and the final terminal list. */
  private held: Json | null = null;
  private finalRead?: Promise<void>;
  private deferredTurnId: string | null = null;
  private stoppedDeferredTurn: string | null = null;
  private deferredRequests = new Map<string, { turn: string; cancel: () => void }>();
  private deferredTraffic: (() => void)[] = [];
  /** Items as they started, for an approval that needs more than its request says (a patch's files). */
  private patches = new Map<string, Json>();
  private model: string | null;
  private effort: EffortLevel;
  private mode: PermissionMode;
  private planProfile: string | null | undefined;
  private turnMode: PermissionMode | null = null;
  activeSettings: Thread["activeSettings"];
  private servers: ToolServer[];
  /** Where the sandbox lets commands write: the thread's folder and its git folders. */
  private writableRoots: string[];
  /** Instructions a resumed session doesn't have yet, sent ahead of its next message (see start). */
  private restate: { text: string; fingerprint: string } | null = null;

  constructor(
    private thread: Thread,
    private hooks: RunnerHooks,
    transport: TransportFactory = processTransport,
    /** Finds the thread's git folders (see gitDirs); tests pass their own. */
    private findGitDirs: (cwd: string) => Promise<string[]> = gitDirs,
  ) {
    this.model = thread.model;
    this.effort = thread.effort;
    this.mode = thread.permissionMode;
    this.writableRoots = [thread.cwd];
    this.servers = sessionServers(hooks);
    this.events = new CodexEvents(thread.sessionId);
    this.exitedPromise = new Promise((resolve) => (this.resolveExited = resolve));
    let conn: CodexConnection;
    try {
      conn = new CodexConnection(transport(thread.cwd, hooks.track, undefined, { ...hooks.env, ...accountEnv(hooks.account) }));
    } catch (err) {
      // No Codex to run: the session ends at once, saying why.
      this.ready = Promise.resolve(null);
      queueMicrotask(() => this.exit(err instanceof Error ? err : new Error(String(err))));
      return;
    }
    this.conn = conn;
    conn.onNotification((method, params) => this.onNotification(method, params));
    conn.onRequest((method, params, id) => this.onRequest(method, params, String(id)));
    conn.onClose((error) => this.exit(this.stopped ? null : (error ?? new Error("Codex's app server stopped."))));
    this.ready = this.start(conn).catch((err) => {
      if (!this.stopped) this.exit(err instanceof Error ? err : new Error(String(err)));
      void conn.close();
      return null;
    });
  }

  private async start(conn: CodexConnection): Promise<string> {
    const server = await conn.initialize();
    await confirmCodexAccount(conn, server, this.hooks.account, this.thread.cwd);
    // Older servers can silently ignore turn/start's permissions field and keep the previous
    // turn's sandbox. Only offer Plan on versions supporting the tested profile behavior.
    this.planProfile = supportsProfile(server, "plan") ? `nimis_plan_${randomBytes(16).toString("hex")}` : null;
    this.writableRoots = this.thread.projectId === NO_PROJECT ? [this.thread.cwd] : [this.thread.cwd, ...(await this.findGitDirs(this.thread.cwd))];
    const policy = codexPolicy(this.mode, this.writableRoots, this.planProfile);
    const instructions = developerInstructions(this.servers, this.thread);
    const fingerprint = createHash("sha256").update(instructions).digest("hex").slice(0, 16);
    const known = this.hooks.sessionInstructions;
    const common = {
      cwd: this.thread.cwd,
      ...(this.model && { model: this.model }),
      approvalPolicy: policy.approvalPolicy,
      ...(policy.permissions ? { permissions: policy.permissions } : { sandbox: policy.sandbox }),
      // A later turn can switch to Plan without restarting the server.
      config: { "features.default_mode_request_user_input": true, ...(this.planProfile && planConfig(this.planProfile, this.hooks)) },
      developerInstructions: instructions,
    };
    // A resumed or forked Codex session keeps its original tools and ignores any others it's given.
    // Hash the exact wire catalog.
    const tools = [...dynamicTools(this.servers), inputTool];
    const catalog = createHash("sha256").update(JSON.stringify(tools)).digest("hex");
    const saved = this.hooks.sessionTools;
    const forkedFrom = this.hooks.freshSession ? null : this.thread.forkedFrom;
    const refresh = !!(this.thread.sessionId || forkedFrom) && !!saved && saved.given !== catalog && !saved.deferRefresh();
    const resume = this.thread.sessionId && !refresh;
    const fork = this.thread.sessionId || refresh ? null : forkedFrom;
    let result: Json;
    this.pathOnlyViews = !!(resume || fork); // Only thread/start accepts experimentalRawEvents.
    if (resume) {
      result = await conn.request<Json>("thread/resume", { threadId: this.thread.sessionId, ...common });
    } else if (fork) {
      if (!fork.codexTurnId) throw new Error("This reply has no recorded Codex turn to fork from.");
      try {
        result = await conn.request<Json>("thread/fork", { threadId: fork.sessionId, lastTurnId: fork.codexTurnId, ...common });
      } catch (error) {
        throw new Error(`Could not fork this turn. Check that Codex is up to date and still has the original session. ${error instanceof Error ? error.message : error}`);
      }
    } else {
      result = await conn.request<Json>("thread/start", { ...common, dynamicTools: tools, experimentalRawEvents: true });
    }
    const thread = isObj(result) && isObj(result.thread) ? result.thread : {};
    if (fork) checkFork(result, fork, common.cwd);
    if (policy.permissions && (!isObj(result.activePermissionProfile) || result.activePermissionProfile.id !== policy.permissions ||
      !isObj(result.sandbox) || result.sandbox.type !== "readOnly")) throw new Error(PLAN_UNAVAILABLE);
    const threadId = typeof thread.id === "string" ? thread.id : resume ? this.thread.sessionId : null;
    if (!threadId) throw new Error("Codex's app server started a thread without an id.");
    if (this.stopped || this.exited) throw new Error("Codex stopped during startup.");
    // A fork has its source session's tools, which are these only if that session was given them.
    if (!resume && (!fork || saved?.given === catalog)) saved?.started(threadId, catalog, refresh);
    this.threadId = threadId;
    this.terminals = new BackgroundTerminals(conn, threadId, event => this.emit({ type: "record", event }));
    // A resumed thread keeps the instructions it was started with, whatever thread/resume is given, so
    // changed ones go ahead of its next message.
    if (known && known.given !== fingerprint) {
      if (resume || fork) this.restate = { text: instructions, fingerprint };
      else known.record(fingerprint);
    }
    const children = resume && thread.id === this.thread.sessionId ? this.hooks.codexChildren?.(threadId) : undefined;
    this.events.setThread(threadId, children);
    const model = isObj(result) && typeof result.model === "string" ? result.model : this.model;
    this.emit({ type: "record", event: { kind: "session", sessionId: threadId, model: model ?? null, ...(refresh && { toolsRefreshed: true }) } });
    // The plan's limits as they stand, before the first turn reports them.
    const readAt = Date.now();
    void conn.request<Json>("account/rateLimits/read").then(
      (r) => {
        const report = isObj(r) && initialLimitReport(r, readAt);
        if (report) this.emit(report);
      },
      () => {},
    );
    return threadId;
  }

  private get liveTurn(): boolean {
    return !!this.turnId && !!this.threadId && !!this.conn && !this.stopped && !this.held && !this.interruptPending.length;
  }

  get previewInput(): string | null {
    return this.liveTurn && this.turnId === this.previewTurn ? this.startingInput ?? null : null;
  }

  get canSteer(): boolean {
    // A mode change only reaches Codex on turn/start. Don't steer into the old policy.
    return this.liveTurn && this.events.compactRequested === null && this.turnMode === this.mode;
  }

  // Closing the server would drop any skill lookup still waiting in the composer.
  private skillLookups = 0;

  async composerCommands(timeoutMs?: number) {
    if (!this.conn || !this.threadId) return [];
    this.skillLookups++;
    const result = await this.conn.request("skills/list", { cwds: [this.thread.cwd] }, undefined, timeoutMs)
      .finally(() => this.skillLookups--);
    if (!isObj(result) || !Array.isArray(result.data)) return [];
    return result.data.flatMap(entry => {
      if (!isObj(entry) || !Array.isArray(entry.skills)) return [];
      return entry.skills.flatMap((s: unknown) =>
        isObj(s) && s.enabled === true && typeof s.name === "string" && typeof s.description === "string"
          ? [{ name: s.name, description: s.description, skill: true }] : []);
    });
  }

  send(input: AgentInput, uuid: string, priority?: "next"): void {
    if (this.stopped) return;
    const conn = this.conn;
    if (priority === "next" && this.held) {
      this.refused.push({ input, uuid, interrupts: this.interrupts });
      return;
    }
    if (priority === "next" && this.turnId && this.threadId && conn && !input.compact) {
      // Folded into the running turn after its current step. The turn's end waits for Codex's answer,
      // so the message is either the turn's (accepted) or sent again after it (turned down). An answer
      // that comes after a Stop already closed the message is ignored.
      const interrupts = this.interrupts;
      const answered = (accepted: boolean) => {
        if (!this.steering.delete(uuid)) return;
        if (accepted) this.accepted.push({ input, uuid, interrupts });
        else this.refused.push({ input, uuid, interrupts });
      };
      const steer = conn
        .request("turn/steer", { threadId: this.threadId, input: codexInput(input), clientUserMessageId: uuid, expectedTurnId: this.turnId })
        .then(
          () => answered(true),
          () => answered(false),
        );
      this.steering.set(uuid, { input, answered: steer });
      return;
    }
    // Queued at once, so a Stop pressed while the session is still starting finds it.
    this.queue.push({ input, uuid });
    void this.ready.then(() => this.next());
  }

  /** Starts a turn for the next queued message, unless one is running. */
  private next(): void {
    const conn = this.conn;
    if (this.turnId !== null || this.stopped || !this.threadId || !conn) return;
    const item = this.queue.shift();
    if (!item) return;
    this.turnId = "";
    this.startingInput = item.uuid;
    this.previewTurn = undefined;
    this.turnMode = this.mode;
    const threadId = this.threadId;
    const policy = codexPolicy(this.mode, this.writableRoots, this.planProfile ?? null);
    const compact = !!item.input.compact && !item.input.images.length;
    // Compaction accepts no turn settings. Don't claim it uses the next turn's choices.
    if (compact) this.events.compactRequested = item.uuid;
    else this.activeSettings = { model: this.model, effort: this.effort, permissionMode: this.mode };
    const reminder = !compact && this.restate ? codexText(restatement(this.restate.text)) : [];
    const history = compact ? null : this.hooks.sessionTools?.history();
    const start = () => conn.request<Json>("turn/start", {
      threadId,
      clientUserMessageId: item.uuid,
      input: [...reminder, ...(history ? codexText(history) : []), ...codexInput(item.input)],
      ...(this.model && { model: this.model }),
      effort: this.effort,
      approvalPolicy: policy.approvalPolicy,
      ...(policy.permissions ? { permissions: policy.permissions } : { sandboxPolicy: policy.sandboxPolicy }),
      cwd: this.thread.cwd,
    }, result => {
      // Bind in wire order. The first tool can arrive in the same chunk,
      // before the promise continuation runs. A replacement turn has no claim.
      if (this.startingInput === item.uuid && isObj(result) && isObj(result.turn) && typeof result.turn.id === "string")
        this.previewTurn = result.turn.id;
    });
    const request = compact ? conn.request("thread/compact/start", { threadId }) : start();
    request.then(
      (result) => {
        // A rejected start never delivered the instructions. Keep them for retry.
        try {
          if (reminder.length && this.restate) {
            this.hooks.sessionInstructions?.record(this.restate.fingerprint);
            this.restate = null;
          }
          if (history) this.hooks.sessionTools?.delivered(threadId);
        } catch (err) {
          return conn.fail(err);
        }
        const turn = isObj(result) && isObj(result.turn) ? result.turn : null;
        if (this.turnId === "" && turn && typeof turn.id === "string") this.turnStarted(turn.id);
      },
      (err) => {
        if (this.stopped) return;
        // The turn never started: it ends here, failed, answering the message so it isn't sent again.
        this.events.compactRequested = null;
        this.turnId = null;
        this.startingInput = undefined;
        this.activeSettings = undefined;
        this.finishInterrupt();
        // Stop leaves it whatever waited for the turn as well.
        const waited = this.refused.splice(0).map((r) => r.uuid);
        this.endUnstarted([item.uuid, ...waited], waited, err instanceof Error ? err.message : String(err), true);
        this.next();
      },
    );
  }

  /** Codex said which turn is running; one the user already stopped is interrupted now. */
  private turnStarted(turnId: string): void {
    // A backend confirmation can outlive provider approval. Invalidate it
    // even if the next turn starts before completion of the previous one.
    if (this.turnId !== turnId) {
      this.dashboardImages = new DashboardImages();
      for (const call of this.turnBoundCalls) call.abort();
    }
    this.turnId = turnId;
    if (!this.interruptPending.length || !this.threadId || !this.conn) return;
    this.interruptedFormTurn = turnId;
    this.finishInterrupt(this.conn.request<void>("turn/interrupt", { threadId: this.threadId, turnId }));
  }

  /** A deferred Stop reports the real RPC result, or finishes if the turn never started. */
  private finishInterrupt(result?: Promise<void>): void {
    for (const finish of this.interruptPending.splice(0)) finish(result);
  }

  /** Ends messages that never got a turn of their own as a failed turn that answers them. Stop discarded the `unread` ones. */
  private endUnstarted(answers: string[], unread: string[], failure: string, providerFailed?: true): void {
    this.emit({ type: "turn-start" });
    this.emit({ type: "record", providerFailed, event: { kind: "turn-end", ok: false, unstarted: true, failure, durationMs: 0, turns: 0, sessionCostUsd: null, answers, ...(unread.length && { unread }) } });
  }

  async interrupt({ keepUnread = false }: InterruptOptions = {}): Promise<void> {
    this.keepUnread = keepUnread && this.turnId !== null;
    if (!keepUnread) {
      // What waits for the running turn to end goes with it, as if the turn had turned it down before the Stop.
      if (this.turnId !== null) this.refused.push(...this.queue.splice(0).map((q) => ({ ...q, interrupts: this.interrupts })));
      this.interrupts++;
    }
    this.interruptedFormTurn = this.turnId;
    for (const form of this.forms) form.abort();
    if (this.held) {
      // The turn is over, waiting on steers Codex hasn't answered: it ends now, as if it had taken them.
      for (const [uuid, { input }] of this.steering) this.accepted.push({ input, uuid, interrupts: keepUnread ? this.interrupts : -1 });
      this.steering.clear();
      const held = this.held;
      // The provider can already be working on a later turn. Stop that turn
      // immediately and discard its waiting requests before replaying traffic.
      if (this.deferredTurnId && this.conn) {
        this.stoppedDeferredTurn = this.deferredTurnId;
        this.cancelDeferred(this.deferredTurnId);
        await this.conn.request("turn/interrupt", { threadId: this.threadId, turnId: this.deferredTurnId });
      }
      await this.finalRead;
      if (this.held === held) this.endHeld();
      return;
    }
    if (this.turnId === null) {
      // Nothing running yet (the session is still starting): what's waiting never starts.
      const waiting = this.queue.splice(0).map((q) => q.uuid);
      if (waiting.length) this.endUnstarted(waiting, waiting, "Interrupted.");
      return;
    }
    if (this.turnId === "" || !this.threadId || !this.conn) {
      return new Promise<void>(resolve => this.interruptPending.push(resolve));
    }
    await this.conn.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId });
  }

  async setPermissionMode(mode: PermissionMode): Promise<PermissionMode> {
    // Codex takes the policy with each turn, so it applies from the next one.
    if (mode === "plan" && this.planProfile === null) throw new Error(PLAN_UNAVAILABLE);
    this.mode = mode;
    return mode;
  }

  // Experimental in 0.177.3. Only a positive acknowledgement changes what we
  // show for this turn. Older servers and disappearing targets use turn/start.
  private async updateTurn(change: { model: string } | { effort: EffortLevel }): Promise<void> {
    const active = this.activeSettings;
    if (!active || !this.liveTurn || !this.conn) return;
    try {
      await this.conn.request("turn/settings/update", { threadId: this.threadId, turnId: this.turnId, ...change }, result => {
        if (isObj(result) && result.status === "targetUnavailable") return;
        if (!isObj(result) || result.status !== "applied") throw new Error("Codex did not confirm the settings change.");
        // Only its own snapshot, and before a subsequent model/rerouted notification.
        Object.assign(active, change);
      });
    } catch (err) {
      if (err instanceof CodexRpcError && err.code === -32601) return;
      throw err;
    }
  }

  async readFile(path: string, maxBytes: number): Promise<string | null> {
    if (!this.conn || !this.threadId) return null;
    // A running turn keeps the mode it started in.
    const policy = codexPolicy((this.turnId && this.turnMode) || this.mode, this.writableRoots, this.planProfile ?? null);
    const { account, accountsRoot } = this.hooks;
    return readAsCodex(this.conn, {
      threadId: this.threadId, cwd: this.thread.cwd,
      ...(policy.sandboxPolicy ? { sandboxPolicy: policy.sandboxPolicy, hidden: {} } : { sandboxPolicy: { type: "readOnly", networkAccess: false }, hidden: hiddenSignIns(accountsRoot, account) }),
    }, path, maxBytes);
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    await this.updateTurn({ effort });
    this.effort = effort;
  }

  async setModel(model: string): Promise<void> {
    await this.updateTurn({ model });
    this.model = model;
  }

  async stopTask(taskId: string, recheck?: () => void): Promise<void> {
    if (!this.terminals) throw new Error("Codex is not running.");
    await this.terminals.stop(taskId, recheck);
  }

  async backgroundTask(): Promise<boolean> {
    return false;
  }

  get canClose(): boolean {
    return !this.skillLookups && !this.hadSubagents && !!this.terminals?.none;
  }

  async stop(): Promise<void> {
    if (this.stopped) return this.exitedPromise;
    this.stopped = true;
    this.terminals?.close();
    this.cancelDeferred();
    this.cancelApprovals();
    if (this.conn) await this.conn.close();
    this.exit(null);
    return this.exitedPromise;
  }

  private exit(error: Error | null): void {
    if (this.exited) return;
    this.flushImageRecords();
    this.exited = true;
    this.finishInterrupt();
    this.terminals?.close();
    this.cancelDeferred();
    this.cancelApprovals();
    this.deferredTraffic.length = 0;
    this.hooks.onExit(error);
    this.resolveExited();
  }

  private emit(event: AgentEvent): void {
    if (this.exited) return;
    try {
      this.hooks.onEvent(event);
    } catch (err) {
      // Its record couldn't be saved, say. Only this session ends: thrown from here, it would end the whole backend.
      if (!this.conn) throw err;
      this.conn.fail(err);
    }
    // A command that ends is a result, or in the background a task's end.
    if (event.type === "record" && (event.event.kind === "tool-results" || event.event.kind === "task")) this.addNote();
  }

  /**
   * Adds what nimis has to tell the agent to the conversation, for the model's next request to include. A
   * steer would cost a request of its own when it comes as the turn is ending.
   */
  private addNote(): void {
    const text = this.hooks.note?.();
    if (!text) return;
    const items = [{ type: "message", role: "user", content: [{ type: "input_text", text }] }];
    void this.conn?.request("thread/inject_items", { threadId: this.threadId, items }).catch(() => {});
  }

  checkNotes(): void {
    if (this.liveTurn && this.events.compactRequested === null) this.addNote();
  }

  private imageReads = new Set<Promise<void>>();
  private imageRecords: Extract<AgentEvent, { type: "record" }>[] = [];

  /** Never let an image result overtake the final reply. A forced end keeps the
   * original path-only records, even if a volume hasn't answered. */
  private flushImageRecords() {
    this.imageReads.clear();
    for (const event of this.imageRecords.splice(0)) this.emit(event);
  }

  private emitAll(events: AgentEvent[]): void {
    for (const event of events) {
      // A queued reply would clear the next partial. Numbered screenshots and
      // requests must see the preceding history immediately, even on slow disks.
      if (this.imageReads.size && (event.type === "turn-start" ||
          (event.type === "stream-start" && event.text && this.imageRecords.some(e => e.event.kind === "reply")) ||
          (event.type === "record" && (event.event.kind === "turn-end" ||
            (event.event.kind === "tool-results" && event.event.results.some(r => r.images?.length)) || this.imageRecords.length >= 64)))) this.flushImageRecords();
      if (event.type === "record") {
        // Bound completed copies too, while waiting for a slower read.
        if (event.viewedImage && event.event.kind === "tool-results" &&
            this.imageRecords.filter(e => e.viewedImage).length < 4) {
          const read = this.hooks.readViewedImage?.(event.viewedImage);
          if (read) {
            const result = event.event.results[0];
            let timeout: NodeJS.Timeout;
            const limit = new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 2000); });
            const done = Promise.race([read, limit]).catch(() => null).then(image => {
              clearTimeout(timeout);
              if (!this.imageReads.delete(done)) return;
              if (image) result.images = [image];
              if (!this.imageReads.size) this.flushImageRecords();
            });
            this.imageReads.add(done);
            // A user's local copy mustn't become an agent's numbered question preview.
            event.lateImages = true;
          }
        }
        if (this.imageReads.size) {
          this.imageRecords.push(event);
          continue;
        }
      }
      this.emit(event);
    }
  }

  private onNotification(method: string, params: unknown, replay = false): void {
    if (this.stopped || this.exited) return;
    if (method === "rawResponseItem/completed") {
      if (this.hooks.previewToolImage && this.previewInput && isObj(params) && params.threadId === this.threadId && params.turnId === this.turnId)
        this.dashboardImages.accept(params.item, this.hooks.previewToolImage);
      return;
    }
    if (this.threadId && isObj(params) && typeof params.threadId === "string" && params.threadId !== this.threadId) this.hadSubagents = true;
    // A provider-initiated turn can start during the final read. Keep its
    // messages together so it cannot reset the previous turn's answers.
    if (method !== "serverRequest/resolved" && this.held && isObj(params) && params.threadId === this.threadId &&
        (method === "turn/started" || this.deferredTraffic.length)) {
      if (isObj(params.turn) && typeof params.turn.id === "string") {
        if (method === "turn/started") this.deferredTurnId = params.turn.id;
        if (method === "turn/completed") {
          this.cancelDeferred(params.turn.id);
          if (params.turn.id === this.deferredTurnId) this.deferredTurnId = null;
        }
      }
      this.deferredTraffic.push(() => this.onNotification(method, params, true));
      return;
    }
    if (method === "turn/started" && isObj(params) && isObj(params.turn) && typeof params.turn.id === "string" && params.threadId === this.threadId) {
      this.turnStarted(params.turn.id);
    }
    // A provider reroute describes this turn only. Keep the user's next model selection.
    if (method === "model/rerouted" && isObj(params) && this.liveTurn && this.activeSettings
      && params.threadId === this.threadId && params.turnId === this.turnId
      && typeof params.toModel === "string" && params.toModel.trim()) {
      this.activeSettings.model = params.toModel;
      this.emit({ type: "turn-settings" });
      return;
    }
    if (isObj(params) && isObj(params.item) && params.item.type === "fileChange" && typeof params.item.id === "string") {
      const key = codexItemKey(params.threadId, params.item.id);
      if (method === "item/started") this.patches.set(key, params.item);
      if (method === "item/completed") this.patches.delete(key);
    }
    if (method === "serverRequest/resolved" && isObj(params)) this.cancelApproval(params.requestId);
    if (method === "turn/completed" && isObj(params) && params.threadId === this.threadId) {
      if (this.held) return;
      if (isObj(params.turn) && params.turn.id === this.stoppedDeferredTurn) this.stoppedDeferredTurn = null;
      this.held = params;
      this.cancelApprovals();
      // Manual compaction cannot start commands. Close it synchronously so a
      // subsequent independent request can refresh the tool catalog.
      if (this.events.compactRequested !== null && !this.steering.size) return this.endHeld();
      if (this.activeSettings) {
        this.activeSettings = undefined;
        this.emit({ type: "turn-settings" });
      }
      this.finalRead = this.terminals?.refresh(true);
      void Promise.all([this.steered(), this.finalRead, ...this.imageReads]).then(() => {
        if (this.held === params) this.endHeld();
      });
      return;
    }
    if (method === "item/started" && isObj(params) && params.threadId === this.threadId &&
        isObj(params.item) && params.item.type === "commandExecution") this.terminals?.commandStarted();
    if (isObj(params) && (method === "item/started" || method === "item/completed" || method === "turn/started" || method === "turn/completed")) {
      // A replay may predate opt-in. Keep its ordinary Read reference only.
      const capture = !replay && !this.held && params.threadId === this.threadId && params.turnId === this.turnId;
      this.emitInOrder(params.threadId, () => {
        const events = this.events.notification(method, params, capture);
        // Never substitute a later screenshot for a missing direct view or
        // count nested screenshots that the wrapper may not have forwarded.
        const nested = isObj(params.item) && typeof params.item.id === "string" && params.item.id.startsWith("exec-");
        if (capture && (nested || this.pathOnlyViews)) {
          for (const event of events) {
            if (event.type !== "record" || event.event.kind !== "tool-results") continue;
            if (nested) event.lateImages = true;
            const missing = nested ? !this.dashboardImages.hasWrapper : this.pathOnlyViews;
            if (missing && (event.viewedImage || (nested && event.event.results.some(r => r.images?.length))))
              this.hooks.previewToolImage?.(null);
          }
        }
        return events;
      });
    } else this.emitAll(this.events.notification(method, params));
  }

  /** A launch may be queued behind a terminal read. Order child records
   * with it, without delaying approvals, cancellation or patch lookup. */
  private emitInOrder(thread: unknown, records: () => AgentEvent[]): void {
    if (this.held && this.deferredTraffic.length && typeof thread === "string" && thread !== this.threadId) {
      this.deferredTraffic.push(() => this.emitInOrder(thread, records));
    } else this.emitAll(records());
  }

  /** Waits for Codex to answer every steer sent into the turn. */
  private async steered(): Promise<void> {
    while (this.steering.size) await Promise.allSettled([...this.steering.values()].map((s) => s.answered));
  }

  private endHeld(): void {
    const params = this.held;
    this.held = null;
    if (params) this.turnCompleted(params);
  }

  /**
   * Ends the turn, once Codex has said which steers it took. A steer it turned down is sent again
   * next, unless Stop was pressed since it was sent: then the stopped turn closes it. The same goes for
   * one it took but hadn't read when the turn was interrupted for another message.
   */
  private turnCompleted(params: Json): void {
    if (this.stopped || this.exited) return;
    // A turn can stop or fail before Codex echoes its initial user item. Close it
    // with its turn too, or the backend waits forever before draining the queue.
    const unreadInput = this.startingInput && !this.events.hasRead(this.startingInput) && isObj(params.turn)
      && (params.turn.status !== "completed" || params.turn.id === this.interruptedFormTurn) ? this.startingInput : undefined;
    if (unreadInput) this.events.closeWithTurn(unreadInput);
    this.startingInput = undefined;
    const refused = this.refused.splice(0).filter(r => {
      // Stop discards even an automated notice. Keep its receipt so it stays stopped.
      if (r.interrupts !== this.interrupts || !r.input.onSteerRefused) return true;
      this.events.closeWithTurn(r.uuid);
      r.input.onSteerRefused();
      return false;
    });
    const unread: Queued[] = [];
    // Codex reports a message as it adds it to the conversation, so one an interrupted turn didn't report was dropped.
    // Without an interrupt there's no telling.
    const interrupted = isObj(params.turn) && params.turn.status === "interrupted";
    const discarded: string[] = [];
    for (const a of this.accepted.splice(0)) {
      const retry = this.keepUnread && a.interrupts === this.interrupts && !this.events.hasRead(a.uuid);
      if (retry && !a.input.onSteerRefused) unread.push({ input: a.input, uuid: a.uuid });
      else {
        if (interrupted && !this.events.hasRead(a.uuid)) discarded.push(a.uuid);
        this.events.closeWithTurn(a.uuid);
        if (retry) a.input.onSteerRefused?.();
      }
    }
    this.keepUnread = false;
    for (const r of refused) if (r.interrupts !== this.interrupts) {
      discarded.push(r.uuid);
      this.events.closeWithTurn(r.uuid);
    }
    // A manual compact can finish while discovery for an earlier turn is retrying.
    const unverified = this.events.compactRequested === null && this.terminals?.uncertain;
    if (unverified && isObj(params.turn) && params.turn.status === "completed") {
      params = { ...params, turn: { ...params.turn, status: "failed", error: {
        message: "Codex finished its turn, but Nimis could not verify which background commands are still running. Check before retrying.",
      } } };
    }
    const events = this.events.notification("turn/completed", params);
    this.activeSettings = undefined;
    for (const e of events) {
      if (e.type !== "record" || e.event.kind !== "turn-end") continue;
      if (unreadInput) e.unreadInput = unreadInput;
      if (discarded.length) e.event.unread = discarded;
      if (unverified) e.event.commandsUnverified = true;
      if (isObj(params.turn) && params.turn.status === "failed") e.providerFailed = true;
      if (this.stoppedDeferredTurn) e.deferInterrupt = true;
    }
    this.emitAll(events);
    this.turnId = null;
    this.finishInterrupt();
    this.queue.unshift(...unread, ...refused.filter((r) => r.interrupts === this.interrupts).map(({ input, uuid }) => ({ input, uuid })));
    this.deferredTurnId = null;
    for (const dispatch of this.deferredTraffic.splice(0)) dispatch();
    this.next();
  }

  private onRequest(method: string, params: unknown, requestId: string): Promise<unknown> {
    if (this.exited || this.stopped) return Promise.reject(new CodexRpcError("Session stopped.", -32603));
    const p = isObj(params) ? params : {};
    if (this.stoppedDeferredTurn && p.threadId === this.threadId &&
        (p.turnId ?? this.deferredTurnId ?? this.turnId) === this.stoppedDeferredTurn) {
      return Promise.reject(new CodexRpcError("Turn stopped.", -32603));
    }
    if (this.held && this.deferredTraffic.length && p.threadId === this.threadId) {
      // Preserve the order of item starts and approval requests. A cancellation
      // or shutdown while waiting must prevent dispatch entirely.
      const turn = this.deferredTurnId;
      if (!turn || (p.turnId !== undefined && p.turnId !== turn)) {
        return Promise.reject(new CodexRpcError("Turn ended.", -32603));
      }
      return new Promise((resolve, reject) => {
        const cancel = () => {
          this.deferredRequests.delete(requestId);
          reject(new CodexRpcError("Request cancelled.", -32603));
        };
        this.deferredRequests.set(requestId, { turn, cancel });
        this.deferredTraffic.push(() => {
          if (this.deferredRequests.delete(requestId)) resolve(this.onRequest(method, params, requestId));
        });
      });
    }
    // Registration of a child's tool call (e.g. request_slot) precedes its dispatch.
    if (this.imageReads.size) this.flushImageRecords();
    switch (method) {
      case "item/commandExecution/requestApproval":
        return this.approve(requestId, p, "Bash", { command: shellCommand(String(p.command ?? "")) }).then((d) => ({ decision: d.allow ? "accept" : "decline" }));
      case "item/fileChange/requestApproval": {
        // The patch's files and diffs came with its item's start.
        const cached = this.patches.get(codexItemKey(p.threadId, p.itemId));
        const block = toolBlock(cached ?? { type: "fileChange", id: p.itemId, changes: [] })!;
        return this.approve(requestId, p, block.name, block.input as Json).then((d) => ({ decision: d.allow ? "accept" : "decline" }));
      }
      case "item/permissions/requestApproval":
        return this.approve(requestId, p, "RequestPermissions", { permissions: p.permissions, cwd: p.cwd }).then((d) => ({
          permissions: d.allow && isObj(p.permissions) ? Object.fromEntries(Object.entries(p.permissions).filter(([, v]) => v != null)) : {},
          scope: "turn",
        }));
      case "item/tool/requestUserInput":
        return this.ask(requestId, p);
      case "item/tool/call":
        return this.callTool(requestId, p);
      case "mcpServer/elicitation/request":
        return this.elicit(requestId, p);
      default:
        return Promise.reject(new CodexRpcError(`Nimis doesn't handle ${method}.`, -32601));
    }
  }

  private async elicit(requestId: string, p: Json): Promise<Json> {
    const cancel = { action: "cancel", content: null, _meta: null };
    const form = parseForm(p);
    if (!form) return { ...cancel, action: "decline" };
    const current = () => this.liveTurn && this.threadId === p.threadId && this.turnId === p.turnId &&
      this.interruptedFormTurn !== p.turnId && isOrdinary(this.thread);
    if (!this.hooks.elicit || !current() || this.approvals.has(requestId)) return cancel;
    const controller = new AbortController();
    this.approvals.set(requestId, controller);
    this.turnBoundCalls.add(controller);
    this.forms.add(controller);
    const deadline = Date.now() + 300_000;
    const timer = setTimeout(() => controller.abort(), 300_000);
    const { signal } = controller;
    try {
      const reply = await Promise.race([
        new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
        this.hooks.elicit(form, signal),
      ]);
      if (!current() || signal.aborted || !reply || Date.now() >= deadline || this.approvals.get(requestId) !== controller) return cancel;
      if (reply.action === "decline") return { ...cancel, action: "decline" };
      const content = reply.action === "accept" && answers(form, reply.values);
      return content ? { action: "accept", content, _meta: null } : cancel;
    } catch {
      return cancel;
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.forms.delete(controller);
      this.turnBoundCalls.delete(controller);
      if (this.approvals.get(requestId) === controller) this.approvals.delete(requestId);
    }
  }

  /** Asks the user to approve a call, shown on the timeline as the tool call it's about. */
  private approve(requestId: string, p: Json, name: string, input: Json): Promise<ApprovalDecision> {
    const id = String(p.itemId ?? requestId);
    const toolUseId = this.events.toolId(p.threadId, id);
    this.emitInOrder(p.threadId, () => this.events.storeRequest({ type: "tool", id: toolUseId, name, input }, p.threadId));
    // Cancelled when Codex says the request was settled some other way, the turn ends or the session stops.
    const controller = new AbortController();
    this.approvals.set(requestId, controller);
    // Auto and Plan sandbox asks stay user-only. In bypass an explicit
    // permission request follows the safety setting. Questions stay watchable.
    const external = (typeof p.threadId === "string" && p.threadId !== this.threadId) ||
      (name === QUESTION_TOOL && (!this.turnId || p.threadId !== this.threadId || p.turnId !== this.turnId));
    // A queued follow-up can change the assignment before this decision.
    // Never forward its input using the previous assignment's authority.
    const reviewer = this.held && this.deferredTraffic.length ? undefined : this.events.reviewerId(p.threadId);
    const sandbox = name === "RequestPermissions" && this.mode === "bypassPermissions";
    const userOnly = !sandbox && name !== QUESTION_TOOL && (name === "RequestPermissions" ||
      this.mode === "auto" || this.mode === "plan" || (this.turnId !== null && (this.turnMode === "auto" || this.turnMode === "plan")));
    return this.hooks
      .requestApproval(name, input, toolUseId, typeof p.reason === "string" ? p.reason : undefined, controller.signal,
        external ? reviewer ?? "external" : undefined, sandbox ? "sandbox" : null, userOnly)
      .then((decision) => {
        if (typeof p.threadId === "string" && p.threadId !== this.threadId) {
          // Standalone permission requests have no item completion. A withdrawn
          // approval also has no user denial to close its row.
          if (!decision.allow && controller.signal.aborted) {
            this.emitInOrder(p.threadId, () => this.events.requestResult(p.threadId, id, "Approval withdrawn.", true));
          } else if (decision.allow && name === "RequestPermissions") {
            this.emitInOrder(p.threadId, () => this.events.requestResult(p.threadId, id, "Permissions approved."));
          }
        }
        // Native approval replies have no reason field. Send it while the tool is still
        // waiting, without delaying the decline or retrying in a later turn via send().
        if (!decision.allow && (decision.userReason || decision.bypassDenied) && name !== QUESTION_TOOL && !controller.signal.aborted &&
            this.turnId && p.turnId === this.turnId && p.threadId === this.threadId && !this.held) {
          // @prompt Codex denial with a reason
          const text = decision.userReason ? `Denied ${name}: ${decision.userReason}` : decision.message;
          // @endprompt
          const input = codexInput({ text, images: [], plainNames: decision.userReason ? plainNames(name).map(pos => pos + "Denied ".length) : undefined });
          void this.conn?.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.turnId, input }).catch(() => {});
        }
        return decision;
      })
      .finally(() => this.approvals.delete(requestId));
  }

  /** Codex's questions for the user, asked as nimis asks Claude's AskUserQuestion. */
  private async ask(requestId: string, p: Json): Promise<Json> {
    const raw = Array.isArray(p.questions) ? p.questions.filter(isObj) : [];
    // Answers are recorded in thread history. Never collect secrets through this form.
    if (raw.some(q => q.isSecret === true))
      throw new CodexRpcError("Nimis cannot collect secrets. Do not request them in chat. Stop dependent work.", -32602);
    const questions = codexQuestions({ questions: raw.map(({ question, header, options }) => ({ question, header, options: options ?? [] })) });
    if (!Array.isArray(p.questions) || p.questions.length !== raw.length || !questions ||
        raw.some(q => typeof q.id !== "string" || !q.id) || new Set(raw.map(q => q.id)).size !== raw.length)
      throw new CodexRpcError("Invalid questions. Stop dependent work until the user answers.", -32602);
    const decision = await this.approve(requestId, p, QUESTION_TOOL, { questions });
    const given = decision.allow && isObj(decision.input.answers) ? decision.input.answers : {};
    const answers: Json = Object.create(null);
    for (const [i, q] of raw.entries()) {
      const text = given[questions[i].question];
      answers[String(q.id)] = { answers: typeof text === "string" && text ? [text] : [] };
    }
    // Native questions have no dynamicToolCall completion to close the timeline row.
    if (decision.allow) this.emitInOrder(p.threadId, () => this.events.requestResult(p.threadId, String(p.itemId ?? requestId), "Answers submitted."));
    return { answers };
  }

  /** Runs one of nimis's tools for Codex, asking the user first where Claude Code would. */
  private async callTool(requestId: string, p: Json): Promise<Json> {
    const namespace = typeof p.namespace === "string" ? p.namespace : null;
    const name = String(p.tool ?? "");
    if (namespace === inputTool.name && name === "ask") {
      if (!this.liveTurn || p.threadId !== this.threadId || p.turnId !== this.turnId || typeof p.callId !== "string")
        return failed("Question outside the current turn. No answers received.");
      const questions = blockingQuestions(p.arguments);
      if (!questions) return failed("Provide distinct questions and choices. No answers received.");
      const decision = await this.approve(requestId, { ...p, itemId: p.callId }, QUESTION_TOOL, { questions });
      if (!decision.allow || !decision.input.answers) return failed("No answers received. Stop dependent work until the user answers.");
      return toolResponse({ content: [{ type: "text", text: JSON.stringify(decision.input.answers) }] });
    }
    const server = this.servers.find((s) => s.name === namespace) ?? (namespace === null ? this.servers.find((s) => s.tools.some((t) => t.name === name)) : undefined);
    const tool = server?.tools.find((t) => t.name === name);
    if (!server || !tool) return failed(`There's no tool named ${name}.`);
    // A child thread or late call must never act on the current turn's message from the user.
    const turnBound = (args: unknown) => server.name === "nimis" && (name === "stop_task" || needsCurrentTurn(name, args));
    const stale = (args: unknown) => turnBound(args)
      && (!this.liveTurn || p.threadId !== this.threadId || p.turnId !== this.turnId);
    // @prompt Codex stale tool request
    if (stale(p.arguments)) return failed(`This tool needs the current thread and turn.${helperImages(name)}`);
    // @endprompt
    const schedule = server.name === "nimis" ? scheduleRequestSchema(name) : undefined;
    const schema = schedule ?? (server.name === "nimis" && (strictAction(name) || name === "propose_assistant_settings" || name === "change_settings") ? z.strictObject(tool.shape) : z.object(tool.shape));
    const parsed = schema.safeParse(p.arguments ?? {});
    if (!parsed.success) return failed(`Invalid arguments: ${parsed.error.message}`);
    let args = parsed.data as Json;
    const fullName = mcpName(server.name, tool.name);
    // Plan asks before mutating tools. Auto and Bypass skip routine prompts.
    // Relaunch has its own policy after preparation, including in Plan.
    const personal = this.liveTurn && p.threadId === this.threadId && p.turnId === this.turnId
      && planWithoutApproval(this.thread.id, fullName, args);
    if (fullName !== RELAUNCH_TOOL && !tool.readOnly && this.mode === "plan" && !personal) {
      const decision = await this.approve(requestId, { itemId: p.callId, threadId: p.threadId }, fullName, args);
      if (!decision.allow) return failed(decision.message);
      if (stale(args) || stale(decision.input)) return failed("The turn changed during approval.");
      args = decision.input;
    }
    // Aborted as an approval is: when Codex settles the request some other way, the turn ends or the session stops.
    const controller = new AbortController();
    this.approvals.set(requestId, controller);
    if (turnBound(args)) this.turnBoundCalls.add(controller);
    try {
      const toolUseId = typeof p.callId === "string" ? this.events.toolId(p.threadId, p.callId) : undefined;
      return toolResponse(await tool.run(args, { ...(toolUseId ? { toolUseId } : {}), signal: controller.signal }));
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    } finally {
      this.turnBoundCalls.delete(controller);
      this.approvals.delete(requestId);
    }
  }

  private cancelDeferred(turn?: string): void {
    for (const request of this.deferredRequests.values()) {
      if (turn === undefined || turn === request.turn) request.cancel();
    }
  }

  private cancelApproval(id: unknown): void {
    this.deferredRequests.get(String(id))?.cancel();
    this.approvals.get(String(id))?.abort();
  }

  private cancelApprovals(): void {
    for (const controller of this.approvals.values()) controller.abort();
    this.approvals.clear();
  }
}

/** Only return receipt evidence after every page was read. A partial set could replay work. */
async function codexHistory(conn: CodexConnection, threadId: string): Promise<Transcript> {
  const received = new Set<string>();
  const codex: NonNullable<Transcript["codex"]> = {};
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    let page: Json;
    try {
      page = await conn.request<Json>("thread/turns/list", { threadId, itemsView: "full", cursor });
    } catch (err) {
      // Older app servers only support the unpaginated history request.
      if (cursor !== null || !(err instanceof CodexRpcError) || err.code !== -32601) throw err;
      const result = await conn.request<Json>("thread/read", { threadId, includeTurns: true });
      page = { data: isObj(result.thread) ? result.thread.turns : undefined };
    }
    if (!isObj(page) || !Array.isArray(page.data)) throw new Error("Missing Codex turns");
    for (const turn of page.data) {
      if (!isObj(turn) || (turn.itemsView !== undefined && turn.itemsView !== "full") || !Array.isArray(turn.items)) {
        throw new Error("Incomplete Codex turn");
      }
      let compact = false;
      let user = false;
      for (const item of turn.items) {
        if (!isObj(item) || typeof item.type !== "string") throw new Error("Missing Codex item");
        if (item.type === "contextCompaction") compact = true;
        if (item.type !== "userMessage") continue;
        user = true;
        if (typeof item.clientId === "string" && item.clientId) received.add(item.clientId);
        else {
          // Steers can arrive any time before the turn ends. Times are whole seconds.
          const end = typeof turn.completedAt === "number" ? turn.completedAt * 1000 + 999 : Infinity;
          codex.unidentifiedThrough = Math.max(codex.unidentifiedThrough ?? 0, end);
        }
      }
      // Manual compaction is a standalone turn without a client message ID.
      if (compact && !user && turn.status === "completed" && typeof turn.startedAt === "number") {
        codex.compactStartedAt = Math.max(codex.compactStartedAt ?? 0, turn.startedAt * 1000);
      }
    }
    if (page.nextCursor == null) break;
    if (typeof page.nextCursor !== "string" || !page.nextCursor || seen.has(page.nextCursor)) throw new Error("Invalid Codex history cursor");
    cursor = page.nextCursor;
    seen.add(cursor);
  } while (cursor);
  return { received, compactedAt: null, codex };
}

/**
 * Throws unless Codex's reply to thread/fork is a new session with the history up to the turn asked for
 * (all of it, without one), working in `cwd`. Older servers can silently ignore lastTurnId, so nothing
 * is sent to a session, or saved, before this.
 */
export function checkFork(result: Json, fork: { sessionId: string; codexTurnId?: string }, cwd: string): void {
  const thread = isObj(result) && isObj(result.thread) ? result.thread : {};
  const last = Array.isArray(thread.turns) ? thread.turns.at(-1) : null;
  const cut = fork.codexTurnId === undefined || (isObj(last) && last.id === fork.codexTurnId && last.status === "completed");
  if (thread.id === fork.sessionId || thread.forkedFromId !== fork.sessionId || result.cwd !== cwd || !cut) {
    throw new Error("Codex did not confirm the selected fork point and worktree. Update Codex and try again.");
  }
}

/** Asks a short-lived app server, bounding all of it, initialization included. */
async function briefly<T>(cwd: string, transport: TransportFactory, timeoutMs: number, use: (conn: CodexConnection, server: Json) => Promise<T>, home?: string): Promise<T> {
  const conn = new CodexConnection(home ? transport(cwd, undefined, undefined, accountEnv({ provider: "codex", home })) : transport(cwd));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("Codex took too long.")), timeoutMs)));
    return await Promise.race([conn.initialize().then((server) => use(conn, server)), timedOut]);
  } finally {
    clearTimeout(timer);
    await conn.close().catch(() => {});
  }
}

/** Copies a session, up to the end of one of its turns, into a new one to resume later. Returns its id. */
export async function forkCodexSession(cwd: string, fork: { sessionId: string; codexTurnId?: string }, transport: TransportFactory = processTransport, timeoutMs = 60_000, login?: AccountLogin): Promise<string> {
  if (!fork.codexTurnId) throw new Error("This reply has no recorded Codex turn.");
  const result = await briefly(cwd, transport, timeoutMs, async (conn, server) => {
    await confirmCodexAccount(conn, server, login, cwd);
    return conn.request<Json>("thread/fork", { threadId: fork.sessionId, lastTurnId: fork.codexTurnId, cwd });
  }, login?.home);
  checkFork(result, fork, cwd);
  const { id } = result.thread as Json;
  if (typeof id !== "string") throw new Error("Codex started a session without an id.");
  return id;
}

/** What the session received, or nothing if it can't be read. */
export async function readCodexTranscript(threadId: string, cwd: string, transport: TransportFactory = processTransport, timeoutMs = 15_000, home?: string): Promise<Transcript> {
  try {
    return await briefly(cwd, transport, timeoutMs, (conn) => codexHistory(conn, threadId), home);
  } catch {
    return { received: new Set(), compactedAt: null };
  }
}
