import { holdsPrWork, refusesFixes, scopedConflictPause, givesWork } from "./links";
import { latestLink } from "@shared/readyMerges";
import { openReviews, dashboardAction, type ReplyInput, type ReplySent } from "@shared/dashboardReview";
import { linkedDashboard, validateReview } from "./linkedDashboard";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { attentionStamp } from "./attentionDelivery";
import { isOrdinary } from "@shared/privacy";
import { prIdentity, STALE_DECISION } from "@shared/workDecision";
import { createHash, randomBytes, randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { parseWatchLine } from "@shared/watchUpdate";
import { prBlocker, isQuestion, notesByPr, marksReady } from "@shared/dashboard";
import { readyStack } from "./linkedReady";
import { desktopName, LINKED_ANSWER_UNCONFIRMED, PAIRED_TEXT_MAX, PAIRED_TURN_NEWS, type DesktopDirectory, type ThreadAccess } from "@shared/desktop";
import { changedQuestion, linkedAnswer, linkedQuestions, LINKED_CLIENT } from "./linkedQuestions";
import { type CallOutcome, PAIRED_CALLS_FEATURE } from "@shared/pairedCalls";
import { PairedThreads } from "./pairedThreads";
import { INSPECTION_UNAVAILABLE, type PAIRED_INSPECTIONS } from "./mcpInspection";
import { wakeTimes } from "./agentTime";
import { type AddProjectCall, PROJECT_FEATURE, LEAD_FEATURE, SCHEDULE_FEATURE, type ScheduleCall, AGENT_FEATURE, TURN_ONLY_FEATURE, STEER_ASSISTANT_FEATURE, WATCH_PATHS_FEATURE, ANSWER_FEATURE, ANSWER_LENGTH_ERRORS, CREATE_FEATURE, INSPECT_FEATURE, ORGANIZE_FEATURE, OUTCOME_CHECKS, PR_EVENTS, PR_FEATURE, PR_NEWS_MAX, QUEUE_FEATURE, READ_KINDS, handleAgentRequest, isPrEvent, reportsTurn, requestIds, WORKER_MODEL_FEATURE, PROVIDER_FEATURE, ROLLBACK_FEATURE, IMPORT_FEATURE, type AgentCall, type AgentReply, type CreateCall, type OrganizeCall, type PrEvent, type QueueCall } from "./pairedAgents";
import type { addProject } from "./mcp";
import { WATCH_EVENTS, ASSISTANT_UNWATCHED, WATCH_CIRCLE, newsEvent, watchesReview, type WatchNews } from "./watches";
import { PERMISSION_VALUES, isBusy, type TaskCounts, type Thread } from "@shared/types";
import { needsAttention, type BackendEvent } from "@shared/types";
import { z } from "zod";
import type { Backend } from "./backend";
import { withoutAccountNames } from "./desktopView";
import type { Store } from "./db";
import type { Relauncher } from "./relaunch";
import type { DesktopAction, DesktopJob, DesktopResponse, DesktopState, DesktopUpdate } from "@shared/desktop";
import { desktopRoute, type RouteQuery } from "@shared/desktopRoute";
import { isolatedTest } from "./testIsolation";
import { Lan, lanPost, endpoint } from "./desktopLan";
import { upgradePermissionMode, leastPermissive, permissionWithin, replyText, type PermissionMode } from "@shared/types";

import { hostname } from "node:os";
import { checkMember, digest, parseGroup, removalProof, member, members, mergeGroup, newKeys, open, seal, serveOrigin as address,
  sharedSecret, signedChange, type Group, type Keys, type Member } from "./deviceGroup";

const uuid = z.string().uuid();
const invitation = z.strictObject({
  group: z.string().length(64),
  signing: z.string(),
  exchange: z.string(),
  local: address.or(z.literal("")),
  remote: address.or(z.literal("")),
  address: z.string().optional(),
  cert: z.string().max(8192),
  id: uuid,
  secret: z.string().regex(/^[\w-]{43}$/),
  expires: z.number(),
});
type Invitation = z.infer<typeof invitation>;
const command = z.strictObject({
  id: uuid,
  instruction: z.number().int().optional(),
  workerInstruction: z.number().int().optional(),
  owner: uuid,
  project: uuid,
  reason: z.string().trim().min(1).max(512),
  action: z.enum(["start", "steer", "stop"]),
  operation: uuid,
  text: z.string().max(32000),
  ceiling: z.preprocess(upgradePermissionMode, z.enum(["auto", "bypassPermissions"])),
});
type LegacyLimit = "default" | "acceptEdits";
type Command = z.infer<typeof command> & { priorCeiling?: LegacyLimit };

// A queued operation must reach even an older peer with its original limit.
function wireCommand({ priorCeiling, ...c }: Command) {
  return { ...c, ceiling: priorCeiling ?? c.ceiling };
}
type Job = DesktopJob & {
  /** The peer binds receipts to the original owner. Local control can move separately. */
  receiptOwner?: string;
  device: string;
  key: string;
  prompt: string;
  repo?: string;
  queue: Command[];
  reported?: string;
  /** When it closed. Not kept by earlier versions. */
  closedAt?: number;
  failures?: string[];
  stops?: boolean;
  humanStop?: boolean;
  uncertain?: string;
  /** The operation the lead was last told is blocked, and why. */
  toldBlocked?: string;
  workerInstruction?: number;
};
/** How many of its finished assignments an agent gets with their results. */
const FULL_RESULTS = 10;
type Receipt = {
  terminal?: { id: string; thread: string; status: string; result?: string; seq?: number | string };
  messages?: string[];
  closed?: boolean;
  thread: string;
  owner: string;
  project: string;
  ceiling: PermissionMode;
  permissionsChanged?: boolean;
  priorWorkerMode?: LegacyLimit;
  stopped?: boolean;
  hashes?: Record<string, string>;
  seen: Record<string, string>;
};
type Pair = { sharing?: ThreadAccess; cert: string; url: string; device: string; secret: string };
const readyRank = (t: Thread) => (t.assistant ? "1" : "0") + t.id;
type Peer = Pair & {
  name?: string;
  manual?: string;
  projects: DesktopState["projects"];
  host?: PairedThreads;
  peerSharing?: ThreadAccess;
  /** From the caller's hello, including when only the caller can reach us. */
  acceptsQuestions?: boolean;
  directory?: DesktopDirectory;
  readyPrs?: DesktopState["readyPrs"];
  readyOwners?: [string, string][];
  confirmed?: string[];
  prompted?: string[];
  /** Renewed whenever the directory is replaced, so a window that has this one isn't sent it again. */
  directoryKey?: string;
  inputs?: { boot: string; changes: Record<string, string> };
  alerts: Map<string, string>;
  features: string[];
  online: boolean;
  path?: string;
  error?: string;
  polling?: boolean;
  refreshing?: Promise<void>;
  /** When the current directory was requested, by Desktops.ticks. */
  directoryAt?: number;
  directoryCheckedAt?: number;
  missingStackBases?: string[];
  /** The owner's stamp for the current directory, so it can answer that it's unchanged. Older desktops give none. */
  directoryStamp?: string;
  timer?: NodeJS.Timeout;
  boot?: string;
  scheduleSnapshot?: { boot: string; sequence: number };
  attempted: Set<string>;
};
/**
 * `seen` is the last state handled. `input` is the host's latest input that wasn't watch news when
 * news was last reported (see reportsTurn). `stoppedByWatcher` marks a stop the watcher made:
 * the latest input the thread had then, so only that turn's end is taken for it, or `true` before the host says (older ones don't).
 */
/** `prKey` names a watch's PR news on the owning Mac, so a watch started again never gets the old one's. */
/** A watch's `seen` for a thread it watched from its start, which no news matches. */
const FROM_START = "created";
const followRequest = z.strictObject({
  boot: uuid, revision: uuid.optional(),
  permissionMode: z.enum(PERMISSION_VALUES), events: z.array(z.enum(WATCH_EVENTS)).max(32),
  followPr: z.string().min(1).max(256), maxTurns: z.number().int().positive().optional(),
  continueOnPass: z.boolean().optional(), userRequested: z.boolean().optional(),
});
/** `asked` is the thread's pending requests (approvals, questions and forms) already known to the watch: each new one is needs-input news, as locally. */
type PairedWatch = { reopened?: true; hold?: { key: string; source: "direct" | "indirect" }; follow?: { key: string; ref: string }; watcher: string; device: string; thread: string; events: string[]; seen?: string; input?: number; stoppedByWatcher?: boolean | number; verbosePr?: string; prKey?: string; asked?: string[] };
/** A watch of a thread on the owning Mac for PR news, as the watcher's Mac states it (see Desktops.restatePr). */
const prWatchRequest = z.strictObject({
  quiet: z.array(z.string().max(256)).max(1000).optional(),
  readiness: z.union([z.literal(true), z.literal("lead")]).optional(), reopened: z.literal(true).optional(), hold: z.strictObject({ key: uuid, source: z.enum(["direct", "indirect"]) }).optional(), followKey: uuid.optional(), watcher: z.string().min(1).max(128), thread: z.string().min(1).max(128), key: z.string().uuid(),
  events: z.array(z.enum(PR_EVENTS)).max(PR_EVENTS.length), verbosePr: z.string().min(1).max(256).optional() });
type PrWatchRequest = z.infer<typeof prWatchRequest>;
// The owning desktop alone adds the ref it accepted, even if a live check
// retires the route before the matching withdrawal arrives.
type RegisteredWatch = PrWatchRequest & { acceptedRef?: string; tookOver?: boolean };
type PrWatchChange = { check: PrWatchRequest; follow?: z.infer<typeof followRequest>; recheck?: () => void; commit: (verbosePr?: string) => void };
const prNewsRequest = z.strictObject({ op: z.literal("prNews"), device: z.string(), gen: z.number().int().positive(),
  readyAck: z.array(z.number().int().nonnegative()).max(PR_NEWS_MAX).optional(),
  ack: z.array(z.number().int().nonnegative()).max(PR_NEWS_MAX), watches: z.array(prWatchRequest).max(1000),
  check: z.strictObject({ follow: followRequest.optional(), watcher: z.string(), thread: z.string() }).optional() });
const prNewsReply = z.object({
  items: z.array(z.object({ askReady: z.literal(true).optional(), decisionOnly: z.literal(true).optional(), seq: z.number(), watcher: z.string(), thread: z.string(), key: z.string(), event: z.enum(PR_EVENTS), line: z.string() })),
  active: z.array(uuid).optional(), error: z.string().optional(), verbosePr: z.string().optional(), applied: z.number().optional(), tookOver: z.boolean().optional(),
});
/** PR news this Mac found for a watch on another Mac, kept until that Mac acknowledges it. */
type PrNewsItem = { replaced?: true; reminder?: string; decisionOnly?: true; seq: number; watcher: string; thread: string; key: string; event: PrEvent; news: Extract<WatchNews, { ref: string }> };
/** A waitingFor item from the owning Mac: its own reasons, or an older Mac's verdict. */
type PairedWaiting = ReturnType<Backend["answerReasons"]> & { form?: unknown };
export type PairedTarget = { p: Peer; thread: Thread; device: string };
/** The ids of a thread's pending approvals, questions and Codex MCP forms on a paired desktop. */
function pendingInput(directory: DesktopDirectory, threadId: string) {
  return requestIds(directory.approvals, directory.forms, threadId);
}
/** What a watcher hears about a paired thread, from its directory row: finished or failed news. Needs-input news is for each request (see pendingInput). */
function pairedNews(t: Thread, tasks?: TaskCounts) {
  if (t.status === "awaiting-approval" || isBusy(t.status) || t.status === "creating" || t.status === "setting-up") return undefined;
  // As locally, a turn's end is news once its background work is done too.
  if (t.status === "idle" && tasks && tasks.subagents + tasks.otherTasks > 0) return undefined;
  const event = t.status === "error" ? "failed" : "finished";
  return { event, stamp: event + "/" + (t.activityAt ?? t.updatedAt) };
}
type Journal = {
  pairedWatches?: PairedWatch[];
  /** As the owning Mac, by the watcher's Mac: its watches of threads here for PR news, the latest restatement applied, and the news waiting. */
  prWatches?: Record<string, RegisteredWatch[]>;
  prApplied?: Record<string, number>;
  prNews?: Record<string, PrNewsItem[]>;
  prSeq?: number;
  /** As the watcher's Mac, by the owning Mac: the latest restatement sent, whether the owner may keep watches, and the news to acknowledge. */
  prSent?: Record<string, { gen: number; registered: boolean }>;
  prAcks?: Record<string, number[]>;
  readyAcks?: Record<string, number[]>;
  /** Only local item IDs and revisions shadowed by a preferred worker on this peer. */
  superseded?: Record<string, [string, number][]>;
  /** Only local link IDs. Disconnects must not wake a duplicate implementer. */
  decidedLinks?: Record<string, string[]>;
  /** Last known dependencies by destination, retained while offline and across restart. */
  schedules?: Record<string, { active: string[]; needed: string[] }>;
  keys?: Keys;
  group?: Group;
  migration?: Pair;
  migrated?: boolean;
  checkRemovals?: string[];
  enrollment?: { invite: Invitation; me: Member };
  contacts?: Record<string, { route?: number; manual?: string; projects: DesktopState["projects"] }>;
  /** Each paired Mac's ordinary threads by title, from its last directory, for chips while it is offline. */
  knownThreads?: Record<string, DesktopState["known"]>;
  dismissed?: Record<string, string>;
  wakes?: Record<string, string>;
  announced?: Record<string, Record<string, string>>;
  pendingDismissals?: Record<string, Record<string, string>>;
  upgradeProfile?: Member;
  lastUsed?: Record<string, string>;
  rolling?: DesktopState["rolling"];
  launchId?: string;
  launchedFrom?: string;
  inherited?: string[];
  lan?: boolean;
  discovery?: boolean;
  manual?: string;
  id: string;
  pair?: Pair;
  requests?: Record<string, { digest: string; id: string }>;
  jobs: Job[];
  receipts: Record<string, Receipt>;
  projects: DesktopState["projects"];
  previous?: string;
  expected?: string;
  failed?: string;
};
const key = "pairedDesktops.v1";
const alertStamp = (base: string, wake?: string) => wake ? wake + "/" + base : base;
/** A sealed request is base64url, a third larger, within the 512 KiB a desktop reads. */
const MAX_REQUEST_BYTES = 360_000;

// Compress only the already filtered conversation page, before sealing the reply.
// Older hosts ignore the opt-in and older clients keep receiving plain events.
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
export function packHistory(page: DesktopResponse) {
  if (!page.events?.length) return page;
  const json = JSON.stringify(page.events);
  if (json.length < 4096 || Buffer.byteLength(json) > MAX_PAGE_BYTES) return page;
  const deflatedEvents = deflateRawSync(json, { level: 1 }).toString("base64");
  return deflatedEvents.length < json.length ? { ...page, events: undefined, deflatedEvents } : page;
}

export function unpackHistory(page: DesktopResponse & { deflatedEvents?: string }): DesktopResponse {
  const { deflatedEvents, ...rest } = page;
  if (deflatedEvents === undefined) return page;
  const json = inflateRawSync(Buffer.from(deflatedEvents, "base64"), { maxOutputLength: MAX_PAGE_BYTES });
  return { ...rest, events: JSON.parse(json.toString()) };
}

/**
 * An older Nimis can't show a provider switch, a rollback or an imported session, and its window fails on an
 * event it doesn't know. A new session is the closest it has to each, and imported messages show as plain ones.
 */
function forOlder(response: DesktopResponse, features: string[]): DesktopResponse {
  const switches = features.includes(PROVIDER_FEATURE);
  const rollbacks = features.includes(ROLLBACK_FEATURE);
  const imports = features.includes(IMPORT_FEATURE);
  if (!response.events || (switches && rollbacks && imports)) return response;
  return { ...response, events: response.events.map((e) => {
    const { event } = e;
    if (event.kind === "imported" && !imports) return { ...e, event: event.message };
    if (event.kind === "import-end" && !imports) return { ...e, event: { kind: "new-session", provider: event.provider, model: null } };
    return (event.kind === "provider-switched" && !switches) || (event.kind === "rolled-back" && !rollbacks)
      ? { ...e, event: { kind: "new-session", provider: event.provider ?? response.conversation?.thread.provider ?? "claude", model: event.model ?? null } } : e;
  }) };
}

const capabilities = ["work/1", "decisions/1", "management/1", "threads/1", PAIRED_CALLS_FEATURE, AGENT_FEATURE, TURN_ONLY_FEATURE, STEER_ASSISTANT_FEATURE, WATCH_PATHS_FEATURE, ANSWER_FEATURE, INSPECT_FEATURE, ORGANIZE_FEATURE, QUEUE_FEATURE, PR_FEATURE, CREATE_FEATURE, SCHEDULE_FEATURE, LEAD_FEATURE, WORKER_MODEL_FEATURE, PROVIDER_FEATURE, PROJECT_FEATURE, ROLLBACK_FEATURE, IMPORT_FEATURE];
const token = (secret: string, channel: string, to: string) =>
  createHmac("sha256", secret)
    .update(channel + "/" + to)
    .digest("hex");
function match(a: string, b: string) {
  return /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function requireThat(ok: unknown, message = "Desktop unavailable. Refresh and try again."): asserts ok {
  if (!ok) throw new Error(message);
}
const message = (e: unknown) => (e instanceof Error ? e.message : "Desktop unavailable");
/** As another computer is told it, which isn't to know this one's accounts. */
const peerMessage = (e: unknown) => withoutAccountNames(message(e));
/** The other desktop's own answer, as opposed to a failure that may have followed delivery. */
class PeerRefusal extends Error {}
class UnknownOutcome extends Error {}
function beforeDelivery(error: unknown) {
  if (!(error instanceof Error)) return false;
  // LAN marks failures before the TLS connection. Fetch wraps connection errors in cause.
  const cause = (error.cause ?? error) as NodeJS.ErrnoException;
  // An ordinary reset may follow delivery. Node distinguishes a reset during the handshake.
  if (cause.code === "ECONNRESET" && cause.message === "Client network socket disconnected before secure TLS connection was established") return true;
  return error.name === "BeforeDelivery" || cause.syscall === "connect" || [
    "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT",
    "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  ].includes(cause.code ?? "");
}
type Transport = (url: string, channel: string, bearer: string, body: unknown) => Promise<any>;
async function post(url: string, channel: string, bearer: string, body: unknown) {
  if (isolatedTest()) throw new Error("Tailscale connections are disabled in tests.");
  const response = await fetch(address.parse(url) + "/peer/v1/" + channel, {
    method: "POST",
    redirect: "error",
    headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401) throw new PeerRefusal("Trust was revoked or pairing is incomplete.");
  if (!response.ok) throw new Error("Desktop unavailable or incompatible.");
  const result = (await response.json()) as { error?: string; value: unknown };
  if (result.error) throw new PeerRefusal(result.error);
  return result.value;
}

// Pairing errors can travel back to the accepting Mac. Never include addresses or raw exceptions.
function pairingFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ECONNREFUSED") return "Connection refused. Check that Nimis is listening on port 4781.";
  if (code === "EACCES" || code === "EPERM") return "Permission denied. Check Local Network access for Nimis.";
  if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") return "Check the certificate dates and both computers’ clocks.";
  if (code?.includes("CERT") || code?.includes("ISSUER") || message(error) === "Wrong desktop certificate")
    return "Could not verify the certificate. Check the selected LAN addresses and use a fresh invitation.";
  if (error instanceof SyntaxError) return "Invalid reply from the LAN address. Check that both computers are running compatible versions.";
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || (error.cause instanceof Error && error.cause.name === "TimeoutError") ||
      code === "ETIMEDOUT" || error.message === "LAN unavailable")
  )
    return "Last attempt timed out.";
  return "No valid response. Check the LAN address selected on each computer.";
}

// A remote host can still enforce an earlier policy. Keep that distinction visible
// while representing its modes consistently in local views and tool responses.
function upgradeRemoteThread(thread: Pick<Thread, "permissionMode" | "activeSettings" | "permissionChange">): boolean {
  let legacy = false;
  const mode = (value: PermissionMode) => {
    if (upgradePermissionMode(value) === value) return value;
    legacy = true;
    return "auto";
  };
  thread.permissionMode = mode(thread.permissionMode);
  if (thread.activeSettings) thread.activeSettings.permissionMode = mode(thread.activeSettings.permissionMode);
  if (thread.permissionChange) {
    thread.permissionChange.from = mode(thread.permissionChange.from);
    thread.permissionChange.to = mode(thread.permissionChange.to);
  }
  return legacy;
}

function upgradeRemoteView(view: Pick<DesktopDirectory, "projects" | "threads">) {
  for (const thread of view.threads) upgradeRemoteThread(thread);
  for (const { defaults } of view.projects) {
    if (defaults && upgradePermissionMode(defaults.permissionMode) !== defaults.permissionMode) defaults.permissionMode = "auto";
  }
}

export class Desktops {
  private data: Journal;
  private peers = new Map<string, Peer>();
  private invite?: Invitation;
  private pending?: Member;
  private connecting?: Invitation;
  private joining?: Member;
  private stopped = false;
  private boot = randomUUID();
  /**
   * An in-memory order of directory requests and answers: `answered` holds, by watcher and thread,
   * when an answer set a watch's `asked`, which a directory requested before then mustn't undo.
   * A restart starts both afresh, and any directory after it is newer. Entries go once a newer
   * directory is used; one left by a removed watch is harmless.
   */
  private ticks = 0;
  private answered = new Map<string, number>();
  /**
   * Each paired desktop's current boot as it stated it, the boots it stated before, and the threads
   * there that sent agent requests during the current one. In memory only, like the control it ends.
   */
  private callers = new Map<string, { boot?: string; ended: Set<string>; senders: Set<string> }>();
  readonly lan: Lan;
  private path?: string;
  private active = new Set<string>();
  transport: Transport = post;
  constructor(
    private backend: Backend,
    private store: Store,
    private launcher?: Pick<Relauncher, "info" | "build" | "relaunch">,
    loopback = false,
    private emit?: (event: BackendEvent) => void,
  ) {
    this.data = store.getValue<Journal>(key) ?? { id: randomUUID(), jobs: [], projects: [], receipts: {} };
    this.lan = new Lan(store, this.data.id, (...args) => this.receive(...args), loopback);
    if (this.data.enrollment) {
      this.connecting = this.data.enrollment.invite;
      this.joining = this.data.enrollment.me;
      this.expire();
    }
    if (this.data.lan) void this.lan.start(!!this.data.discovery);
    if (this.data.group) this.install(this.data.group);
    else if (this.data.pair) this.attach(this.data.pair, this.data.manual, this.data.projects);
  }
  private attach(pair: Pair & { name?: string }, manual?: string, projects: DesktopState["projects"] = []) {
    const p: Peer = { ...pair, manual, projects, online: false, alerts: new Map(), features: [], attempted: new Set() };
    if (pair.sharing === "control" || pair.sharing === "view")
      p.host = new PairedThreads(this.backend, this.store, pair.sharing === "control");
    this.peers.set(pair.device, p);
    this.schedule(p);
    return p;
  }
  private save() {
    this.store.setSetting(key, this.data);
  }
  private tail() {
    return this.store.getValue<{ enabled: boolean }>("remoteAccess")?.enabled;
  }
  private enabled() {
    return !this.stopped && (this.data.lan || this.tail());
  }
  private check(p?: Peer): Peer {
    requireThat(this.enabled() && p && this.peers.get(p.device) === p, "Access changed. Enable Remote access and pair the desktops first.");
    return p;
  }
  shutdown() {
    this.lan.stop();
    this.stopped = true;
    for (const p of this.peers.values()) clearTimeout(p.timer);
  }
  private schedule(p: Peer, delay = 0) {
    clearTimeout(p.timer);
    if (!isolatedTest() && !this.stopped && this.peers.get(p.device) === p)
      p.timer = setTimeout(() => void this.pollPeer(p), delay).unref();
  }
  private browsed = 0;
  private refreshBrowse() {
    if (Date.now() - this.browsed < 30000) return;
    this.browsed = Date.now();
    this.lan.refreshDiscovery();
  }
  private keys() {
    if (!this.data.keys) {
      this.data.keys = newKeys();
      this.save();
    }
    return this.data.keys;
  }
  private async profile(url: string, manual?: string): Promise<Member> {
    const { cert } = await this.lan.credentials();
    const { signing, exchange } = this.keys();
    return member.parse({ id: this.data.id, name: hostname().replace(/\.local$/, "").slice(0, 128),
      signing: signing.public, exchange: exchange.public, cert, url, address: manual });
  }
  private contact(p: Peer) {
    return (this.data.contacts ??= {})[p.device] ??= { manual: p.manual, projects: p.projects };
  }
  private detach(p: Peer) {
    clearTimeout(p.timer);
    if (this.data.announced) delete this.data.announced[this.trustId(p)];
    this.peers.delete(p.device);
    this.endAgentControl(p.device);
    this.backend.revokePairedPauses();
    this.callers.delete(p.device);
    delete this.data.schedules?.[p.device];
    this.setDirectory(p, undefined);
    if (this.data.contacts) delete this.data.contacts[p.device];
    for (const [repo, device] of Object.entries(this.data.lastUsed ?? {}))
      if (device === p.device) delete this.data.lastUsed![repo];
    if (this.data.pendingDismissals) delete this.data.pendingDismissals[p.device];
    // @prompt Paired watch unlinked
    const why = "is no longer linked.";
    // @endprompt
    this.endPairedWatches(p, why);
    this.backend.reconcileFollows(p.device, new Set());
    this.retireOffers(this.data.prNews?.[p.device]);
    for (const pr of [this.data.prWatches, this.data.prApplied, this.data.prNews, this.data.prSent, this.data.prAcks, this.data.readyAcks, this.data.superseded, this.data.decidedLinks]) if (pr) delete pr[p.device];
    if (this.data.migration?.device === p.device) delete this.data.migration;
    for (const j of this.data.jobs)
      if (j.device === p.device && !j.closed) {
        j.closed = true;
        j.closedAt = Date.now();
        j.status = "revoked";
        j.queue = [];
        j.error = "Trust revoked. Check running work on its desktop.";
      }
    if (this.data.rolling?.device === p.device) delete this.data.rolling;
  }
  private install(log: Group) {
    const { live, known, routes } = members(log);
    const me = live.get(this.data.id);
    if (me) {
      requireThat(me.signing === this.keys().signing.public && me.exchange === this.keys().exchange.public);
      // Compute every secret before committing a new graph.
      const links = [...live.values()].filter(m => m !== me && (!this.peers.has(m.id) || this.data.pair?.device === m.id)).map(m =>
        ({ ...m, device: m.id, secret: sharedSecret(this.keys(), log.id, me.id, m), sharing: "control" as const }));
      delete this.data.enrollment;
      delete this.data.checkRemovals;
      this.data.group = log;
      for (const p of this.peers.values()) if (!live.has(p.device)) this.detach(p);
      for (const link of links) {
        const legacy = this.peers.get(link.device);
        if (legacy) {
          for (const j of this.data.jobs)
            if (!j.closed && j.device === link.device) j.repo ??= legacy.projects.find(t => t.id === j.project)?.githubRepo?.toLowerCase();
          this.setDirectory(legacy, undefined);
          clearTimeout(legacy.timer);
          this.data.migrated = true;
          this.data.migration = this.data.pair;
          delete this.data.pair;
          this.data.projects = [];
          delete this.data.manual;
        }
        const saved = this.data.contacts?.[link.device];
        const p = this.attach(link, saved ? saved.manual : legacy?.manual ?? link.address, saved?.projects ?? legacy?.projects);
        this.contact(p);
      }
      for (const p of this.peers.values()) {
        const route = routes.get(p.device) ?? 0;
        const contact = this.contact(p);
        if (route > (contact.route ?? 0)) {
          const profile = live.get(p.device)!;
          contact.route = route;
          p.url = profile.url;
          contact.manual = p.manual = profile.address;
        }
      }
    } else {
      // Once removed, this Mac cannot prove when it made a disconnected
      // decision. Keep a local reminder across identity rotation and restart.
      this.data.checkRemovals = log.changes.flatMap(({ author, action }) => {
        if (author !== this.data.id || !("remove" in action)) return [];
        return [desktopName({ name: known.get(action.remove)?.name, device: action.remove })];
      });
      for (const p of this.peers.values()) this.detach(p);
      this.freshIdentity(true);
      this.invite = this.pending = undefined;
    }
    this.save();
  }
  private trustId(p: Peer) {
    return token(p.secret, "trust-state", this.data.id);
  }
  private byTrust(id?: string) {
    return [...this.peers.values()].find(p => this.trustId(p) === id);
  }
  questionTrust(device: string) {
    const peer = this.peers.get(device);
    return peer && this.trustId(peer);
  }

  supportsQuestions(trust: string) {
    const peer = this.byTrust(trust);
    return !!(peer?.host?.control && peer.acceptsQuestions);
  }

  private freshIdentity(resetListener = false) {
    requireThat(!this.peers.size);
    delete this.data.group;
    delete this.data.keys;
    delete this.data.upgradeProfile;
    delete this.data.migrated;
    delete this.data.migration;
    delete this.data.enrollment;
    this.data.id = randomUUID();
    if (resetListener) this.lan.resetIdentity(this.data.id);
    else this.lan.rename(this.data.id);
    this.joining = this.connecting = undefined;
    this.save();
  }
  private expire() {
    if (this.invite && this.invite.expires <= Date.now()) this.invite = this.pending = undefined;
    if (this.connecting && this.connecting.expires <= Date.now()) this.freshIdentity();
  }
  private invitationId() {
    const i = this.invite ?? this.connecting;
    return i && token(i.secret, "invitation", this.data.id);
  }
  private directory(host: PairedThreads): DesktopDirectory {
    const directory = host.directory();
    const settings = this.backend.getSettings();
    const dismissed: Record<string, string> = {};
    const wakes: Record<string, string> = {};
    for (const t of directory.threads) {
      const wake = this.data.wakes?.[t.id];
      if (wake) wakes[t.id] = wake;
      const previous = this.data.dismissed?.[t.id];
      if (previous) dismissed[t.id] = previous;
      if (!needsAttention(t)) continue;
      const base = attentionStamp(t, directory.approvals);
      if (!this.backend.attention.paired(t, base, settings)) dismissed[t.id] = alertStamp(base, wake);
    }
    return { ...directory, dismissed, wakes, hidePreviews: !settings.alertPreview };
  }

  // A lead must not re-arm paid work after newer instructions arrived on the
  // worker's desktop. Keep the directory observation from the start of its turn.
  private inputChanges = new Map<string, string>();

  workerInput(id: string) {
    this.inputChanges.set(id, randomUUID());
  }

  followInputs() {
    return new Map([...this.peers.values()].flatMap(p => p.inputs ? [[p.device, p.inputs] as const] : []));
  }

  // A reconnect marks the peer online before sync and the first fresh directory.
  // Keep known thread titles, but never revive stale questions or PRs during that gap.
  private disconnect(p: Peer) {
    p.online = false;
    this.clearDashboard(p);
  }

  private ownerBoot(p: Peer, stated: unknown) {
    const boot = uuid.parse(stated);
    if (p.boot && p.boot !== boot) this.clearDashboard(p);
    p.boot = boot;
  }

  private clearDashboard(p: Peer) {
    this.clearReady(p);
    // A post-answer read may still be in flight when a poll fails or the owner restarts.
    delete p.refreshing;
    if (!p.directory?.questions && !p.directory?.dashboard) return;
    if (p.directory.dashboard) {
      p.missingStackBases = [...openReviews(p.directory.threads)].flatMap(([key, links]) => {
        const below = latestLink(links).pr?.below;
        return below ? [key.replace(/\d+$/, String(below))] : [];
      });
    }
    p.directory = { ...p.directory, questions: undefined, dashboard: undefined };
    p.directoryKey = randomUUID();
  }

  // Starting a thread there and the ordinary pairing poll can overlap. Share their
  // directory request so an older response cannot overwrite a newer one.
  private refreshDirectory(p: Peer): Promise<void> {
    if (!p.online) return Promise.resolve();
    if (p.refreshing) return p.refreshing;
    const requested = ++this.ticks;
    const current = p.directory;
    const have = current && p.directoryStamp;
    const refresh: Promise<void> = this.send(p, "human", { op: "directory", device: p.device, have, ready: true }).then(({ directory, readyPrs, owners, confirmed, prompted, unchanged, stamp, inputs, schedules, checkedAt }) => {
      if (p.refreshing !== refresh) return;
      this.check(p);
      this.rememberSchedules(p, schedules);
      p.inputs = inputs;
      if (p.online && (p.peerSharing === "view" || p.peerSharing === "control")) {
        p.directoryAt = requested;
        p.directoryCheckedAt = checkedAt;
        // Set only once it's all gone through. If saving fails halfway, the next request gets the whole list.
        p.directoryStamp = undefined;
        // Even an unchanged one is gone through again: what to alert about also depends on this Mac.
        this.setDirectory(p, unchanged ? current : directory);
        if (!unchanged) { p.readyPrs = readyPrs; p.readyOwners = owners; p.confirmed = confirmed; p.prompted = prompted; }
        p.directoryStamp = stamp;
        if (!unchanged && p.readyOwners) {
          this.readyState(p, this.readyHomes([...this.peers.values()].filter(peer => peer.online)), true);
        }
      }
    }).catch(error => {
      if (p.refreshing === refresh) throw error;
    }).finally(() => {
      if (p.refreshing === refresh) delete p.refreshing;
    });
    p.refreshing = refresh;
    return refresh;
  }

  /**
   * Keep the titles of a Mac's ordinary threads from its last directory, across going offline and
   * restarts, so chips can still name them. Gone with the directory once access ends or it's unlinked.
   */
  private rememberTitles(device: string, directory: DesktopDirectory | undefined) {
    const known = directory?.threads.filter(isOrdinary).map(({ id, title }) => ({ id, title }));
    const saved = this.data.knownThreads?.[device];
    if (JSON.stringify(known) === JSON.stringify(saved)) return;
    if (known) (this.data.knownThreads ??= {})[device] = known;
    else delete this.data.knownThreads?.[device];
    this.save();
  }
  // A local prerequisite may have changed since the owner last polled.
  private checkReadyRow(p: Peer, mark: string, worker?: string) {
    const rows = this.state().peers?.find(v => v.device === p.device)?.readyPrs;
    const row = rows?.find(r => r.dismiss === mark && (worker === undefined || r.threadId === worker));
    // The displayed token includes any local withdrawal. Forward only the
    // owner's original token, never a local message ID.
    const original = row && p.readyPrs?.find(r => r.ref === row.ref && r.threadId === row.threadId)?.dismiss;
    requireThat(mark && original, "This list changed. Check the owning computer.");
    return original;
  }

  private clearReady(p: Peer) {
    p.readyPrs = undefined;
    p.readyOwners = undefined;
    p.confirmed = undefined;
    p.prompted = undefined;
    p.directoryStamp = undefined;
  }
  private setDirectory(p: Peer, next: DesktopDirectory | undefined) {
    if (next) {
      for (const defaults of [next.defaults, ...Object.values(next.defaults.projects ?? {})]) {
        if (upgradePermissionMode(defaults.mode) !== defaults.mode) {
          defaults.mode = "auto";
          defaults.legacyPermissions = true;
        }
      }
      upgradeRemoteView(next);
    }
    if (!next) delete p.refreshing;
    const hide = next?.hidePreviews && !p.directory?.hidePreviews;
    if (next !== p.directory) p.directoryKey = next && randomUUID();
    p.directory = next;
    delete p.missingStackBases;
    if (!next) this.clearReady(p);
    this.rememberTitles(p.device, next);
    const alerts = new Map<string, string>();
    // Only release on a fresh authorized snapshot. Remember announced stamps
    // through transient disconnects and restarts, scoped to this trust.
    const trust = this.trustId(p);
    const previous = this.data.announced?.[trust] ?? {};
    const announced: Record<string, string> = {};
    const events: BackendEvent[] = [];
    for (const t of next?.threads ?? []) {
      if (!isOrdinary(t)) continue;
      const id = "paired/" + trust + "/" + t.id;
      const stamp = alertStamp(attentionStamp(t, next!.approvals), next!.wakes?.[t.id]);
      // Policy can temporarily suppress an already announced result. Keep the
      // receipt until the underlying stamp changes, even if the banner closes.
      if (previous[t.id] === stamp) announced[t.id] = stamp;
      if (!needsAttention(t) || t.assistantDisabled || next!.dismissed?.[t.id] === stamp || this.data.pendingDismissals?.[p.device]?.[t.id] === stamp) continue;
      if (previous[t.id] === stamp) {
        if (hide && p.alerts.has(id)) this.emit?.({ type: "paired-clear", threadId: id });
        alerts.set(id, stamp);
        continue;
      }
      announced[t.id] = stamp;
      alerts.set(id, stamp);
      events.push({
        type: "paired-attention", threadId: id, machine: desktopName(p), status: t.status,
        ...(next!.hidePreviews && { hidden: true }),
      });
    }
    if (next && JSON.stringify(previous) !== JSON.stringify(announced)) {
      (this.data.announced ??= {})[trust] = announced;
      this.save();
    }
    // A new result can replace a reminder between polls without a seen snapshot.
    for (const [threadId, stamp] of p.alerts)
      if (alerts.get(threadId) !== stamp) this.emit?.({ type: "paired-clear", threadId });
    for (const event of events) this.emit?.(event);
    p.alerts = alerts;
  }
  // Waking a snoozed thread can repeat the exact same pending approval.
  // A dismissal queued before the wake must not silence the new reminder.
  renewAlert(id: string) {
    // Phone and foreground dismissals can also arrive after a wake.
    (this.data.wakes ??= {})[id] = randomUUID();
    if (this.data.dismissed) delete this.data.dismissed[id];
    this.save();
  }
  alertWake(id: string) {
    return this.data.wakes?.[id];
  }
  alertStamp(id: string, value: string) {
    return alertStamp(value, this.alertWake(id));
  }
  dismissed(id: string, value: string) {
    return this.data.dismissed?.[id] === this.alertStamp(id, value);
  }
  dismiss(id: string, value: string, exact = false) {
    const t = this.backend.getThread(id);
    if (!t || !needsAttention(t)) return;
    const current = attentionStamp(t, this.backend.pendingApprovals());
    const stamp = this.alertStamp(id, current);
    if (value !== (exact ? stamp : current) || this.data.dismissed?.[id] === stamp) return;
    (this.data.dismissed ??= {})[id] = stamp;
    this.save();
    this.emit?.({ type: "paired-clear", threadId: id });
  }
  dismissRemote(id: string) {
    const [, trust, thread] = id.split("/");
    const p = this.byTrust(trust);
    const stamp = p?.alerts.get(id);
    if (p && stamp && this.data.group) {
      const pending = (this.data.pendingDismissals ??= {})[p.device] ??= {};
      pending[thread] = stamp;
      this.save();
      this.schedule(p);
    }
  }
  /** `have`: the directories the asker already holds, by key, which are left out (see DesktopAction). */
  state(owner?: string, have?: string[], checkingReceipts = false): DesktopState {
    this.expire();
    const lan = { enabled: !!this.data.lan, discovery: !!this.data.discovery, ...this.lan.state() };
    const jobs = this.data.jobs
      .filter(j => !owner || j.owner === owner)
      .map(({ id, owner, project, reason, status, thread, result, error, queue, device, title, closed, activity }) => ({
        device, title, closed, id, owner, project, reason, status, thread, result, error, pending: queue[0]?.action, activity,
      }));
    const hosts = !owner && this.peers.size > 0 && this.readyHomes([...this.peers.values()].filter(p => this.enabled() && p.online));
    const peers = [...this.peers.values()].map((p): DesktopState => {
      if (!this.enabled() && p.online) this.disconnect(p);
      const online = p.online;
      const directory = online && !have?.includes(p.directoryKey!) ? p.directory : undefined;
      return {
        ...(!owner && directory?.control && { questions: directory.questions }),
        ...(hosts && this.readyState(p, hosts, online)),
        ...(!owner && checkingReceipts && online && p.directory?.dashboard && { dashboardRead: p.directoryAt }),
        ...(!owner && p.missingStackBases?.length && { missingStackBases: p.missingStackBases }),
        ...(!owner && { sharing: p.sharing ?? "legacy", peerSharing: p.peerSharing,
          directory, directoryKey: online ? p.directoryKey : undefined, path: p.path, trustId: this.trustId(p),
          ...(!online && this.data.knownThreads?.[p.device] && { known: this.data.knownThreads[p.device] }) }),
        id: this.data.id, device: p.device, name: p.name, url: p.url || p.device, online, features: p.features,
        projects: p.projects, error: p.error, jobs: jobs.filter(j => j.device === p.device),
        rolling: this.data.rolling, group: !!this.data.group, lan: { ...lan, manual: p.manual },
      };
    });
    return {
      ...(peers[0] ?? { id: this.data.id, lan, online: false, projects: [], features: [] }), jobs, peers,
      group: !!this.data.group, rolling: this.data.rolling, lastUsed: this.data.lastUsed,
      ...(!owner && {
        localName: hostname(), migrated: this.data.migrated, checkRemovals: this.data.checkRemovals,
        inviteExpires: (this.invite ?? this.connecting)?.expires, inviteId: this.invitationId(),
        trustId: peers[0]?.trustId ?? this.invitationId(), joining: this.joining && digest([this.connecting!.secret, this.joining]),
        pending: this.pending && { name: this.pending.name, fingerprint: digest([this.invite!.secret, this.pending]) },
      }),
    };
  }
  private async route(
    url: string,
    id: string,
    cert: string,
    manual: string | undefined,
    channel: string,
    bearer: string,
    body: unknown,
    validate = () => {},
    target?: { path?: string },
    retryable = true,
  ) {
    const lanPairing = !url && (channel === "pair" || channel === "verify");
    let lastFailure: string | undefined;
    if (this.data.lan)
      for (const host of this.lan.candidates(id, manual)) {
        validate();
        if (!this.data.lan) break;
        let response;
        try {
          response = await lanPost(host, cert, channel, bearer, body);
        } catch (e) {
          if (lanPairing) lastFailure = pairingFailure(e);
          // Never replay a decision or launch with an uncertain outcome.
          if (!retryable && !(e instanceof Error && e.name === "BeforeDelivery")) throw e;
          continue;
        }
        if (target) target.path = "LAN · " + host;
        else this.path = "LAN · " + host;
        if (response.error) throw new PeerRefusal(response.error);
        return response.value;
      }
    validate();
    if (lanPairing) {
      requireThat(this.data.lan, channel === "pair" ? "LAN is disabled on this computer." : "LAN is disabled on the inviting computer.");
      this.lan.refreshDiscovery();
      const direction = channel === "pair" ? "to the inviting computer" : "back to this computer";
      const reason = lastFailure ?? "No LAN address available. Check the selection on both computers.";
      throw new Error(`LAN pairing failed ${direction}. ${reason}`);
    }
    if (!url || !this.tail()) throw Object.assign(new Error("Offline. Check LAN addresses or Tailscale Serve."), { name: "BeforeDelivery" });
    const result = await this.transport(url, channel, bearer, body);
    if (target) target.path = "Tailscale";
    else this.path = "Tailscale";
    return result;
  }
  private async send(p: Peer, channel: string, body: unknown, removal = false) {
    const group = this.data.group;
    const nonce = randomUUID();
    const context = channel + "/" + p.device;
    const request = body as { op?: string; action?: string; request?: { kind?: string } };
    const retryable = channel === "hello" || channel === "sync" ||
      (channel === "management" && request.action === "health") ||
      (channel === "human" && (request.op === "view" || request.op === "directory" || request.op === "prNews" ||
        (request.op === "thread" && ["read", "changes", "diff", "fetch", "outcome"].includes(request.request?.kind ?? "")) ||
        (request.op === "agent" && READ_KINDS.includes(request.request?.kind ?? ""))));
    const forReceipt = (c: Command) => {
      const original = this.data.jobs.find(j => j.id === c.id)?.receiptOwner;
      return wireCommand(original ? { ...c, owner: original } : c);
    };
    const humanStop = channel === "human" && request.op === "stopAssignment";
    const payload = channel === "human" && request.op === "thread" && request.request?.kind === "read"
      ? { ...request, acceptDeflatedEvents: true }
      : channel === "work" ? forReceipt(body as Command)
      : humanStop ? { op: "stopAssignment", command: forReceipt((body as { command: Command }).command) } : body;
    const wire = group ? {
      from: this.data.id, exchange: this.keys().exchange.public,
      box: seal(p.secret, context, { nonce, boot: p.boot, body: payload }),
    } : payload;
    const result = await this.route(p.url, p.device, p.cert, p.manual, channel, token(p.secret, channel, p.device), wire, () => {
      if (channel !== "revoke" && !removal) {
        try { this.check(p); }
        catch (error) { throw Object.assign(new Error(message(error)), { name: "BeforeDelivery" }); }
      }
      if (channel === "work" || humanStop) {
        const c = humanStop ? (body as { command: Command }).command : (body as Command);
        const job = this.data.jobs.find((j) => j.id === c.id);
        try {
          requireThat(job && job.queue[0] === c, "Assignment changed.");
          if (c.action !== "stop" || !job.humanStop) {
            const lead = this.backend.desktopCaller(c.owner, true);
            requireThat(
              c.instruction === this.store.desktopInstruction(c.owner) && permissionWithin(c.ceiling, lead.permissionMode),
              "Lead changed.",
            );
          }
        } catch (error) {
          throw Object.assign(new Error(message(error)), { name: "BeforeDelivery" });
        }
      }
    }, p, retryable).catch((error) => {
      // A revoke can be lost while offline. A definitive rejection retires
      // cached previews as well as the full view, even between polls.
      if (this.peers.get(p.device) === p && /revoked|Unauthorized|sharing is disabled/.test(message(error))) {
        p.peerSharing = "off";
        this.setDirectory(p, undefined);
      }
      throw error;
    });
    this.check(p);
    if (!group) return result;
    const response = open(p.secret, context + "/" + nonce, result);
    if (response.error) throw new PeerRefusal(response.error);
    if (channel === "management" && (body as { action: string }).action === "health")
      this.ownerBoot(p, response.value.update.boot);
    return response.value;
  }
  /** How long to keep asking how a call went once contact is lost (tests shorten it), and how often. */
  callPatienceMs = 20_000;
  callRetryMs = 1000;
  /**
   * Sends a call from a linked thread's page, and follows it until it's known how it went. An answer can be
   * lost after the call arrived, and a long one (a push, say) outlasts a request, so both ask again how it
   * stands. Throws why it failed or wasn't carried out. `unconfirmed` is when that can't be known.
   */
  private async pairedCall(p: Peer, a: Extract<DesktopAction, { op: "thread" }> & { request: { kind: "call" } }): Promise<DesktopResponse> {
    const { id, operation, args } = a.request;
    requireThat(Buffer.byteLength(JSON.stringify(args)) <= MAX_REQUEST_BYTES, "That's too long to send to a linked computer.");
    let outcome: CallOutcome | undefined;
    try {
      outcome = (await this.send(p, "human", a)).outcome;
    } catch (error) {
      if (error instanceof PeerRefusal || beforeDelivery(error)) throw error;
    }
    let heard = Date.now();
    while (!outcome || outcome.state === "running") {
      try {
        if (!outcome) await new Promise((resolve) => setTimeout(resolve, this.callRetryMs));
        const answer: DesktopResponse = await this.send(p, "human", { ...a, request: { kind: "outcome", id, operation } });
        outcome = answer.outcome;
        heard = Date.now();
      } catch (error) {
        // It restarted, or stopped sharing: it can't say any more.
        if (error instanceof PeerRefusal || Date.now() - heard > this.callPatienceMs) return { unconfirmed: true };
        outcome = undefined;
      }
    }
    if (outcome.state === "failed") throw new Error(outcome.error);
    if (outcome.state === "unknown") throw new Error("The other computer didn't get this. Try again.");
    return { outcome };
  }
  /** The phone's directory can lag behind this host, especially across a reconnect. */
  dashboardReply(id: string, input: ReplyInput) {
    if (!input.written && dashboardAction(id, input).ship && [...this.peers.values()].some(p => p.online && p.directory?.control && p.directory.dashboard))
      return this.review(id, input).then(result => {
        if (!result.sent) throw Error("Check the receiving thread before trying again.");
        return result.sent;
      });
    return this.backend.dashboardReply(id, input);
  }

  private async review(id: string, input: ReplyInput): Promise<DesktopResponse> {
    const { target } = input;
    const prs = "stack" in target ? target.stack : "ref" in target ? [target] : [];
    const changed = "Review unavailable. Check the owning computers and refresh the dashboard.";
    requireThat(prs.length && prs[0].threadId === id && prs.length <= 50, changed);
    const connected = [...this.peers.values()].filter((p) => p.online && p.directory?.control && p.directory.dashboard);
    const owners = prs.map((pr) => {
      if (!pr.threadId.startsWith("paired/")) {
        requireThat(pr.threadId !== "external" && !this.store.isLocalOnly(pr.threadId), changed);
        return undefined;
      }
      const p = connected.find((p) => pr.threadId.startsWith("paired/" + this.trustId(p) + "/"));
      requireThat(p && pr.threadId.split("/").length === 3, changed);
      return p;
    });
    const received = Date.now();
    const ship = !input.written && dashboardAction(id, input).ship;
    // A reply or stop does not depend on unrelated computers being reachable.
    const peers = ship ? connected : connected.filter(p => owners.includes(p));
    const preflight = peers.map(p => p.directory!.grant);
    await Promise.all(
      peers.map(async (p) => {
        if (p.refreshing) await p.refreshing;
        await this.refreshDirectory(p);
      }),
    );
    // Compare stops on each owner’s clock, even if the delivery receipt is delayed.
    const checked = peers.map((p) => p.directoryCheckedAt);
    const forOwner = (p?: Peer) =>
      prs.map((pr, i) =>
        owners[i] === p
          ? { ...pr, threadId: p ? pr.threadId.split("/")[2] : pr.threadId }
          : { ref: pr.ref, revision: pr.revision, threadId: "external" },
      );
    const validate = () => {
      if (owners.some(Boolean))
        for (const [i, owner] of owners.entries()) requireThat(owner || !this.backend.desktopView.hidden(prs[i].threadId), changed);
      if (ship) {
        requireThat(
          ![...this.peers.values()].some((p) => p.online && p.directory?.control && p.directory.dashboard && !peers.includes(p)),
          changed,
        );
        const { homes } = this.readyHomes([...this.peers.values()].filter((p) => p.online));
        prs.forEach((pr, i) => requireThat(homes.get(pr.ref) === owners[i], changed));
      }
      const here = this.backend.pollThreads();
      const current = ship ? openReviews([...here, ...peers.flatMap(p => p.directory?.threads ?? [])]) : undefined;
      if (ship && [...this.peers.values()].some(p => prs.some(pr => p.missingStackBases?.includes(pr.ref))))
        throw Error("Reconnect the computer with the rest of this stack before sending.");
      validateReview(forOwner(), here, this.backend.getDashboard(), ship, current);
      peers.forEach((p, i) => {
        const d = this.check(p).directory;
        requireThat(p.online && d?.control && d.grant === preflight[i] && d.dashboard, changed);
        validateReview(forOwner(p), d.threads, d.dashboard.snapshot, ship, current);
        if (ship && prs.some(pr => pr.ref in d.dashboard!.live.merged)) throw Error(changed);
      });
    };
    validate();
    const p = owners[0];
    // Only the bottom worker gets the user's message. Send other computers just
    // the conflict instruction, scoped to their own validated stack members.
    const pause = scopedConflictPause(input.text);
    const instruction = pause
      ? "Pause conflict resolution on " + pause.pr
      : holdsPrWork(input.text)
        ? refusesFixes(input.text)
          ? "Do not push"
          : "Stop"
        : refusesFixes(input.text)
          ? "keep"
          : givesWork(input.text)
            ? "resume"
            : undefined;
    const applyInstructions = async () => {
      if (instruction)
        for (const owner of new Set(owners)) {
          if (owner === p) continue;
          const workers = forOwner(owner).filter((w) => w.threadId !== "external" && (!pause || w.ref === pause.pr));
          if (!workers.length) continue;
          if (!owner) this.backend.linkedStackInstructions(workers, instruction, received);
          else {
            const result = await this.ui({
              op: "thread",
              trustId: this.trustId(owner),
              device: owner.device,
              grant: preflight[peers.indexOf(owner)],
              request: {
                kind: "call",
                call: "dashboardReply",
                operation: randomUUID(),
                id: workers[0].threadId,
                args: [{ workers, instruction, received: checked[peers.indexOf(owner)] }],
              },
            });
            if (result.unconfirmed) throw Error("Check conflict settings on " + desktopName(owner) + " before retrying.");
          }
        }
    };
    if (instruction && instruction !== "resume") {
      await applyInstructions();
      validate();
    }
    const scoped = forOwner(p).map((member, index) => {
      if (member.threadId !== "external" || ship) return member;
      const owner = owners[index];
      const id = owner ? prs[index].threadId.split("/")[2] : prs[index].threadId;
      const directory = owner?.directory;
      const items = directory?.dashboard?.snapshot.items ?? this.backend.getDashboard().items;
      const mark = notesByPr(items).get(member.ref);
      const workers = openReviews(directory?.threads ?? this.backend.pollThreads()).get(member.ref);
      const notReady = !workers || !mark || mark.threadId !== id || !marksReady(mark.body, latestLink(workers));
      const question = items.some(i => isQuestion(i) && !i.body.decided && (i.pr ? prIdentity(i.pr) === member.ref : i.threadId === id));
      return { ...member, notReady, question };
    });
    const message = { ...input, target: "stack" in target ? { stack: scoped } : scoped[0] };
    const delivered = async (sent: ReplySent): Promise<DesktopResponse> => {
      if (instruction === "resume") {
        try {
          await applyInstructions();
        } catch {
          return { unconfirmed: true };
        }
      }
      return { sent };
    };
    if (!p) return delivered(this.backend.dashboardReply(id, message, owners.some(Boolean)));
    const result = await this.ui({
      op: "thread",
      trustId: this.trustId(p),
      device: p.device,
      grant: p.directory!.grant,
      request: { kind: "call", call: "dashboardReply", operation: randomUUID(), id: scoped[0].threadId, args: [message] },
    });
    if (result.outcome?.state !== "done") return { unconfirmed: true };
    return delivered(result.outcome.value as ReplySent);
  }

  async ui(a: DesktopAction): Promise<DesktopResponse> {
    if(a.op==="review") return this.review(a.id,a.input);
    switch (a.op) {
      case "lan": {
        const manual = a.enabled && a.manual ? endpoint(a.manual) : undefined;
        this.data.lan = a.enabled === true;
        this.data.discovery = this.data.lan && a.discovery === true;
        if (this.data.pair && a.manual !== undefined && a.enabled) {
          this.data.manual = manual;
          this.peers.get(this.data.pair.device)!.manual = manual;
        }
        this.save();
        if (this.data.lan) await this.lan.start(this.data.discovery);
        else this.lan.stop();
        for (const p of this.peers.values()) this.schedule(p);
        return {};
      }
      case "reconnect": {
        const p = this.byTrust(a.trustId);
        requireThat(p, "Device changed.");
        if (a.manual !== undefined) {
          p.manual = a.manual ? endpoint(a.manual) : undefined;
          if (this.data.group) this.contact(p).manual = p.manual;
          else this.data.manual = p.manual;
          this.save();
        }
        this.refreshBrowse();
        await this.pollPeer(p);
        return {};
      }
      case "sharing": {
        const p = this.byTrust(a.trustId);
        requireThat(p && this.data.pair && !this.data.group, "Linked computers have full access.");
        const access = z.enum(["off", "view", "control", "legacy"]).parse(a.access);
        this.data.pair.sharing = p.sharing = access;
        // Without control, the other Mac's watchers get no PR news here, and none is kept for them.
        if (access !== "control") {
          this.backend.reconcileFollows(p.device, new Set());
          this.retireOffers(this.data.prNews?.[p.device]);
          delete this.data.prWatches?.[p.device];
          delete this.data.prNews?.[p.device];
        }
        p.host = access === "view" || access === "control" ? new PairedThreads(this.backend, this.store, access === "control") : undefined;
        this.save();
        return {};
      }
      case "thread": {
        const p = this.check(this.peers.get(a.device));
        requireThat(a.trustId === this.trustId(p), "Pairing changed. Reopen the paired thread.");
        requireThat(p.online && p.features.includes("threads/1") && p.directory?.grant === a.grant,
          "Offline or access changed. Reopen the paired thread.");
        let request = a.request;
        if (a.request.kind === "replyReady") {
          requireThat(p.directory?.control, "View only. Reply on the owning computer.");
          request = { ...a.request, mark: this.checkReadyRow(p, a.request.mark, a.request.id) };
        }
        if (request.kind === "fetch" || request.kind === "call")
          requireThat(p.features.includes(PAIRED_CALLS_FEATURE), "Update Nimis on the owning computer to do this from here.");
        if (request.kind === "call") requireThat(p.directory?.control, "View only on the owning computer.");
        const result = request.kind === "call" ? await this.pairedCall(p, { ...a, request }) : await this.send(p, "human", { ...a, request });
        if (result.unconfirmed) return result;
        if (request.kind==="call" && request.call==="dashboardReply" && p.directory?.grant!==a.grant) return {unconfirmed:true};
        requireThat(p.directory?.grant === a.grant, "Access changed. Check the owning computer.");
        const thread: Thread | undefined = result.conversation?.thread;
        if (thread) {
          const changing = thread.provider === "codex" && thread.activeSettings && thread.activeSettings.permissionMode !== thread.permissionMode;
          if (upgradeRemoteThread(thread)) {
            result.conversation.legacyPermissions = true;
            // Different policies on the host can both display as Auto here.
            if (changing && thread.activeSettings?.permissionMode === thread.permissionMode) result.conversation.legacyPolicyChange = true;
          }
        }
        if ((a.request.kind === "create" && result.created) || (a.request.kind === "call" && a.request.call === "createThread" && result.outcome?.state === "done")) {
          const project = a.request.id;
          this.remember(p.projects.find(t => t.id === project)?.githubRepo, p.device);
        }
        return request.kind === "read" ? unpackHistory(result) : result;
      }
      case "state":
        return { state: this.state(undefined, a.have, a.checkingReceipts === true) };
      case "invite": {
        this.expire();
        if (!a.local && !a.remote)
          requireThat(this.data.lan && a.address, "Enable LAN and choose a private IPv4 address. Check Wi-Fi and the LAN listener.");
        requireThat(this.enabled() && !this.data.pair && !this.connecting &&
          ((a.local !== a.remote && a.local && a.remote && this.tail()) || (!a.local && !a.remote && this.data.lan && a.address)),
          "Update both computers first or check the two Serve URLs.");
        const me = await this.profile(a.local, a.address ? endpoint(a.address) : undefined);
        requireThat(!this.connecting && me.id === this.data.id);
        this.invite = invitation.parse({
          group: this.data.group?.id ?? randomBytes(32).toString("hex"), signing: me.signing, exchange: me.exchange,
          cert: me.cert, address: me.address, local: a.local, remote: a.remote, id: me.id,
          secret: randomBytes(32).toString("base64url"), expires: Date.now() + 600000,
        });
        this.pending = undefined;
        return { trustId: this.invitationId(), invite: Buffer.from(JSON.stringify(this.invite)).toString("base64url") };
      }
      case "pair": {
        this.expire();
        requireThat(this.enabled() && !this.peers.size && !this.connecting && !this.invite);
        const i = invitation.parse(JSON.parse(Buffer.from(a.invite.trim(), "base64url").toString()));
        requireThat(i.expires > Date.now() && i.id !== this.data.id, "Invitation expired or belongs to this desktop.");
        // Two isolated Macs may have removed each other. Keep serving the
        // old tombstones until the user explicitly enters a new code.
        if (this.data.group) this.freshIdentity();
        this.connecting = i;
        try {
          const me = await this.profile(i.remote, a.address ? endpoint(a.address) : undefined);
          requireThat(this.connecting === i);
          this.joining = me;
          this.data.enrollment = { invite: i, me };
          this.save();
          const proof = await this.route(i.local, i.id, i.cert, i.address, "pair", token(i.secret, "pair", i.id), me);
          requireThat(proof === token(i.secret, "pending", digest(me)));
        } catch (error) {
          if (this.connecting === i) {
            this.joining = this.connecting = undefined;
            delete this.data.enrollment;
            this.save();
          }
          throw error;
        }
        return {};
      }
      case "approve": {
        this.expire();
        const i = this.invite, candidate = this.pending;
        requireThat(i && candidate && digest([i.secret, candidate]) === a.fingerprint, "Request changed or expired.");
        await this.verifyCandidate(i, candidate);
        const me = await this.profile(i.local, i.address);
        requireThat(this.invite === i && this.pending === candidate && i.expires > Date.now() && this.enabled());
        const log = this.data.group ?? { id: i.group, roots: [me], changes: [] };
        const { live, routes } = members(log);
        const previous = live.get(me.id)!;
        const changes = [...log.changes];
        // Only the device itself publishes a new contact. A later invitation
        // can establish Serve for a Mac originally linked on LAN alone.
        const url = me.url || previous.url;
        const address = me.address ?? previous.address;
        if (url !== previous.url || address !== previous.address)
          changes.push(signedChange(this.keys(), log, me.id, { route: (routes.get(me.id) ?? 0) + 1, url, address }));
        changes.push(signedChange(this.keys(), log, me.id, { add: candidate }));
        this.install({ ...log, changes });
        this.invite = this.pending = undefined;
        const p = this.peers.get(candidate.id)!;
        p.path = this.path;
        // The enrollment decision is durable before sending it. If the
        // callback fails, authenticated hello will finish the same enrollment.
        await this.route(candidate.url, candidate.id, candidate.cert, candidate.address, "verify",
          token(i.secret, "verify", candidate.id), { group: this.data.group, proof: token(i.secret, "admit", digest(this.data.group)) }, () => this.check(p), p)
          .catch(() => { p.error = "Waiting for the new computer to reconnect."; });
        return {};
      }
      case "revoke": {
        requireThat(a.trustId, "Trust changed. Refresh before removing it.");
        if (this.invitationId() === a.trustId) {
          if (this.connecting) this.freshIdentity();
          this.invite = this.pending = undefined;
          return {};
        }
        const p = this.byTrust(a.trustId);
        requireThat(p, "Trust changed. Refresh before removing it.");
        if (this.data.group) {
          this.invite = this.pending = undefined;
          const log = this.data.group;
          // Retain witnessed introductions even if an intermediary has
          // since been removed. Its own children may still be members.
          const retained = log.changes.flatMap(({ author, action }) =>
            author === p.device && "add" in action ? [action.add.id] : []);
          const change = signedChange(this.keys(), log, this.data.id, { remove: p.device, retained });
          this.install({ ...log, changes: [...log.changes, change] });
          void this.send(p, "hello", { group: this.data.group, boot: this.boot }, true).catch(() => {});
          for (const other of this.peers.values()) this.schedule(other);
        } else {
          void this.send(p, "revoke", {}).catch(() => {});
          this.detach(p);
          delete this.data.pair;
          this.data.projects = [];
          this.freshIdentity();
        }
        return {};
      }
      case "cancel": {
        const job = this.data.jobs.find((j) => j.id === a.id);
        requireThat(job);
        this.cancel(job);
        return {};
      }
      case "answerLinked": {
        const p = this.check(this.byTrust(a.trustId));
        const answer = linkedAnswer(a.answer);
        requireThat(p.device === a.device && p.online && p.directory?.control &&
          p.directory.questions?.some(q => q.receipt === answer.receipt), changedQuestion);
        // Never retry a write after losing its response. The next directory settles what happened.
        try {
          const { answerDelivery } = await this.send(p, "human", { op: "answerLinked", device: p.device, answer });
          return { answerDelivery };
        } catch (error) {
          if (error instanceof PeerRefusal) throw error;
          throw new Error(LINKED_ANSWER_UNCONFIRMED);
        } finally {
          await p.refreshing?.catch(() => {});
          if (this.peers.get(p.device) === p && p.directory?.control) {
            await this.refreshDirectory(p).catch(() => this.clearDashboard(p));
          }
        }
      }
      case "dismissReady": {
        const p = this.check(this.byTrust(a.trustId));
        requireThat(p.device === a.device && p.online && p.directory?.control, "This list changed. Check the owning computer.");
        const dismiss = this.checkReadyRow(p, a.dismiss);
        await this.send(p, "human", { op: "dismissReady", device: p.device, dismiss });
        // The owner confirmed success. A stale poll or a failed refresh
        // cannot undo the dismissal or make that action safe to retry.
        const invalidate = () => { p.readyPrs = p.readyPrs?.filter(row => row.dismiss !== dismiss); };
        invalidate();
        await p.refreshing?.catch(() => {});
        invalidate();
        await this.refreshDirectory(p).catch(() => { this.clearReady(p); });
        return {};
      }
      case "endRolling":
        requireThat(a.id && a.id === this.data.rolling?.id, "Rolling update changed.");
        this.data.rolling = undefined;
        this.save();
        return {};
      case "update": {
        const p = this.byTrust(a.trustId);
        if (a.action !== "health") requireThat(p || (!this.peers.size && !a.trustId), "Pairing changed. Refresh before updating.");
        if (a.action !== "health" && this.data.rolling)
          requireThat(a.rolling && a.launchId === this.data.rolling.id, "End the current rolling update or start a fresh rolling build after it.");
        if (a.rolling && a.action !== "health") return this.rollingUpdate(this.check(p), a);
        if (a.device === this.data.id) return this.update(a, p);
        if (a.action !== "health") requireThat(p?.device === a.device, "Pairing changed.");
      }
      // fall through
      case "human":
      case "view": {
        const p = this.peers.get(a.device);
        requireThat(p && (a.op === "update" || a.trustId === this.trustId(p)), "Pairing changed. Reopen the paired thread.");
        this.check(p);
        const channel = a.op === "update" ? "management" : "human";
        requireThat(p.online && p.features.includes(channel === "human" ? "decisions/1" : "management/1"), "Waiting for compatible desktop.");
        const result = await this.send(p, channel, a);
        if (a.op === "view" && result.view) upgradeRemoteView(result.view);
        return result;
      }
      default:
        throw new Error("Unknown desktop action.");
    }
  }

  private join(i: Invitation, input: unknown) {
    const log = parseGroup(input);
    const { live } = members(log);
    const host = live.get(i.id);
    requireThat(this.connecting === i && i.expires > Date.now() && log.id === i.group &&
      host?.signing === i.signing && host.exchange === i.exchange && host.cert === i.cert && digest(live.get(this.data.id)) === digest(this.joining));
    this.install(log);
    this.peers.get(i.id)!.path = this.path;
    this.joining = this.connecting = undefined;
  }

  // Neither old hello bearers nor unauthenticated discovery may introduce
  // keys. Both halves must prove knowledge of the original pairing secret.
  private async upgradeOffer(pair: Pair) {
    // Retries after a lost reply must pin exactly the same two roots,
    // even if a host name or LAN address changed in the meantime.
    const profile = this.data.upgradeProfile ?? await this.profile("", this.lan.state().addresses[0]);
    if (!this.data.upgradeProfile && this.data.pair === pair) {
      this.data.upgradeProfile = profile;
      this.save();
    }
    const offer = { profile, target: pair.url };
    return { ...offer, proof: token(pair.secret, "upgrade", digest(offer)) };
  }
  private upgrade(pair: Pair, ours: Awaited<ReturnType<Desktops["upgradeOffer"]>>, other: typeof ours) {
    const profile = member.parse(other.profile);
    requireThat(profile.id === pair.device && profile.cert === pair.cert &&
      match(other.proof, token(pair.secret, "upgrade", digest({ profile, target: other.target }))), "Unauthorized");
    const roots = [member.parse({ ...ours.profile, url: other.target }), member.parse({ ...profile, url: pair.url })]
      .sort((a, b) => a.id.localeCompare(b.id));
    requireThat(this.enabled() && this.data.pair === pair);
    this.install({ id: token(pair.secret, "group", "1"), roots, changes: [] });
  }
  private async verifyCandidate(i: Invitation, candidate: Member) {
    const challenge = randomUUID();
    const proof = await this.route(i.remote, candidate.id, candidate.cert, candidate.address,
      "verify", token(i.secret, "verify", candidate.id), { challenge });
    requireThat(proof === token(i.secret, challenge, digest(candidate)), "Request expired. Start a new link.");
  }
  async receive(channel: string, bearer: string, body: any): Promise<unknown> {
    requireThat(this.enabled());
    this.expire();
    if (channel === "pair" || channel === "verify") {
      const i = channel === "pair" ? this.invite : this.connecting;
      requireThat(i && match(bearer, token(i.secret, channel, this.data.id)), "Unauthorized");
      if (channel === "verify") {
        requireThat(this.joining);
        if (body.group) {
          requireThat(match(body.proof, token(i.secret, "admit", digest(body.group))), "Unauthorized");
          this.join(i, body.group);
        }
        return body.group ? {} : token(i.secret, uuid.parse(body.challenge), digest(this.joining));
      }
      const candidate = checkMember(member.parse(body));
      requireThat(candidate.id !== this.data.id && candidate.url === i.remote && !this.pending);
      await this.verifyCandidate(i, candidate);
      requireThat(this.invite === i && !this.pending && i.expires > Date.now());
      this.pending = candidate;
      return token(i.secret, "pending", digest(candidate));
    }
    if (body?.box) return this.receiveGroup(channel, bearer, body);
    const pair = this.data.pair ?? this.data.migration;
    requireThat(pair && match(bearer, token(pair.secret, channel, this.data.id)), "Unauthorized");
    if (channel === "hello" && body.upgrade) {
      const offer = await this.upgradeOffer(pair);
      if (this.data.pair === pair) this.upgrade(pair, offer, body.upgrade);
      requireThat(this.data.migration === pair, "Unauthorized");
      return { id: this.data.id, upgrade: offer };
    }
    const p = this.check(this.peers.get(pair.device));
    // The other Mac can still revoke its v1 pair after a lost upgrade
    // response. Retire this compatibility channel on the first group hello.
    if (this.data.migration === pair && channel === "revoke")
      return this.ui({ op: "revoke", trustId: this.trustId(p) });
    requireThat(this.data.pair === pair, "Unauthorized");
    if (channel === "revoke") {
      this.detach(p);
      delete this.data.pair;
      this.data.projects = [];
      this.freshIdentity();
      return {};
    }
    if (channel === "hello") {
      if (this.callerBoot(p.device, body.boot)) p.acceptsQuestions = body.questions === true;
      return { id: this.data.id, features: capabilities, sharing: p.sharing ?? "legacy" };
    }
    return this.dispatch(p, channel, body);
  }
  private async receiveGroup(channel: string, bearer: string, wire: { from: string; exchange: string; box: string }) {
    const from = uuid.parse(wire.from);
    const group = this.data.group;
    const joining = this.connecting;
    const id = group?.id ?? joining?.group;
    requireThat(id && this.data.keys && from !== this.data.id, "Unauthorized");
    const known = this.peers.get(from);
    const secret = known?.secret ?? sharedSecret(this.data.keys, id, this.data.id, { id: from, exchange: wire.exchange });
    requireThat(match(bearer, token(secret, channel, this.data.id)), "Unauthorized");
    const context = channel + "/" + this.data.id;
    const { nonce, boot, body } = open(secret, context, wire.box);
    const reply = (value: unknown) => seal(secret, context + "/" + uuid.parse(nonce), { value });
    if (channel === "hello") {
      if (!group) {
        requireThat(joining && from === joining.id && wire.exchange === joining.exchange && this.joining, "Unauthorized");
        this.join(joining, body.group);
      } else if (digest(group) !== digest(body.group)) {
        const merged = mergeGroup(group, body.group);
        requireThat(merged.known.get(from)?.exchange === wire.exchange, "Unauthorized");
        if (!merged.live.has(from)) {
          const { live } = members(group);
          // Accept only removal evidence signed by still-trusted members.
          // A revoked carrier can neither add peers nor sign new changes.
          const carried = merged.group.changes.slice(group.changes.length).filter(c =>
            c.author !== from && live.has(c.author) && "remove" in c.action);
          if (carried.length) {
            this.install({ ...group, changes: [...group.changes, ...carried] });
          }
          return reply({ revoked: true, group: removalProof(merged.group, from) });
        }
        if (merged.group.changes.length !== group.changes.length) this.install(merged.group);
      }
      const p = this.peers.get(from);
      requireThat(p && p.secret === secret, "Unauthorized");
      if (this.data.migration?.device === from) {
        delete this.data.migration;
        delete this.data.upgradeProfile;
        this.save();
      }
      this.learnAddress(p, body.address);
      if (this.callerBoot(p.device, body.boot)) p.acceptsQuestions = body.questions === true;
      return reply({ id: this.data.id, features: capabilities, sharing: "control", group: this.data.group,
        address: this.advertisedAddress(), boot: this.boot });
    }
    const p = this.check(known);
    requireThat(boot === this.boot || (channel === "management" && body.action === "health"), "Desktop access changed. Refresh after restart.");
    if (channel === "work" || (channel === "management" && body.action !== "health") ||
        (channel === "human" && !["view", "directory", "dismiss", "prNews"].includes(body.op) &&
          !["diff", "changes", "seen", "fetch", "outcome", ...READ_KINDS].includes(body.request?.kind))) {
      requireThat(!p.attempted.has(nonce), "Already attempted. Check the owning computer.");
      p.attempted.add(nonce);
    }
    try {
      return reply(await this.dispatch(p, channel, body));
    } catch (error) {
      return seal(secret, context + "/" + nonce, { error: peerMessage(error) });
    }
  }
  private async dispatch(p: Peer, channel: string, body: any): Promise<unknown> {
    switch (channel) {
      case "management":
        return this.update(body, p);
      case "human":
        if (body.op === "dismiss" && this.data.group) {
          if (!this.backend.desktopView.hidden(body.id)) this.dismiss(uuid.parse(body.id), z.string().parse(body.stamp), true);
          return {};
        }
        if (body.op === "stopAssignment") {
          const c = command.parse(body.command);
          requireThat(c.action === "stop");
          return this.execute(c, p, true);
        }
        if (body.op === "scheduleCreator") {
          requireThat(p.host?.control && body.device === this.data.id, "Control sharing disabled.");
          const thread = uuid.parse(body.thread);
          // A hidden thread answers only for schedules it made there itself.
          const known = !this.backend.desktopView.hidden(thread) || this.scheduleDependsOn(thread, "needed");
          if (known && !this.backend.scheduleCreatorReady(thread)) return { waiting: true };
          const status = this.backend.scheduleTools.creatorStatus(known ? thread : "");
          if (body.action && !("error" in status)) {
            try { this.backend.activeCaller(thread, body.action === "write"); }
            catch (error) { return { error: peerMessage(error) }; }
          }
          return status;
        }
        if (body.op === "agent") {
          // Agents get what people with control get, checked here as for a local sender.
          requireThat(p.host && body.device === this.data.id, "Thread sharing is disabled on the owning computer.");
          requireThat(p.host.control, "View only on the owning computer.");
          try {
            const reply = await handleAgentRequest(this.backend, body.request, this.trustId(p), p.device);
            return body.request.kind === "schedule" ? { ...reply, schedules: this.scheduleOwners(p) } : reply;
          } finally {
            this.agentSender(p, body.boot, body.request?.sender?.thread);
          }
        }
        if (body.op === "lead") {
          // Only the owning peer can ask about a specific active grant.
          const { thread, key, report, review } = z.object({ thread: uuid, key: uuid,
            review: z.strictObject({ owner: uuid, turn: z.string().min(1).max(128) }).optional(), report: z.number().int().positive().optional() }).parse(body);
          if (review) return this.backend.reviewTurn(review.owner) === review.turn || this.reports.get(key)?.device === p.device;
          if (report) {
            const grant = this.reports.get(key);
            return grant?.device === p.device && grant.id === thread && grant.report === report
              ? this.backend.reportCurrent(grant.owner, report) || null : null;
          }
          // Until the registration reply arrives the grant is neither live nor revoked.
          if (this.registering.has(key)) return "pending";
          const watch = this.data.pairedWatches?.find(w => w.device === p.device && w.thread === thread && w.follow?.key === key);
          return watch ? this.backend.followLeadState(watch.watcher) : "revoked";
        }
        if (body.op === "prNews") {
          requireThat(p.host && body.device === this.data.id, "Thread sharing is disabled on the owning computer.");
          requireThat(p.host.control, "View only on the owning computer.");
          return this.prNewsFor(p.device, prNewsRequest.parse(body));
        }
        if (body.op === "answerLinked") {
          const host = p.host;
          requireThat(host && this.supportsQuestions(this.trustId(p)) && body.device === this.data.id, "Control or version changed. Check the owning computer.");
          const { receipt, response } = linkedAnswer(body.answer);
          const visible = this.backend.desktopView.threads(this.backend.pollThreads());
          const match = linkedQuestions(this.store, visible, this.trustId(p), host.grant, this.backend.now())
            .find(({ row }) => row.receipt === receipt);
          requireThat(match, changedQuestion);
          const target = { id: match.id, revision: match.row.revision };
          const result = this.backend.dashboard.answer({ ...target, ...response, client: LINKED_CLIENT }, desktopName(p));
          requireThat(result.status === "done", changedQuestion);
          return { answerDelivery: result.item.answer?.delivery };
        }
        if (body.op === "dismissReady") {
          const host = p.host;
          requireThat(host?.control && body.device === this.data.id, "Control sharing disabled.");
          const match = this.resolveReady(host.grant, body.dismiss);
          this.backend.dashboard.dismiss(match.id);
          return {};
        }
        if (body.op === "directory" || body.op === "thread") {
          const host = p.host;
          requireThat(host && body.device === this.data.id, "Thread sharing is disabled on the owning computer.");
          if (body.op === "directory") {
            const directory = this.directory(host);
            if (host.control && body.ready === true)
              directory.dashboard = linkedDashboard(this.backend, directory.threads, this.store.hasHiddenThreads());
            if (this.supportsQuestions(this.trustId(p))) {
              directory.questions = linkedQuestions(this.store, directory.threads, this.trustId(p), host.grant, this.backend.now()).map(q => q.row);
            }
            const changes: Record<string, string> = {};
            for (const t of directory.threads) {
              const revision = this.inputChanges.get(t.id);
              if (revision) changes[t.id] = revision;
            }
            const ready = body.ready === true ? this.backend.linkedReady(directory.threads, host.grant, host.control) : undefined;
            // Never export a local duplicate through a third computer when
            // the elected home disconnects. The directory can be the first
            // reader after a fresh poll, before any window asks for state.
            const resolved = ready?.owners.length ? this.readyHomes([...this.peers.values()].filter(peer => peer.online), directory.threads, ready) : undefined;
            const readyPrs = ready?.items.flatMap(({ row }) => {
              const key = prIdentity(row.ref)!;
              if (resolved?.homes.get(key)) return [];
              if (row.dismiss && !resolved?.stack.has(key)) return [{ ...row, dismiss: undefined, missingBase: true }];
              return [row];
            });
            // A superseded note cannot claim the PR when one-way sharing
            // becomes mutual. Keep local decisions even without a ready row.
            const owners = ready?.owners.filter(([key]) => !resolved?.homes.get(key));
            // Only IDs already present in this viewer’s directory. Both kinds
            // of link need to suppress duplicate turns. Neither field goes
            // to a renderer, paired phone or agent.
            const confirmed = ready ? this.backend.readyCandidates(directory.threads) : undefined;
            const prompted = confirmed && directory.threads.flatMap(t => t.links.flatMap(l =>
              l.kind === "github-pr" && l.role === "implementing" && l.pr?.head &&
              this.store.getValue("readyReminder:" + prIdentity(l.ref) + ":" + l.pr.head) === t.id ? [l.id] : []));
            const stamp = readyPrs ? digest([directory, readyPrs, owners, confirmed, prompted]) : digest(directory);
            return { ...(body.have === stamp ? { unchanged: true } : { directory, readyPrs, owners, confirmed, prompted }), stamp, ...(host.control && { checkedAt: Date.now(), schedules: this.scheduleOwners(p), inputs: { boot: this.boot, changes } }) };
          }
          const check = () => {
            this.check(p);
            requireThat(host === p.host && body.grant === host.grant, "Thread access changed. Reopen this thread.");
          };
          check();
          const result = await host.handle(body.request, check, this.trustId(p));
          check();
          const page = forOlder(result, p.features);
          return body.acceptDeflatedEvents === true && body.request.kind === "read" ? packHistory(page) : page;
        }
        if (body.grant !== undefined) requireThat(body.grant === p.host?.grant, "Thread access changed.");
        requireThat(p.sharing !== "off", "Thread sharing is disabled on the owning computer.");
        if (p.sharing === "view")
          requireThat(body.op === "view" || body.method === "getEvents", "View only on the owning computer.");
        return this.human(body);
      case "work": {
        const c: Command = command.parse(body);
        if (body.ceiling === "default" || body.ceiling === "acceptEdits") c.priorCeiling = body.ceiling;
        return this.execute(c, p);
      }
      case "sync":
        return {
          projects: this.catalog(this.backend.desktopView.threads(this.backend.pollThreads())),
          jobs: z
            .array(uuid)
            .parse(body.ids)
            .map((id) => {
              const operation = body.operations?.[id];
              const receipt = this.data.receipts[p.device + "/" + id];
              const accepted = typeof operation === "string" && receipt?.seen[operation] === "ok" ? operation : undefined;
              return { ...this.snapshot(p, id), accepted };
            }),
        };
      default:
        throw new Error("Unsupported protocol.");
    }
  }
  private async human(a: DesktopAction): Promise<DesktopResponse> {
    const b = this.backend;
    const view = b.desktopView;
    if (a.op === "view")
      return {
        view: { projects: b.listProjects(), threads: view.threads(b.listThreads()), approvals: view.approvals(b.pendingApprovals()), work: view.assignments(b.listPrAssignments()) },
      };
    requireThat(a.op === "human" && a.device === this.data.id);
    const [id, value, reason] = a.args;
    switch (a.method) {
      case "getEvents": {
        const threadId = z.string().parse(id);
        requireThat(!view.hidden(threadId) && b.getThread(threadId), "Thread unavailable.");
        const events = this.store.listMessageEvents(
          threadId,
          value == null ? 20 : 1,
          value == null ? undefined : z.number().int().positive().parse(value) + 1,
        );
        // The turns a stop ended say which of them went unread. Errors, which do too, are there already.
        return { events: view.events(value == null && events.length ? [...events, ...this.store.unreadEnds(threadId, events[0].seq).filter(({ event }) => event.kind === "turn-end")] : events) };
      }
      case "respondDecision": {
        const response = id as Parameters<Backend["respondDecision"]>[0];
        requireThat(!view.hidden(response?.target?.worker) && view.assignments(b.listPrAssignments()).some(w => w.id === response?.target?.id), STALE_DECISION);
        b.respondDecision(response);
        break;
      }
      case "reviewAssistantSettings":
      case "approveAssistantSettings":
      case "cancelAssistantSettings":
      case "reviewWorkerRole":
      case "approveWorkerRole": {
        const key = z.string().parse(id);
        const proposal = b.remoteProposal(key);
        requireThat(proposal && !view.hidden(proposal.threadId), "This proposal is no longer pending.");
        if (a.method === "cancelAssistantSettings") {
          b.cancelAssistantSettings(key);
          break;
        }
        requireThat(!view.hidden(proposal.watchedThread), "Review this follow-up on the owning computer. You can cancel this proposal here.");
        requireThat(!proposal.browserProfile, "Review browser profile changes on the computer running Nimis. You can cancel this proposal here.");
        if (a.method === "reviewAssistantSettings") return { assistantReview: b.reviewAssistantSettings(key) };
        if (a.method === "approveAssistantSettings") {
          await b.approveAssistantSettings(key, z.string().parse(value), z.string().nullish().parse(reason) ?? undefined);
        } else if (a.method === "reviewWorkerRole") {
          const role = b.pendingApprovals().find(r => r.id === key)?.roleProposal;
          requireThat(role, "This proposal is no longer pending.");
          const previous = role.replace && b.listTemplates().find(t => t.kind === "role" && t.id === role.replace?.id);
          requireThat(previous?.updatedAt === role.replace?.updatedAt, "Role changed. Cancel and request a fresh proposal.");
          return { roleReview: { projects: b.listProjects().filter(p => !p.assistant), previous, providers: b.getSettings().providers } };
        } else b.approveWorkerRole(key, value as Parameters<Backend["approveWorkerRole"]>[1]);
        break;
      }
      case "resolveApproval":
      case "answerQuestion":
        requireThat(
          view.approvals(b.pendingApprovals()).some((r) => r.id === id),
          "Approval expired. Reopen the paired thread.",
        );
        if (a.method === "resolveApproval")
          b.resolveApproval(
            id as string,
            z.boolean().parse(value),
            z
              .string()
              .optional()
              .parse(reason ?? undefined),
          );
        else b.answerQuestion(id as string, z.record(z.string(), z.string()).parse(value));
        break;
      default:
        throw new Error("Unsupported decision.");
    }
    return {};
  }
  private async rollingUpdate(p: Peer, a: Extract<DesktopAction, { op: "update" }>): Promise<DesktopResponse> {
    requireThat(p.features.includes("management/1"), "Incompatible management protocol.");
    if (a.device === p.device && a.action === "build") {
      requireThat(a.boot && a.revision);
      const previous = this.data.rolling;
      const completed = previous?.completed ?? [];
      const advance = previous && previous.device !== p.device;
      if (advance) {
        requireThat(previous.commit && a.revision === previous.commit && !completed.includes(p.device), "Select the approved commit on a remaining computer.");
        await this.verifyStep(previous);
        this.check(p);
      }
      const run = {
        id: randomUUID(), device: p.device, boot: a.boot, revision: a.revision,
        completed: advance ? [...completed, previous.device] : completed,
      };
      this.data.rolling = run;
      this.save();
      return this.send(p, "management", { ...a, launchId: run.id });
    }
    const run = this.data.rolling;
    requireThat(run && run.device === p.device && run.id === a.launchId, "Start a fresh rolling build.");
    if (a.device === p.device) {
      const ready = a.approved?.state;
      requireThat(
        a.action === "launch" && ready?.status === "ready" && ready.branch === run.revision && a.boot === run.boot,
        "Review the selected remote build.",
      );
      if (run.completed?.length) requireThat(ready.commit === run.revision, "Build changed. Review again.");
      run.commit = ready.commit;
      this.save();
      return this.send(p, "management", a);
    }
    requireThat(a.device === this.data.id, "Wrong desktop.");
    await this.verifyStep(run);
    requireThat(a.action === "build" ? a.revision === run.commit :
      a.approved?.state.status === "ready" && a.approved.state.commit === run.commit, "Review the approved commit.");
    return this.update(a, p);
  }
  private async verifyStep(run: NonNullable<DesktopState["rolling"]>) {
    const p = this.check(this.peers.get(run.device));
    const { update } = await this.send(p, "management", { op: "update", device: p.device, action: "health" });
    requireThat(
      this.data.rolling === run &&
        run.commit &&
        update?.launchId === run.id &&
        update.boot !== run.boot &&
        update.info?.running.commit === run.commit &&
        !update.failed &&
        update.info.state.status === "idle",
      "Remote startup and revision must be verified before updating this desktop.",
    );
  }
  private async update(a: Extract<DesktopAction, { op: "update" }>, p?: Peer): Promise<DesktopResponse> {
    requireThat(a.op === "update" && a.device === this.data.id);
    const info = (await this.launcher?.info()) ?? null;
    if (p) this.check(p);
    const data = this.data;
    if (a.action === "health") {
      const update: DesktopUpdate = {
        launchId: data.launchId,
        boot: this.boot,
        info,
        previous: data.previous,
        expected: data.expected,
        failed: data.failed,
      };
      if (data.expected && data.launchedFrom !== this.boot && info && data.expected !== info.running.commit)
        update.failed = "Running a different revision after restart. Review recovery before continuing.";
      // The launch request can fail during verification, or the launcher can
      // fall back. Only a healthy new boot completes the local rolling step.
      if (
        data.rolling &&
        data.rolling.id === data.launchId &&
        data.expected &&
        data.expected === data.rolling.commit &&
        data.launchedFrom !== this.boot &&
        !update.failed &&
        info?.state.status === "idle" &&
        info.running.commit === data.expected
      ) {
        data.rolling = undefined;
        this.save();
      }
      return { update };
    }
    if (data.rolling) requireThat(a.rolling && a.launchId === data.rolling.id, "End the current rolling update first.");
    requireThat(info && this.launcher && a.boot === this.boot, "Refresh the running version first.");
    if (a.action === "build") {
      const revision = z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,190}$/)
        .parse(a.revision);
      await this.launcher.build(revision);
      data.launchId = a.launchId;
      data.expected = undefined;
      data.failed = undefined;
      this.save();
    } else {
      requireThat(
        a.action === "launch" && info.state.status === "ready" && JSON.stringify(a.approved) === JSON.stringify(info),
        "Build changed. Review again.",
      );
      requireThat(!info.state.warning, "Database compatibility requires local review in Settings.");
      if (a.rolling) requireThat(a.launchId && a.launchId === data.launchId, "Rolling build changed.");
      data.launchId = a.launchId;
      data.launchedFrom = this.boot;
      data.previous = info.running.commit;
      data.expected = info.state.commit;
      data.failed = undefined;
      this.save();
      try {
        await this.launcher.relaunch(null, info.state.macSeal);
      } catch (e) {
        data.failed = message(e);
        this.save();
        throw e;
      }
    }
    return {};
  }
  inherit(child: string, parent?: string) {
    if (parent && this.inbound(parent)) {
      (this.data.inherited ??= []).push(child);
      this.save();
    }
  }
  inbound(id: string) {
    if (this.data.inherited?.includes(id)) return true;
    const roots = new Set(Object.values(this.data.receipts).map((r) => r.thread));
    let t = this.backend.getThread(id);
    while (t) {
      if (roots.has(t.id)) return true;
      t = t.parentId ? this.backend.getThread(t.parentId) : undefined;
    }
    return false;
  }
  private catalog(threads = this.backend.listThreads()): DesktopState["projects"] {
    const live = threads.filter((t) => !t.assistant && t.settledAt === null);
    return this.backend
      .listProjects()
      .filter((t) => !t.assistant)
      .map(({ id, name, githubRepo }) => ({
        id,
        name,
        githubRepo,
        work: live
          .filter((t) => t.projectId === id)
          .map((t) => ({ id: t.id, title: t.title, refs: t.links.filter((l) => l.role === "implementing").map((l) => l.ref) })),
      }));
  }
  remember(repo: string | null | undefined, device = this.data.id) {
    if (!repo) return;
    (this.data.lastUsed ??= {})[repo.toLowerCase()] = device;
    this.save();
  }
  inspect(owner: string, query?: RouteQuery, id?: string) {
    this.backend.activeCaller(owner);
    requireThat(!this.inbound(owner), "Remote work cannot be forwarded. This assignment originated on another desktop. Its lead must dispatch it to prevent loops.");
    const snapshot = this.state(owner);
    const { lan, path, peers, lastUsed, ...state } = snapshot;
    if (id) requireThat(state.jobs.some(j => j.id === id), "No assignment of yours has this ID.");
    // An agent reads this after every update, so older results are left out unless it asks for one.
    const latest = new Set(this.data.jobs.filter(j => j.owner === owner && j.closed && j.result)
      .sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0)).slice(-FULL_RESULTS).map(j => j.id));
    const jobs = id ? state.jobs.filter(j => j.id === id) : state.jobs.map((j): Partial<DesktopJob> => {
      if (!j.closed || latest.has(j.id)) return j;
      const { id, device, title, thread, status, closed, error } = j;
      return { id, device, title, thread, status, closed, error };
    });
    return { ...state, jobs, peers: peers?.map(({ lan, jobs, ...peer }) => peer),
      route: query ? desktopRoute(snapshot, this.catalog(), query) : undefined };
  }
  submit(
    owner: string,
    input: {
      action: "start" | "steer" | "stop";
      request: string;
      project?: string;
      id?: string;
      text?: string;
      reason?: string;
      userRequested?: boolean;
      device: string;
    },
  ) {
    const p = this.check(this.peers.get(input.device));
    const caller = this.backend.desktopCaller(owner);
    requireThat(!this.inbound(owner), "Remote work cannot be forwarded. This assignment originated on another desktop. Its lead must dispatch it to prevent loops.");
    requireThat(p.device === input.device, "Desktop changed.");
    const request = uuid.parse(input.request);
    const requests = (this.data.requests ??= {});
    const digest = createHash("sha256")
      .update(JSON.stringify([owner, p.device, input.action, input.project, input.id, input.text, input.reason, ...(input.userRequested ? [true] : [])]))
      .digest("hex");
    const old = requests[request];
    if (old) {
      requireThat(old.digest === digest, "Request already used with different arguments.");
      return old.id;
    }
    const { action } = input;
    if (action === "start") {
      const { project, reason, text } = input;
      const repo = p.projects.find(t => t.id === project)?.githubRepo?.toLowerCase();
      // Shipped jobs predate the repository field. Use their original
      // peer's catalog when checking another checkout after migration.
      const repository = (j: Job) => j.repo ?? this.peers.get(j.device)?.projects.find(t => t.id === j.project)?.githubRepo?.toLowerCase();
      const duplicate = this.data.jobs.find(j => !j.closed && j.prompt.trim() === text?.trim() &&
        ((j.device === p.device && j.project === project) || (repo && repo === repository(j))));
      requireThat(!duplicate || (duplicate.device === p.device && duplicate.project === project),
        "Already assigned on another checkout. Check desktop_work before starting anything else.");
      if (input.userRequested) requireThat(duplicate && (!input.id || input.id === duplicate.id),
        "No matching active assignment to take over. Check desktop_work before starting new work.");
      if (duplicate) {
        if (duplicate.owner !== owner) {
          requireThat(input.userRequested === true, "Already assigned by another lead. Same project and prompt. Pass userRequested to take over on request.");
          requireThat(!duplicate.stops && !duplicate.uncertain && !duplicate.queue.length && duplicate.thread,
            "Wait for the original desktop delivery to reconcile before taking over.");
          duplicate.receiptOwner ??= duplicate.owner;
          duplicate.owner = owner;
        }
        const pending = duplicate.queue[0];
        requireThat(
          !duplicate.stops && (pending?.action !== "start" || pending.instruction === this.store.desktopInstruction(owner)),
          "Previous assignment superseded. Cancel and reconcile it before starting again.",
        );
        requests[request] = { digest, id: duplicate.id };
        this.save();
        return duplicate.id;
      }
      requireThat(
        project && reason && text?.trim() && p.projects.some((t) => t.id === project),
        "Choose a known project and explain routing.",
      );
      const c = command.parse({
        instruction: this.store.desktopInstruction(owner),
        action,
        id: request,
        operation: request,
        owner,
        project,
        reason,
        text,
        ceiling: caller.permissionMode,
      });
      this.data.jobs.push({
        id: request,
        key: request,
        device: p.device,
        title: c.text.slice(0, 120),
        prompt: c.text,
        repo,
        owner,
        project,
        reason,
        status: "queued",
        queue: [c],
      });
    } else {
      const j = this.data.jobs.find((j) => j.id === input.id && j.owner === owner && j.device === p.device);
      requireThat(j && !j.closed && !j.stops, "Assignment unavailable.");
      if (action === "stop") {
        requests[request] = { digest, id: j.id };
        this.cancel(j, caller.permissionMode, request);
        return j.id;
      }
      requireThat(j.thread && input.text?.trim(), "Wait for a worker before steering.");
      this.backend.checkDesktopSteering(input.text!);
      j.queue.push(
        command.parse({
          action,
          instruction: this.store.desktopInstruction(owner),
          workerInstruction: j.workerInstruction,
          id: j.id,
          operation: request,
          owner,
          project: j.project,
          reason: j.reason,
          text: input.text,
          ceiling: caller.permissionMode,
        }),
      );
    }
    const id = action === "start" ? request : input.id!;
    requests[request] = { digest, id };
    this.save();
    this.schedule(p);
    return id;
  }
  // Private feedback on a worker is human direction.
  supersedePending(owner: string) {
    let changed = false;
    for (const job of this.data.jobs) {
      if (job.owner !== owner || job.humanStop) continue;
      for (const c of job.queue) {
        delete c.instruction;
        changed = true;
      }
    }
    if (changed) this.save();
  }
  private cancel(j: Job, ceiling?: PermissionMode, operation: string = randomUUID()) {
    requireThat(!j.closed && this.peers.has(j.device));
    j.queue = [
      command.parse({
        action: "stop",
        instruction: this.store.desktopInstruction(j.owner),
        id: j.id,
        operation,
        owner: j.owner,
        project: j.project,
        reason: j.reason,
        text: "",
        ceiling: ceiling ?? "bypassPermissions",
      }),
    ];
    j.humanStop = ceiling === undefined;
    j.stops = true;
    j.status = "cancellation pending";
    this.save();
    this.schedule(this.peers.get(j.device)!);
  }
  private async execute(c: Command, p: Peer, humanStop = false) {
    const k = p.device + "/" + c.id;
    let r = this.data.receipts[k];
    if (!r) {
      requireThat(c.action !== "steer");
      r = this.data.receipts[k] = { thread: randomUUID(), owner: c.owner, project: c.project, ceiling: c.ceiling, priorWorkerMode: c.priorCeiling, seen: {} };
      this.save();
    }
    requireThat(r.owner === c.owner && r.project === c.project);
    if (this.active.has(k)) return { busy: true };
    const hashes = (r.hashes ??= {});
    const hash = createHash("sha256").update(JSON.stringify(wireCommand(c))).digest("hex");
    requireThat(!hashes[c.operation] || hashes[c.operation] === hash, "Operation changed.");
    hashes[c.operation] = hash;
    const previous = r.seen[c.operation];
    if (previous) return { error: previous === "ok" ? undefined : previous };
    if (r.stopped || r.closed) return { error: "Assignment ended." };
    const b = this.backend;
    if (b.desktopView.hidden(r.thread)) return { error: "Assignment unavailable." };
    const thread = b.getThread(r.thread);
    this.active.add(k);
    try {
      // Reserve before entering code that can launch a runner. An interrupted operation
      // with an uncertain outcome must be inspected instead of repeated.
      r.seen[c.operation] = "Delivery interrupted. Check the owning desktop.";
      this.save();
      if (c.action === "start") {
        requireThat(c.id === c.operation && !thread && c.text.trim(), "Invalid start.");
        // The project's default mode, else the global one, within the lead's ceiling. Delegated work always gets its own worktree.
        const userDefault = () => b.newThreadDefaults(c.project).defaultPermissionMode;
        const mode = leastPermissive(c.ceiling, userDefault());
        requireThat(mode !== "plan", "Plan mode is the default here, so delegated work can't start.");
        await b.createThread(
          {
            projectId: c.project,
            prompt:
              // @prompt Paired desktop assignment
              "Delegated from " +
              (p.url || p.device) +
              " (" +
              c.id +
              "). Complete the assignment and report to the lead, who can start additional threads.\n" +
              c.text,
              // @endprompt
            workspace: "worktree",
            permissionMode: mode,
            hideFromComputers: false,
          },
          undefined,
          [],
          () => {
            this.check(p);
            requireThat(permissionWithin(mode, userDefault()), "Permissions changed.");
          },
          r.thread,
          { questionTrust: this.trustId(p) },
        );
        const first = this.store.listMessageEvents(r.thread, 1)[0]?.event;
        requireThat(first?.kind === "user" && first.uuid, "Missing assignment message.");
        r.messages = [first.uuid];
      } else {
        // With an older sender, compare the worker and this operation before
        // mapping both to Auto. The receipt alone only limits the original start.
        const withinOriginalLimit = !c.priorCeiling || thread?.permissionMode !== "auto" ||
          r.priorWorkerMode === "default" || r.priorWorkerMode === c.priorCeiling;
        if (thread)
          requireThat(
            this.ownsTurn(r) &&
              !thread.assistant &&
              thread.projectId === c.project &&
              (humanStop || (!r.permissionsChanged && withinOriginalLimit &&
                permissionWithin(thread.permissionMode, leastPermissive(c.ceiling, r.ceiling)))),
            "Worker permissions changed.",
          );
        if (c.action === "stop") {
          if (thread) await b.stopDesktopWorker(thread.id);
          r.stopped = true;
        } else {
          requireThat(thread && c.text.trim());
          requireThat(
            c.workerInstruction === this.store.desktopInstruction(thread.id),
            "Worker instructions changed. Review before steering.",
          );
          const uuid = b.steerDesktopWorker(thread.id, c.text);
          requireThat(uuid);
          (r.messages ??= []).push(uuid);
        }
      }
      r.seen[c.operation] = "ok";
    } catch (e) {
      r.seen[c.operation] = peerMessage(e);
      return { error: peerMessage(e) };
    } finally {
      this.active.delete(k);
      this.save();
    }
    return {};
  }
  private ownsTurn(r: Receipt) {
    for (const { event } of this.store.recentEvents(r.thread, this.store.lastEventSequence(r.thread))) {
      if (event.kind === "user") return !!event.uuid && r.messages?.includes(event.uuid) && !event.fromUser && !event.directEdit;
    }
    return false;
  }
  private snapshot(p: Pair, id: string) {
    const r = this.data.receipts[p.device + "/" + id];
    if (!r) return { id, status: "unknown" };
    if (this.backend.desktopView.hidden(r.thread)) return { id, status: "unavailable" };
    const t = this.backend.getThread(r.thread);
    if (t?.snoozedUntil != null && !r.stopped) return { id, thread: r.thread, status: "snoozed" };
    if (r.terminal) return r.terminal;
    if (r.stopped) return { id, status: "stopped" };
    if (this.active.has(p.device + "/" + id)) return { id, status: "running" };
    if (!t || t.assistant || !this.ownsTurn(r)) return { id, status: "unavailable" };
    const status = this.backend.desktopStatus(t);
    const end = this.store.lastSuccessfulEnd(t.id);
    const last = this.store.listMessageEvents(t.id, 1)[0];
    const reply = status === "idle" && this.store.finalReply(t.id, end, last) ? last : undefined;
    const { subagents, otherTasks } = this.backend.desktopTasks(t.id);
    const decisions = this.backend.pendingApprovals().filter(a => a.threadId === t.id);
    const snapshot = {
      activity: { updatedAt: t.updatedAt, tasks: subagents + otherTasks, decisions: decisions.length },
      workerInstruction: this.store.desktopInstruction(t.id),
      id,
      thread: t.id,
      status,
      result:
        status === "idle"
          ? reply
            ? replyText(reply.event).slice(-16000)
            : "No verified final reply. Review the worker."
          : t.error ? withoutAccountNames(t.error) : undefined,
      seq:
        status === "awaiting-approval"
          ? decisions.map(a => a.id).sort().join(",")
          : reply?.seq,
    };
    if (["idle", "error", "stopped"].includes(status)) {
      r.closed = true;
      r.terminal = snapshot;
      this.save();
    }
    return snapshot;
  }
  private advertisedAddress() {
    const lan = this.lan.state().addresses;
    return lan.length === 1 ? lan[0] : undefined;
  }
  /**
   * A paired desktop states its boot in each hello and agent request. A boot not seen before is a new
   * run: its threads' control of messages they queued here ends, as a local restart ends a local thread's. Returns
   * whether the stated boot is the current one. Older desktops state none and keep their control until
   * they restart on a version that does, or this Mac restarts. One that goes back to stating none loses it.
   */
  private callerBoot(device: string, stated: unknown): boolean {
    const boot = uuid.safeParse(stated).success ? stated as string : undefined;
    const caller = this.callers.get(device) ?? { ended: new Set<string>(), senders: new Set<string>() };
    this.callers.set(device, caller);
    if (boot === caller.boot || (boot && caller.ended.has(boot))) return boot === caller.boot;
    if (caller.boot) {
      caller.ended.add(caller.boot);
      // Forgetting an early boot only lets a very late request from it keep its control.
      if (caller.ended.size > 16) caller.ended.delete(caller.ended.values().next().value!);
    }
    caller.boot = boot;
    const peer = this.peers.get(device);
    if (peer) {
      // An agent request can announce a restart before the new hello states its capabilities.
      peer.acceptsQuestions = false;
      if (peer.boot && peer.boot !== boot) this.clearDashboard(peer);
    }
    this.endAgentControl(device);
    return true;
  }
  private endAgentControl(device: string) {
    const caller = this.callers.get(device);
    if (!caller?.senders.size) return;
    const senders = caller.senders;
    caller.senders = new Set();
    this.backend.revokeAgentControl(senders);
  }
  /** Notes a thread on a paired desktop that sent an agent request, once handled, under the boot the request stated. */
  private agentSender(p: Peer, boot: unknown, thread: unknown) {
    // This Mac's own threads can't send from another (see handleAgentRequest).
    if (!uuid.safeParse(thread).success || this.backend.ownsThread(thread as string)) return;
    const sender = new Set([thread as string]);
    // Unlinked while the request was handled. A request from an earlier run, handled after the new run
    // started, also ends what the thread holds from the new run, which errs towards less control.
    const linked = this.peers.get(p.device) === p;
    if (!linked) this.backend.revokePairedPauses();
    if (!linked || !this.callerBoot(p.device, boot)) return this.backend.revokeAgentControl(sender);
    this.callers.get(p.device)!.senders.add(thread as string);
  }
  private learnAddress(p: Peer, value?: string) {
    if (!value || p.manual === value || !this.data.lan) return;
    this.contact(p).manual = p.manual = endpoint(value);
    this.save();
  }
  // Agents reach paired threads as local ones (see pairedAgents.ts). Lookups use the
  // directory from the last pairing poll, which never lists withheld or hidden threads.
  private agentReady(p: Peer) {
    return this.enabled() && p.online && !!p.directory?.control && p.features.includes(AGENT_FEATURE);
  }
  /** Only after checking control. Bind both dismissal and reply to the current visible review. */
  resolveReady(grant: string, mark: string) {
    const visible = this.backend.desktopView.threads(this.backend.pollThreads());
    const local = this.backend.linkedReady(visible, grant, true);
    const match = local.items.find(i => i.row.dismiss && i.row.dismiss === mark);
    if (match) {
      const { homes, stack } = this.readyHomes([...this.peers.values()].filter(peer => peer.online), visible, local);
      const key = prIdentity(match.row.ref)!;
      requireThat(!homes.get(key) && stack.has(key), "This stack changed. Check its current status.");
    }
    requireThat(match, "This PR changed or is no longer ready. Check its current status.");
    return { ...match, link: local.latest.get(prIdentity(match.row.ref)!)! };
  }

  /** Older workarounds can leave two independent marks. Prefer an actual
   * worker over an assistant, then break ties by stable thread ID everywhere. */
  private readyHomes(peers: Peer[], here = this.backend.desktopView.threads(this.backend.pollThreads()),
      local = this.backend.linkedReady(here, "", false)) {
    const homes = new Map<string, Peer | undefined>();

    const ranks = new Map<string, string>();
    const consider = (threads: Thread[], owners: [string, string][], peer?: Peer) => {
      for (const [key, id] of owners) {
        const worker = threads.find(t => t.id === id);
        if (!worker?.links.some(l => l.role === "implementing" && l.kind === "github-pr" && prIdentity(l.ref) === key)) continue;
        // A one-way host cannot defer to us, so follow its decision.
        const rank = (peer && !peer.host ? "0" : "1") + readyRank(worker);
        if (rank >= (ranks.get(key) ?? "2")) continue;
        ranks.set(key, rank);
        homes.set(key, peer);
      }
    };
    // Once superseded, a local revision stays obsolete even after the
    // remote note closes, the peer disconnects or its worker settles.
    // Remember only the superseded local revision, never remote metadata.
    const shadowed = new Map<string, Peer>();
    for (const p of this.peers.values()) {
      const hidden = new Map(this.data.superseded?.[p.device]);
      for (const [key, m] of local.marks) if (hidden.get(m.id) === m.revision) shadowed.set(key, p);
    }
    consider(here, local.owners.filter(([key]) => !shadowed.has(key)));
    for (const p of peers) if (p.directory && p.readyOwners) consider(p.directory.threads, p.readyOwners, p);
    for (const [key, p] of shadowed) if (!homes.has(key)) homes.set(key, p);
    const candidates = [...local.items.map(i => i.row).filter(row => !homes.get(prIdentity(row.ref)!)),
      ...peers.flatMap(p => (p.readyPrs ?? []).filter(row => homes.get(prIdentity(row.ref)!) === p))];
    // A duplicate on a peer cannot take over a queued local request. This
    // also guards an already open reply in checkReadyRow before dispatch.
    const stack = readyStack(candidates.filter(row => !local.pending.has(prIdentity(row.ref)!)));
    return { homes, local, stack, here };
  }

  private readyState(p: Peer, { homes, local, stack, here }: ReturnType<Desktops["readyHomes"]>, online: boolean): Partial<DesktopState> {
    const saved = this.data.superseded?.[p.device] ?? [];
    const keys = [...homes].flatMap(([key, home]) => home === p && local.latest.has(key) ? [key] : []);
    if (!online || !p.readyPrs) return { readyElsewhere: keys };
    const decisions = new Set(keys);
    // A disconnect between election and delivery must not start a second
    // turn. Persist only our own deferred link IDs until the next fresh poll.
    const workers = new Map(here.map(t => [t.id, t]));
    const decided = local.links.filter(l => {
      const key = prIdentity(l.ref)!;
      return decisions.has(key) || this.defersTo(p, workers.get(l.threadId)!, key);
    }).map(l => l.id);
    // Persist the fact that our PR head was already prompted, without
    // retaining a peer's name, titles or thread IDs.
    if (p.prompted?.length) for (const t of p.directory?.threads ?? []) for (const l of t.links) {
      if (!l.pr?.head || !p.prompted.includes(l.id)) continue;
      const key = prIdentity(l.ref)!;
      if (!local.links.some(link => prIdentity(link.ref) === key && link.pr?.head === l.pr?.head)) continue;
      const receipt = "readyReminder:" + key + ":" + l.pr.head;
      if (!this.store.getValue(receipt)) this.store.setSetting(receipt, true);
    }
    // Hiding a local worker doesn't change its mark. Keep suppressing the
    // same revision when the worker becomes visible again.
    const previous = new Map(saved);
    const superseded: [string, number][] = [];
    for (const [key, mark] of local.marks) {
      if (previous.get(mark.id) === mark.revision || (decisions.has(key) && local.owners.some(([ref]) => ref === key))) {
        superseded.push([mark.id, mark.revision]);
      }
    }
    if (JSON.stringify(saved) !== JSON.stringify(superseded) ||
        JSON.stringify(this.data.decidedLinks?.[p.device] ?? []) !== JSON.stringify(decided)) {
      (this.data.decidedLinks ??= {})[p.device] = decided;
      (this.data.superseded ??= {})[p.device] = superseded;
      this.save();
    }
    const rows = [...stack.values()].filter(row => homes.get(prIdentity(row.ref)!) === p);
    const bases = new Set(local.links.flatMap(link => link.pr?.below ? [prIdentity(link.ref)!.replace(/\d+$/, String(link.pr.below))] : []));
    return {
      electedReviews: [...homes].flatMap(([ref, owner]) => owner === p ? [ref] : []),
      readyPrs: rows.filter(row => !row.snoozed).map(row => {
        const edit = local.edits[prIdentity(row.ref)!];
        return edit && row.dismiss ? { ...row, dismiss: digest([row.dismiss, edit]) } : row;
      }),
      readyElsewhere: keys,
      readyBases: rows.flatMap(row => row.snoozed && bases.has(prIdentity(row.ref)!) ? [prIdentity(row.ref)!] : []),
    };
  }

  hasReadyDecision(key: string) {
    // A view-only mark can silently prevent spending a turn. Only pairedReady
    // discloses a remote reference to agents, under their control grant.
    return this.enabled() && [...this.peers.values()].some(p => p.online && p.readyOwners?.some(([ref]) => ref === key));
  }

  private defersTo(p: Peer, worker: Thread, key: string) {
    return p.directory?.threads.some(t => t.settledAt === null && t.snoozedUntil === null &&
      (!p.host || readyRank(t) < readyRank(worker)) && t.links.some(l => l.kind === "github-pr" && l.role === "implementing" &&
        l.state === "open" && prIdentity(l.ref) === key && p.confirmed?.includes(l.id)));
  }

  /** Apply the same preference to two visible workers before either has a
   * decision, including while a newly pushed head reaches both computers. */
  otherReadyWorker(worker: Thread, key: string, head: string) {
    if (this.backend.desktopView.hidden(worker.id)) return false;
    const local = worker.links.find(l => prIdentity(l.ref) === key);
    if (!local) return false;
    for (const p of this.peers.values()) {
      if (!p.readyPrs && this.data.decidedLinks?.[p.device]?.includes(local.id)) return true;
      if (this.data.prWatches?.[p.device]?.some(w => w.thread === worker.id && w.quiet?.includes(local.id))) return true;
      if (!p.online || !p.directory || !p.readyPrs) continue;
      // Elect by PR since the new head can arrive before the next directory poll.
      if (this.defersTo(p, worker, key)) return true;
      if (p.prompted?.length && p.directory.threads.some(t => t.links.some(l =>
        l.pr?.head === head && prIdentity(l.ref) === key && p.prompted!.includes(l.id)))) return true;
    }
    return false;
  }

  // When an offer is irretrievably discarded, delivery can no longer be
  // confirmed. Avoid a second paid turn. Only local worker IDs survive.
  private retireOffers(items: PrNewsItem[] = []) {
    for (const item of items) if (item.reminder) this.store.setSetting(item.reminder, item.thread);
  }

  pendingReady(receipt: string) {
    // The report may have reached its watcher just before a disconnect.
    return Object.values(this.data.prNews ?? {}).some(items => items.some(i => i.reminder === receipt));
  }

  // A fresh offer is valid only during synchronous report delivery. If the
  // report queues, leave the decision to the worker’s next fresh observation.
  private offer?: { watcher: string; thread: string; confirm(): void };

  readyConfirmation(watcher: string, id: string, ref: string, head: string) {
    const offer = this.offer;
    if (!offer || offer.watcher !== watcher || offer.thread !== id) return;
    const w = this.pairedWatch(watcher, id);
    const p = w && this.peers.get(w.device);
    if (!p || !this.agentReady(p) || (w.verbosePr && w.verbosePr !== ref) ||
        (!w.events.includes("pr-ci") && !this.coordinates(w, ref))) return;
    const receipt = this.backend.missingReadyDecision(ref, head);
    if (!receipt) return;
    const t = p.directory!.threads.find(t => t.id === id);
    if (t && t.settledAt === null && t.snoozedUntil === null && t.links.some(l => l.ref === ref && l.pr?.head === head &&
        l.pr.checks === "passing" && !l.pr.running && !l.pr.failed.length &&
        l.role === "implementing" && l.state === "open" && !l.conflictResolution?.paused)) return () => {
      this.store.setSetting(receipt, id);
      offer.confirm();
    };
  }

  private coordinates(w: PairedWatch, ref: string) {
    return w.events.includes("pr") && w.events.includes("finished") &&
      (!w.follow || prIdentity(w.follow.ref) === prIdentity(ref));
  }

  /** Resolve prerequisites once per tool call, only if it includes a stack.
   * Workers hidden from peers still count here. Only control peers can supply a base to an agent. */
  stackBlocker() {
    let ready: ReturnType<Desktops["readyHomes"]> | undefined;
    return (key: string, below: number) => {
      ready ??= this.readyHomes([...this.peers.values()].filter(p => this.agentReady(p)), this.backend.pollThreads());
      const base = key.replace(/\d+$/, String(below));
      if (ready.stack.has(base)) return null;
      // Never quote a different worker's note or disclose a peer's unlisted PR details.
      const link = !ready.homes.get(base) && ready.local.latest.get(base);
      const reason = link && prBlocker(link);
      return `waiting for #${below} below it to be ready${reason ? ` (${reason})` : ""}`;
    };
  }

  /** Agent callers get references on control links only, never human dismissal tokens. */
  linkedConflictCandidates() {
    const { homes, stack } = this.readyHomes([...this.peers.values()].filter((p) => p.online && p.directory?.control));
    return [...stack].flatMap(([key, row]) => {
      const home = homes.get(key);
      if (!home?.directory?.dashboard || row.snoozed) return [];
      const workers = openReviews(home.directory.threads).get(key);
      return workers ? [latestLink(workers)] : [];
    });
  }

  pairedDashboard(closed: boolean) {
    return [...this.peers.values()]
      .filter((p) => this.agentReady(p))
      .flatMap((p) => {
        const snapshot = p.directory?.dashboard?.snapshot;
        if (!snapshot) return [];
        return (closed ? snapshot.closed : snapshot.items).map((i) => ({
          device: desktopName(p),
          threadId: i.threadId,
          kind: i.body.kind,
          state: i.state,
          ...(i.pr && { pr: i.pr }),
          ...(i.body.kind === "ready"
            ? { notReady: i.body.notReady, reviewedHead: i.body.reviewedHead }
            : i.body.kind === "question"
              ? { question: i.body.question, decidedForNow: !!i.body.decided }
              : { title: i.body.title }),
        }));
      });
  }

  pairedReady(elsewhere?: Set<string>) {
    const peers = [...this.peers.values()].filter(p => this.agentReady(p));
    const { homes, stack } = this.readyHomes(peers);
    for (const [key, home] of homes) if (home) elsewhere?.add(key);
    return [...stack].flatMap(([key, row]) => {
      const home = homes.get(key);
      return home && !row.snoozed ? [{ pr: row.ref, threadId: row.threadId, device: desktopName(home) }] : [];
    });
  }

  /** Ordinary threads on online paired desktops that agents can reach, with their desktop's name. */
  pairedThreads() {
    return [...this.peers.values()].filter(p => this.agentReady(p)).flatMap(p => p.directory!.threads.filter(isOrdinary).map(t => ({
      thread: t, device: desktopName(p), deviceId: p.device,
      project: p.directory!.projects.find(project => project.id === t.projectId),
    })));
  }
  /**
   * The paired desktop holding a thread this Mac doesn't, if one lists it. Throws when that desktop
   * can't take an agent's request now, so nothing falls back to this Mac.
   */
  pairedTarget(id: string): PairedTarget | undefined {
    if (this.backend.ownsThread(id)) return undefined;
    for (const p of this.peers.values()) {
      const thread = p.directory?.threads.find(t => t.id === id);
      if (!thread || !isOrdinary(thread)) continue;
      requireThat(this.enabled() && p.online, `That thread is on ${desktopName(p)}, which is offline. Try again once it reconnects.`);
      requireThat(this.agentReady(p),
        `That thread is on ${desktopName(p)}, which runs an older Nimis or shares view only. Update Nimis there to reach its threads from agents.`);
      return { p, thread, device: desktopName(p) };
    }
    return undefined;
  }
  /** The paired desktop listing a thread this Mac doesn't have, by name, even while it can't be reached. */
  threadDevice(id: string): string | undefined {
    if (this.store.hasThread(id)) return undefined;
    const p = [...this.peers.values()].find(p => p.directory?.threads.some(t => t.id === id && isOrdinary(t)));
    return p && desktopName(p);
  }
  /** Whether the paired desktop lets threads steer its assistants. Older ones refuse it. */
  steersAssistants(target: PairedTarget): boolean {
    return target.p.features.includes(STEER_ASSISTANT_FEATURE);
  }
  /** Sends an agent's request to the paired desktop holding the target. */
  async agent(self: string, target: PairedTarget, request: AgentCall): Promise<AgentReply> {
    const sender = this.sender(self, target.p);
    if (request.kind === "interrupt" && request.turnOnly)
      requireThat(target.p.features.includes(TURN_ONLY_FEATURE), this.olderOwner(target, "stop just the turn. Stop and pause is still available"));
    if (request.kind === "read" && !request.compact && target.p.features.includes(LEAD_FEATURE))
      request = { ...request, reviewTurn: this.backend.reviewTurn(self) };
    // As locally, a thread isn't told about a stop it made itself. Marked first, since the stop
    // can show in a poll before the reply arrives.
    const stopping = request.kind === "interrupt" ? this.pairedWatch(self, target.thread.id) : undefined;
    const earlier = stopping?.stoppedByWatcher;
    if (stopping) stopping.stoppedByWatcher = true;
    // The watch may have been replaced meanwhile, or a poll may have seen the stop already.
    const mark = (stop: PairedWatch["stoppedByWatcher"]) => {
      const watch = stopping && this.pairedWatch(self, target.thread.id);
      if (watch?.stoppedByWatcher !== true) return;
      if (stop === undefined) delete watch.stoppedByWatcher;
      else watch.stoppedByWatcher = stop;
    };
    try {
      const reply = await this.ask(sender, target.p, { ...request, id: target.thread.id });
      if (reply.thread && upgradeRemoteThread(reply.thread)) reply.thread.legacyPermissions = true;
      // This request stopped nothing. One before it still may have.
      if (reply.stopped === false) mark(typeof earlier === "number" ? earlier : undefined);
      else if (reply.inputs?.latest !== undefined) mark(reply.inputs.latest);
      return reply;
    } catch (error) {
      // Even if it may have got there: hearing of its own stop costs a thread less than missing a turn's end.
      mark(earlier);
      throw error;
    } finally {
      if (stopping) this.save();
    }
  }
  /** Tells the lead once for each reason an operation is blocked: nothing else reports a blocked assignment. */
  private tellBlocked(j: Job, c: Command): void {
    const block = c.operation + "/" + j.error;
    if (j.toldBlocked === block || j.humanStop) return;
    // @prompt Blocked desktop operation
    const text = "Paired desktop assignment " + j.id + " is blocked: " + j.error + " Check desktop_work.";
    // @endprompt
    if (this.backend.desktopReport(j.owner, text)) j.toldBlocked = block;
  }
  /** Who sends an agent's request to `p`, if it can. */
  private sender(self: string, p: Peer) {
    const caller = this.backend.getThread(self);
    requireThat(caller, "Thread unavailable.");
    this.check(p);
    return { thread: self, permissionMode: caller.permissionMode };
  }
  /** Sends `request` to `p`. A request that changes something and may have arrived is never retried blindly. */
  private async ask(sender: ReturnType<Desktops["sender"]>, p: Peer, request: (AgentCall & { id: string }) | CreateCall | AddProjectCall | ScheduleCall, readOnly = false): Promise<AgentReply> {
    // Read first, as the directory can change meanwhile.
    const toAssistant = request.kind === "send" && p.directory?.threads.find(t => t.id === request.id)?.assistant;
    try {
      return await this.send(p, "human", { op: "agent", device: p.device, boot: this.boot, request: { ...request, sender } });
    } catch (error) {
      // A lost reply can follow delivery. Never invite a blind repeat.
      // A connection already open can lose its route too, after delivering.
      const syscall = error instanceof Error ? ((error.cause ?? error) as NodeJS.ErrnoException).syscall : undefined;
      if (toAssistant && beforeDelivery(error) && syscall !== "read" && syscall !== "write")
        throw new Error("Not sent. " + message(error).replace(/\.?$/, ".") + " You can send it again.");
      const cannotLand = (request.kind === "answer" && (request.lengthError || request.circle || beforeDelivery(error)))
        || (request.kind === "interrupt" && beforeDelivery(error));
      if (!readOnly && !READ_KINDS.includes(request.kind) && !(error instanceof PeerRefusal) && !cannotLand) {
        if (request.kind === "addProject") throw new UnknownOutcome(message(error) + " The outcome is unknown. Call add_project again: it never adds or clones a project twice.");
        // An assistant's messages don't show here, so there's nothing to check.
        if (toAssistant) throw new UnknownOutcome(message(error) + " The outcome is unknown, and get_thread can't show an assistant's messages from here. Don't send it again unless the user asks.");
        throw new UnknownOutcome(message(error) + ` The outcome is unknown: check ${OUTCOME_CHECKS[request.kind] ?? "get_thread"} before trying again.`);
      }
      throw error;
    }
  }
  /** add_project on `p`, once this Mac has checked the caller (see add_project in mcp.ts). `cloning` while a clone there is still going. */
  async addProjectPaired(self: string, p: Peer, source: AddProjectCall["source"]) {
    const added = (await this.ask(this.sender(self, p), p, { kind: "addProject", source, userRequested: true })).result as Awaited<ReturnType<typeof addProject>>;
    return "cloning" in added ? added : { ...added, device: desktopName(p) };
  }
  /**
   * The paired desktop an agent named for create_thread, add_project or a schedule, by its name or ID as list_threads shows
   * it. Throws when it can't take an agent's request now, so nothing falls back to this Mac.
   */
  pairedDesktop(name: string, use: "create" | "project" | "schedule"): Peer {
    const [feature, action] = { create: [CREATE_FEATURE, "start threads on it from agents"], project: [PROJECT_FEATURE, "add projects on it from agents"],
      schedule: [SCHEDULE_FEATURE, "use schedules"] }[use];
    const wanted = name.trim().toLowerCase();
    const peers = [...this.peers.values()];
    const exact = peers.filter(p => p.device.toLowerCase() === wanted || desktopName(p).toLowerCase() === wanted);
    const matches = exact.length || !wanted ? exact : peers.filter(p => p.name?.trim().toLowerCase() === wanted);
    requireThat(matches.length, `No paired desktop is "${name}". list_threads shows them by device.`);
    requireThat(matches.length === 1, `Several paired desktops are named "${name}". Use the device list_threads shows.`);
    const [p] = matches;
    requireThat(this.enabled() && p.online, `${desktopName(p)} is offline. Try again once it reconnects.`);
    requireThat(this.agentReady(p) && p.features.includes(feature),
      `${desktopName(p)} runs an older Nimis or shares view only. Update Nimis there to ${action}.`);
    return p;
  }
  // Polls and tool replies can arrive out of order. The destination orders snapshots per boot.
  private scheduleSequence = 0;
  private scheduleOwners(p: Peer) {
    return { boot: this.boot, sequence: ++this.scheduleSequence,
      ...this.backend.scheduleTools.pairedOwners(`paired:${this.trustId(p)}:`) };
  }

  private rememberSchedules(p: Peer, value: unknown) {
    if (!value || this.peers.get(p.device) !== p) return;
    const owners = z.object({ boot: uuid, sequence: z.number().int(), active: z.array(uuid), needed: z.array(uuid) }).safeParse(value);
    if (!owners.success) return;
    const { boot, sequence, ...dependencies } = owners.data;
    if ((p.boot && boot !== p.boot) || (p.scheduleSnapshot?.boot === boot && sequence <= p.scheduleSnapshot.sequence)) return;
    p.scheduleSnapshot = { boot, sequence };
    const previous = this.data.schedules?.[p.device];
    if (!previous && !owners.data.active.length && !owners.data.needed.length) return;
    if (JSON.stringify(previous) === JSON.stringify(dependencies)) return;
    (this.data.schedules ??= {})[p.device] = dependencies;
    this.save();
  }

  scheduleDependsOn(id: string, kind: "active" | "needed") {
    return Object.values(this.data.schedules ?? {}).some(s => s[kind].includes(id));
  }

  async scheduleCall(self: string, p: Peer, tool: string, args: Record<string, unknown>, readOnly: boolean) {
    requireThat(p.features.includes(SCHEDULE_FEATURE), "Update Nimis on that desktop to use schedules.");
    const input = args.input as { primaryId?: string; when: { kind: string } } | undefined;
    if (tool === "create_schedule" && (input?.primaryId || input?.when.kind !== "idle"))
      requireThat(p.host?.control, "Delegated schedules require control sharing in both directions.");
    const status = this.backend.scheduleTools.creatorStatus(self);
    if ("error" in status) throw new Error(status.error);
    requireThat(Buffer.byteLength(JSON.stringify(args)) <= MAX_REQUEST_BYTES, "Schedule request too long.");
    const reply = await this.ask(this.sender(self, p), p, { kind: "schedule", tool, args, inbound: status.inbound, followUpError: status.followUpError }, readOnly);
    this.rememberSchedules(p, reply.schedules);
    if (tool === "create_schedule" && this.scheduleDependsOn(self, "active")) this.backend.delegated(self);
    return { ...reply.result as object, device: desktopName(p) };
  }

  // The trust ID changes on relink. A missing pairing is permanent, a failed round trip is not.
  scheduleLinked(trust: string) {
    return !!this.byTrust(trust)?.host?.control && !!this.enabled();
  }

  async scheduleCreator(trust: string, thread: string, action?: "write" | "run") {
    const p = this.byTrust(trust);
    if (!p || !p.host?.control) return { revoked: true, error: "Schedule creator no longer linked with control." };
    if (!this.agentReady(p) || !p.features.includes(SCHEDULE_FEATURE)) return;
    try {
      const status = await this.send(p, "human", { op: "scheduleCreator", device: p.device, thread, action });
      if (status?.waiting === true) return;
      if (this.byTrust(trust) === p && this.scheduleLinked(trust))
        return z.union([z.object({ error: z.string() }), z.object({ permissionMode: z.enum(PERMISSION_VALUES), inbound: z.boolean().optional(), followUpError: z.string().optional() })]).parse(status);
    } catch { /* Leave the due time intact until the creator can be reached. */ }
  }

  /**
   * The project on `p` that create_thread starts a thread in by default: the one named as the
   * caller's own, by its ID there. When both have a GitHub repository, it must be the same one.
   * Several of that name, or another repository, are refused, naming them. None goes by the name, for
   * `p` to refuse as it would any project it doesn't have.
   */
  pairedDefaultProject(p: Peer, own: { name: string; githubRepo?: string | null }) {
    const repo = own.githubRepo?.toLowerCase();
    const sameRepo = (q: { githubRepo?: string | null }) => !!repo && q.githubRepo?.toLowerCase() === repo;
    const named = p.projects.filter(q => q.name.trim().toLowerCase() === own.name.trim().toLowerCase());
    // Those named so, and any for the caller's repository under another name.
    const candidates = [...named, ...p.projects.filter(q => sameRepo(q) && !named.includes(q))]
      .map(q => `"${q.name}" (${q.id}${q.githubRepo ? ", " + q.githubRepo : ""})`).join(", ");
    requireThat(named.length < 2, `Several projects on ${desktopName(p)} are named "${own.name}". Pass project with the ID of one of: ${candidates}.`);
    const [match] = named;
    if (!match) return own.name;
    requireThat(!repo || !match.githubRepo || sameRepo(match),
      `The project named "${own.name}" on ${desktopName(p)} is for ${match.githubRepo}, not ${own.githubRepo} as yours is. Pass project with the ID of one of: ${candidates}.`);
    return match.id;
  }
  /**
   * create_thread on `p`, once this Mac has checked the caller (see Backend.checkPairedCreator).
   * The thread starts as a local one would, without a parent there, and the watch is kept here.
   */
  async createPaired(self: string, p: Peer, project: string, args: CreateCall["args"], watch: string[]) {
    const sender = this.sender(self, p);
    requireThat(Buffer.byteLength(JSON.stringify({ project, args })) <= MAX_REQUEST_BYTES, "That thread's prompt and settings are too long together to send to a paired desktop.");
    let reply: AgentReply;
    try {
      reply = await this.ask(sender, p, { kind: "create", project, args });
    } catch (error) {
      // Unless it was refused, the thread may have started.
      if (!(error instanceof PeerRefusal)) this.backend.delegated(self);
      throw error;
    }
    this.backend.delegated(self);
    const created = reply.result as { id: string };
    const device = desktopName(p);
    // So get_thread and list_threads find it at once, from a directory fetched after it started.
    await p.refreshing?.catch(() => {});
    await this.refreshDirectory(p).catch(() => {});
    // As a local thread started for that repository, if that desktop lists it.
    if (typeof reply.repo === "string" && p.directory?.projects.some(project => project.githubRepo?.toLowerCase() === reply.repo!.toLowerCase())) this.remember(reply.repo, p.device);
    if (!watch.length) return { ...created, device };
    let note: string | undefined;
    try {
      const thread = p.directory?.threads.find(t => t.id === created.id) ?? { id: created.id } as Thread;
      await this.watchPaired(self, { p, thread, device }, watch, { seen: FROM_START });
      if (watch.some(e => e === "finished" || e === "failed" || e === "stopped")) note = PAIRED_TURN_NEWS;
    } catch (error) {
      // The thread started all the same: a retry would start another.
      note = `Not watching it: ${message(error)} Use watch_thread.`;
    }
    return { ...created, device, ...(note && { watch: note }) };
  }
  /** Whether the desktop holding `target` takes answers to its approvals and questions. */
  answers(target: PairedTarget) {
    return target.p.features.includes(ANSWER_FEATURE);
  }
  /** Whether the desktop holding `target` takes the inspection tools. */
  inspects(target: PairedTarget) {
    return target.p.features.includes(INSPECT_FEATURE);
  }
  /** An inspection tool for a paired thread (see mcpInspection.ts). */
  async inspectPaired(self: string, target: PairedTarget, tool: (typeof PAIRED_INSPECTIONS)[number], args: Record<string, unknown>) {
    requireThat(this.inspects(target), this.olderOwner(target, "inspect its threads"));
    // As locally, a caller that's gone can't inspect.
    requireThat(this.backend.getThread(self), INSPECTION_UNAVAILABLE);
    return (await this.agent(self, target, { kind: "inspect", tool, args })).result;
  }
  /** settle_thread, unsettle_thread, rename_thread, snooze_thread and unsnooze_thread for a paired thread. */
  async organize(self: string, target: PairedTarget, call: OrganizeCall) {
    requireThat(target.p.features.includes(ORGANIZE_FEATURE), this.olderOwner(target, "settle, snooze or rename its threads"));
    if (call.kind === "rename") {
      // As locally, only the trimmed title counts.
      call = { ...call, title: call.title.trim() };
      requireThat(call.title.length <= PAIRED_TEXT_MAX, "Titles sent to a paired desktop are limited to 32,000 characters.");
    }
    return (await this.agent(self, target, call)).result;
  }
  /** manage_thread for a paired thread. The desktop holding it applies its own worker model rules. */
  async managePaired(self: string, target: PairedTarget, change: Extract<AgentCall, { kind: "manage" }>["change"], userRequested: boolean) {
    requireThat(target.p.features.includes(WORKER_MODEL_FEATURE) || (userRequested && !(change.action === "model" && change.effort)),
      this.olderOwner(target, "change a thread without the user's request, or its model and effort together,"));
    requireThat(change.action !== "provider" || target.p.features.includes(PROVIDER_FEATURE), this.olderOwner(target, "switch a thread's provider"));
    return (await this.agent(self, target, { kind: "manage", change, userRequested })).result;
  }
  /** The queue tools for a paired thread, once this Mac has checked the caller (see Backend.checkControlCaller). */
  async queuePaired(self: string, target: PairedTarget, call: QueueCall) {
    requireThat(target.p.features.includes(QUEUE_FEATURE), this.olderOwner(target, call.kind === "stopTask" ? "stop its tasks" : "change its queue"));
    // edit_queued's schema has trimmed the text, as locally.
    if (call.kind === "editQueued") requireThat(call.text.length <= PAIRED_TEXT_MAX, "Messages to a paired desktop are limited to 32,000 characters.");
    return (await this.agent(self, target, call)).result;
  }
  /** snooze_thread and unsnooze_thread for a paired thread, once this Mac has checked the caller (see Backend.checkSnoozeCaller). */
  async snoozePaired(self: string, target: PairedTarget, timing: { minutes?: number; until?: number } | null, userRequested?: boolean) {
    const result = await this.organize(self, target, timing ? { kind: "snooze", ...timing, userRequested } : { kind: "unsnooze", userRequested }) as { snoozedUntil: string | null };
    // The wake time in this Mac's time zone, as for a local thread.
    return result.snoozedUntil === null ? result : { ...result, ...wakeTimes(Date.parse(result.snoozedUntil)) };
  }
  async confirmWorker(owner: string, target: PairedTarget, token: string, userRequested?: boolean) {
    requireThat(target.p.features.includes(LEAD_FEATURE), this.olderOwner(target, "complete its workers"));
    const turn = this.backend.reviewTurn(owner);
    requireThat(turn, "No current review of this completed assignment.");
    const { result } = await this.agent(owner, target, { kind: "confirm", token, turn, userRequested });
    this.backend.recordPairedReview(owner, target.thread.id, target.p.device, token, turn);
    return result as string | undefined;
  }

  private reports = new Map<string, { device: string; owner: string; id: string; report: number }>();

  async finishReview(device: string, owner: string, id: string, token: string, report: number) {
    const p = this.peers.get(device);
    if (!p || !this.agentReady(p) || !p.features.includes(LEAD_FEATURE) || !this.backend.reportCurrent(owner, report)) return;
    this.reports.set(token, { device, owner, id, report });
    try {
      await this.ask(this.sender(owner, p), p, { kind: "finish", id, token, report });
    } finally {
      this.reports.delete(token);
    }
  }

  private async checkLead(device: string, thread: string, key: string, report?: number) {
    const p = this.peers.get(device);
    if (!p?.host?.control || !this.enabled()) return;
    const result = await this.send(p, "human", { op: "lead", thread, key, report });
    if (this.peers.get(device) === p && p.host?.control && this.enabled()) return result;
  }

  async reviewActive(device: string, thread: string, key: string, owner: string, turn: string) {
    const p = this.peers.get(device);
    if (!p?.host?.control) return false;
    try {
      return await this.send(p, "human", { op: "lead", thread, key, review: { owner, turn } }) !== false;
    } catch {
      return true;
    }
  }

  async checkReport(device: string, thread: string, key: string, report: number) {
    return z.enum(PERMISSION_VALUES).nullish().parse(await this.checkLead(device, thread, key, report));
  }

  async checkFollow(device: string, thread: string, key: string) {
    try {
      const reply = await this.checkLead(device, thread, key);
      if (reply === "pending") return;
      if (reply === "revoked") return "revoked" as const;
      return z.object({ permissionMode: z.enum(PERMISSION_VALUES), blocked: z.boolean(), asleep: z.boolean() })
        .nullish().parse(reply);
    } catch {
      // No current grant while offline. Try again on the next fresh GitHub observation.
      return undefined;
    }
  }

  otherPairedWatcher(id: string, owner: string, device: string | undefined, parent: { device: string; owner: string } | null, reviews: string[] = []) {
    return Object.entries(this.data.prWatches ?? {}).some(([peer, watches]) => watches.some(w =>
      w.thread === id && (watchesReview(w, reviews)
        || (!(peer === device && w.watcher === owner) && !(peer === parent?.device && w.watcher === parent.owner)))));
  }

  pairedFollows(owner: string) {
    return (this.data.pairedWatches ?? []).flatMap(w => w.watcher === owner && w.follow
      ? [{ thread: w.thread, ref: w.follow.ref }] : []);
  }

  cancelFollows(owner: string, matches = (_id: string, _ref: string) => true, hold?: (ref: string) => "direct" | "indirect" | undefined) {
    const changed = new Set<string>();
    for (const w of this.data.pairedWatches ?? []) {
      if (w.watcher !== owner || !w.follow || !matches(w.thread, w.follow.ref)) continue;
      // Only an explicit Hold pauses separate conflict automation on this PR.
      const source = hold?.(w.follow.ref);
      if (source) w.hold = { key: w.follow.key, source };
      delete w.follow;
      changed.add(w.device);
    }
    if (changed.size) this.save();
    for (const device of changed) {
      const p = this.peers.get(device);
      if (p) void this.restatePr(p).catch(() => {});
    }
  }

  /** Replaces the watches, telling the window which watchers' changed. The caller saves. */
  private setPairedWatches(next: PairedWatch[]) {
    const previous = this.data.pairedWatches ?? [];
    this.data.pairedWatches = next;
    const changed = [...previous.filter(w => !next.includes(w)), ...next.filter(w => !previous.includes(w))];
    for (const watcher of new Set(changed.map(w => w.watcher))) this.backend.trackingChanged(watcher);
  }
  private pairedWatch(watcher: string, thread: string) {
    return this.data.pairedWatches?.find(w => w.watcher === watcher && w.thread === thread);
  }
  private olderOwner(target: PairedTarget, action = "answer its approvals and questions") {
    return `That thread is on ${target.device}, which runs an older Nimis. Update Nimis there to ${action} from agents.`;
  }
  /** This Mac's side of answering a paired thread's request: the caller's own state and watch. */
  private callerBlocked(self: string, thread: string, userRequested = false) {
    return this.backend.callerAnswerBlocked(self, userRequested || !!this.pairedWatch(self, thread)?.events.includes("needs-input"));
  }
  /**
   * get_thread's waitingFor for a paired thread, completed with this Mac's side in the same order
   * as locally: what blocks any watcher, then the caller, then what only the user may allow.
   */
  pairedWaitingFor(self: string, target: PairedTarget, thread: { id: string; waitingFor?: PairedWaiting[] }, reasons: boolean) {
    if (!thread.waitingFor) return thread;
    // An older owner already says no to everything.
    if (!reasons) return { ...thread, waitingFor: thread.waitingFor.map(item => ({ ...item, whyNot: this.olderOwner(target) })) };
    const caller = this.callerBlocked(self, thread.id);
    const waitingFor = thread.waitingFor.flatMap(({ blocked, userOnly, ...rest }) => {
      // As locally, only forms the caller can answer are listed.
      if (rest.form) return caller ? [] : [{ ...rest, canAllow: true }];
      const whyNot = blocked ?? caller ?? userOnly;
      return [{ ...rest, canAllow: !whyNot, ...(whyNot && { whyNot }) }];
    });
    const { waitingFor: _, ...rest } = thread;
    return waitingFor.length ? { ...rest, waitingFor } : rest;
  }
  /** Continue across desktop boundaries, checking local paths each time we come back here. */
  async watchCircle(watcher: string, exits: string[]) {
    // The assistant can never be a watch target, so no path leads back to it.
    if (this.backend.getThread(watcher)?.assistant) return false;
    const next = new Set(exits);
    for (const id of next) {
      if (id === watcher) return true;
      if (this.backend.ownsThread(id)) {
        const paths = this.backend.watchPaths(id);
        if (paths.local.has(watcher)) return true;
        for (const exit of paths.exits) next.add(exit);
      } else {
        const target = this.pairedTarget(id);
        // Saved watches can be available before the first directory refresh after restart.
        requireThat(target, "Can't check for circular watches yet. Retry after paired desktops refresh.");
        if (!target.p.features.includes(WATCH_PATHS_FEATURE)) continue;
        const read = await this.agent(watcher, target, { kind: "read", compact: true, paths: true });
        for (const exit of read.exits ?? []) next.add(exit);
      }
    }
    return false;
  }
  /** answer_approval and answer_question for a paired thread. */
  async answer(self: string, target: PairedTarget, request: Extract<AgentCall, { kind: "answer" }>, signal?: AbortSignal) {
    requireThat(this.answers(target), this.olderOwner(target));
    const long = [request.message ?? "", ...Object.entries(request.answers ?? {}).flat()].some(text => text.length > PAIRED_TEXT_MAX);
    // Send only a refusal marker for oversized text. The owner checks the pending request and
    // permissions first. Older owners reject unknown fields, so this can never settle a request.
    const lengthError = long ? "each" : Buffer.byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES ? "total" : undefined;
    if (lengthError) {
      requireThat(target.p.features.includes(WATCH_PATHS_FEATURE), ANSWER_LENGTH_ERRORS[lengthError]);
      request = { ...request, message: undefined, answers: request.answers && {}, lengthError };
      requireThat(Buffer.byteLength(JSON.stringify(request)) <= MAX_REQUEST_BYTES, ANSWER_LENGTH_ERRORS.total);
    }
    // Sent along, so the owning Mac reports its own refusals first, as for a local caller.
    let callerBlocked = this.callerBlocked(self, target.thread.id, request.userRequested) ?? undefined;
    const previous = this.pairedWatch(self, target.thread.id);
    if (request.userRequested && !previous && !callerBlocked && !lengthError && !target.thread.assistant) {
      if (await this.watchCircle(self, [target.thread.id])) request = { ...request, circle: true };
      signal?.throwIfAborted();
      callerBlocked = this.callerBlocked(self, target.thread.id, true) ?? undefined;
    }
    // As locally, a user-requested answer the owner accepted sets up the watch answering requires.
    // Never on the assistant conversation, which the owner always refuses. A reply from a desktop
    // unpaired meanwhile is refused (see agent), so only a failure can come from one.
    const watches = request.userRequested && !callerBlocked && !target.thread.assistant && !lengthError && !request.circle;
    let reply: AgentReply;
    try {
      reply = await this.agent(self, target, { ...request, ...(callerBlocked && { callerBlocked }) });
    } catch (error) {
      // Keep the watch only when delivery was possible and the reply may have been lost.
      if (watches && error instanceof UnknownOutcome && this.peers.get(target.p.device) === target.p) this.watchAnswered(self, target);
      throw error;
    }
    if (watches) this.watchAnswered(self, target, reply.asked ?? request.approvalId);
    return reply.result;
  }
  /**
   * As locally, a user-requested answer sets up the needs-input watch answering requires, once it
   * landed. The requests pending when it was answered (`known`, when the reply came back) are old
   * news, as they are for a local watch set up then; one raised later still is news. An older owning
   * Mac names only the request answered, which joins those the watch already knows.
   */
  private watchAnswered(watcher: string, target: PairedTarget, known?: string[] | string) {
    const current = this.pairedWatch(watcher, target.thread.id);
    if (current?.events.includes("needs-input")) return;
    this.putPairedWatch(watcher, target, [...current?.events ?? [], "needs-input"]);
    if (target.p.features.includes(LEAD_FEATURE)) void this.restatePr(target.p).catch(() => {});
    if (!known) return;
    const watch = this.pairedWatch(watcher, target.thread.id)!;
    // Not what a poll passed over meanwhile, while the watch didn't include needs-input yet.
    watch.asked = typeof known === "string" ? [...new Set([...watch.asked ?? [], known])].sort() : [...new Set(known)].sort();
    this.answered.set(watcher + "/" + target.thread.id, ++this.ticks);
    this.save();
  }
  /**
   * Adds or replaces `watcher`'s watch of `target`. Replacing one keeps what it has reported, so
   * re-arming can't reset the loop guard. A new one starts from the listed state, which is old news,
   * and from `input` (see pairedWatchNews); without it the guard starts empty, which can cost one
   * extra report but never hides a turn.
   */
  private putPairedWatch(watcher: string, target: PairedTarget, events: string[], input?: number, seen?: string, verbosePr?: string | null, prKey?: string, follow?: PairedWatch["follow"]) {
    const previous = this.pairedWatch(watcher, target.thread.id);
    // A new watch starts from the requests pending now, which are old news, or from none when it watches from the start.
    const watch: PairedWatch = previous ? { ...previous, events, ...(seen && { seen }) } : { watcher, device: target.p.device, thread: target.thread.id, events,
      seen: seen ?? pairedNews(target.thread, target.p.directory?.tasks[target.thread.id])?.stamp, input,
      asked: seen === FROM_START || !target.p.directory ? [] : pendingInput(target.p.directory, target.thread.id) };
    // null clears it, as a replaced local watch does; undefined keeps it (see watchAnswered).
    if (verbosePr !== undefined) {
      watch.follow = follow;
      delete watch.hold;
      if (verbosePr === null) delete watch.verbosePr;
      else watch.verbosePr = verbosePr;
    }
    if (prKey) {
      if (watch.prKey !== prKey) delete watch.reopened;
      watch.prKey = prKey;
    }
    this.setPairedWatches([...(this.data.pairedWatches ?? []).filter(w => w !== previous), watch]);
    this.save();
  }
  async watchPaired(watcher: string, target: PairedTarget, events: string[], options: { verbosePr?: string; seen?: typeof FROM_START; followPr?: string; continueOnPass?: boolean; userRequested?: boolean; maxTurns?: number } = {}, signal?: AbortSignal) {
    const { verbosePr, seen, followPr, continueOnPass, userRequested, maxTurns } = options;
    if (continueOnPass && followPr === undefined) throw new Error("Choose followPr first.");
    if (followPr !== undefined) requireThat(target.p.features.includes(LEAD_FEATURE), this.olderOwner(target, "follow its PRs"));
    requireThat(this.backend.getThread(watcher), "Thread unavailable.");
    requireThat(!target.thread.assistant, ASSISTANT_UNWATCHED);
    const recheck = followPr === undefined ? undefined : this.backend.turnGuard(watcher, signal);
    recheck?.();
    const pr = [...new Set(events.filter(isPrEvent))];
    const previous = this.pairedWatch(watcher, target.thread.id);
    const hadPr = !!previous?.events.some(isPrEvent);
    if (pr.length || verbosePr !== undefined) requireThat(target.p.features.includes(PR_FEATURE), this.olderOwner(target, "watch its PRs"));
    let input: number | undefined;
    if (!previous && !seen) {
      const read = await this.agent(watcher, target, { kind: "read", compact: true, inputs: true,
        ...(!this.backend.getThread(watcher)?.assistant && target.p.features.includes(WATCH_PATHS_FEATURE) && { paths: true }) });
      if (await this.watchCircle(watcher, read.exits ?? [])) throw new Error(WATCH_CIRCLE);
      // The original peer may have been unlinked while checking another Mac.
      this.check(target.p);
      // Only from the same state as the listed row.
      if (read.thread?.status === target.thread.status && !isBusy(target.thread.status)) input = read.inputs?.latest;
    }
    const lost = `${target.device} no longer shares control. Watch it again once it does.`;
    // Updated owners must acknowledge even turn-only watches before completion can race them.
    if (!pr.length && verbosePr === undefined && followPr === undefined && !target.p.features.includes(LEAD_FEATURE)) {
      requireThat(target.p.peerSharing === "control", lost);
      this.putPairedWatch(watcher, target, events, input, seen, null);
      // The owning Mac stops keeping PR news for it at once.
      if (hadPr) await this.restatePr(target.p).catch(() => {});
      return;
    }
    // The owning Mac finds PR news, and checks the watch against its links as a local watch is
    // checked. A watch that keeps PR events keeps its news; one that starts them starts afresh.
    recheck?.();
    const follow = followPr === undefined ? undefined : followRequest.parse({ followPr, maxTurns, continueOnPass, userRequested, events,
      ...this.backend.pairedInput(watcher, target.p.device, target.thread.id),
      permissionMode: this.backend.checkFollowLead(watcher, target.thread.id, followPr) });
    const grant = follow && { key: randomUUID(), ref: follow.followPr };
    const check: PrWatchRequest = { ...(hadPr && previous?.reopened && target.p.features.includes(LEAD_FEATURE) && { reopened: true }), followKey: grant?.key, watcher, thread: target.thread.id, key: hadPr && previous!.prKey ? previous!.prKey : randomUUID(), events: pr, ...(verbosePr !== undefined && { verbosePr }) };
    if (target.p.readyPrs && !grant && events.includes("finished") && events.includes("pr")) check.readiness = "lead";
    let committed = false;
    if (grant) this.registering.add(grant.key);
    const reply = await this.restatePr(target.p, { check, follow, recheck, commit: verbose => {
      recheck?.();
      // Not over an unwatch or another change made meanwhile, nor once the owning Mac stopped sharing control.
      if (this.pairedWatch(watcher, target.thread.id) !== previous || target.p.peerSharing !== "control") return;
      if (follow) this.backend.checkFollowLead(watcher, target.thread.id, follow.followPr);
      this.putPairedWatch(watcher, target, events, input, seen, verbose ?? null, check.key, grant);
      committed = true;
    } }).finally(() => { if (grant) this.registering.delete(grant.key); });
    requireThat(reply, `That thread is on ${target.device}, which is offline. Try again once it reconnects.`);
    if (reply.error) throw new Error(reply.error);
    requireThat(committed || target.p.peerSharing === "control", lost);
    requireThat(committed, "The watch changed meanwhile. Check current_thread.");
    return reply.tookOver;
  }
  unwatchPaired(watcher: string, id: string) {
    const watches = this.data.pairedWatches ?? [];
    const removed = watches.find(w => w.watcher === watcher && w.thread === id);
    if (!removed) return false;
    this.setPairedWatches(watches.filter(w => w !== removed));
    this.save();
    const p = this.peers.get(removed.device);
    if (p && (removed.events.some(isPrEvent) || p.features.includes(LEAD_FEATURE))) void this.restatePr(p).catch(() => {});
    return true;
  }
  reopenPrWatches(watcher: string) {
    const changed = new Set<string>();
    for (const w of this.data.pairedWatches ?? []) {
      if (w.watcher !== watcher || !w.events.some(isPrEvent)) continue;
      w.prKey = randomUUID();
      w.reopened = true;
      changed.add(w.device);
    }
    if (changed.size) this.save();
    for (const device of changed) {
      const p = this.peers.get(device);
      if (p) void this.restatePr(p).catch(() => {});
    }
  }

  pairedWatching(watcher: string) {
    return (this.data.pairedWatches ?? []).filter(w => w.watcher === watcher)
      .map(({ thread, device, events }) => ({ threadId: thread, device: desktopName({ device, name: this.peers.get(device)?.name }), events }));
  }
  /**
   * Ends this Mac's watches of `p`'s threads, telling each watcher why. With `once`, each ends only once
   * its watcher took the note (not while snoozed, say), as an unreachable thread's watch does, and the
   * rest are tried again on the next poll.
   */
  private endPairedWatches(p: Peer, why: string, once = false) {
    const watches = this.data.pairedWatches?.filter(w => w.device === p.device);
    if (!watches?.length) return;
    const ended = new Set<PairedWatch>();
    for (const w of watches) {
      // @prompt Paired watch removed
      const text = "Stopped watching thread " + w.thread + ": " + desktopName(p) + " " + why;
      // @endprompt
      if (this.backend.pairedWatchNote(w.watcher, text) || !once) ended.add(w);
    }
    if (!ended.size) return;
    this.setPairedWatches(this.data.pairedWatches!.filter(w => !ended.has(w)));
    this.save();
  }
  private async pairedWatchNews(p: Peer) {
    const watches = this.data.pairedWatches?.filter(w => w.device === p.device);
    // Older desktops keep their watches without news until they can be read.
    if (!watches?.length || !this.agentReady(p)) return;
    const current = (w: PairedWatch) => this.data.pairedWatches?.includes(w);
    let changed = false;
    const drop = (w: PairedWatch) => {
      this.setPairedWatches(this.data.pairedWatches!.filter(other => other !== w));
      changed = true;
    };
    for (const w of watches) {
      if (!current(w)) continue;
      if (!this.backend.getThread(w.watcher)) {
        drop(w);
        continue;
      }
      const thread = p.directory!.threads.find(t => t.id === w.thread);
      if (!thread || !isOrdinary(thread)) {
        // Deleted, hidden, or no longer shared.
        // @prompt Paired watch ended
        const text = "Watched thread " + w.thread + " on " + desktopName(p) + " is no longer reachable. Stopped watching it.";
        // @endprompt
        if (this.backend.pairedWatchNote(w.watcher, text)) drop(w);
        continue;
      }
      // As locally, each new approval, question or form is news, even within one waiting stretch.
      // A directory requested before an answer set what the watch knows is older than that.
      const key = w.watcher + "/" + w.thread;
      const answeredAt = this.answered.get(key);
      const stale = answeredAt !== undefined && (p.directoryAt ?? 0) <= answeredAt;
      const asked = stale ? w.asked : pendingInput(p.directory!, thread.id);
      if (!stale) this.answered.delete(key);
      const fresh = w.asked ? asked!.filter(id => !w.asked!.includes(id)) : [];
      if (fresh.length && w.events.includes("needs-input")) {
        // @prompt Paired needs-input news
        const text = "Watched thread " + w.thread + " on " + desktopName(p) + " needs input. Check get_thread.";
        // @endprompt
        if (!this.backend.pairedWatchNote(w.watcher, text)) continue;
      }
      if (JSON.stringify(asked) !== JSON.stringify(w.asked)) {
        w.asked = asked;
        changed = true;
      }
      const news = pairedNews(thread, p.directory!.tasks[thread.id]);
      if (!news && thread.status === "idle" && typeof w.stoppedByWatcher === "number") {
        // The stopped turn is over and background work carries on. As locally, its end is news.
        delete w.stoppedByWatcher;
        changed = true;
      }
      if (!news || news.stamp === w.seen) continue;
      const state = this.backend.pairedWatcher(w.watcher);
      if (state === "hold") continue;
      const stop = news.event === "finished" ? w.stoppedByWatcher : undefined;
      const selfStop = stop === true;
      let wanted = state === "ready" && !selfStop && (w.events.includes(news.event) || (news.event === "finished" && w.events.includes("stopped")));
      let input = w.input;
      if (wanted) {
        let read;
        try {
          read = await this.agent(w.watcher, { p, thread, device: desktopName(p) }, { kind: "read", compact: true, inputs: true });
        } catch {
          continue;
        }
        // Read again on the next poll if the thread moved on meanwhile.
        if (!current(w) || read.thread?.status !== thread.status) continue;
        input = read.inputs?.latest;
        // Given anything since the watcher stopped it, this is the end of a later turn.
        wanted = (stop === undefined || read.inputs?.latest !== stop) && reportsTurn(read.inputs, w.input) && !(w.follow && read.inputs?.routine === w.follow.key
          && w.verbosePr?.toLowerCase() !== w.follow.ref.toLowerCase());
      }
      // @prompt Paired watch news
      const text = "Watched thread " + w.thread + " on " + desktopName(p) + " " +
        (news.event === "finished" ? "finished or was stopped" : "failed") + ". Check get_thread.";
      // @endprompt
      if (wanted && !this.backend.pairedWatchNote(w.watcher, text)) continue;
      w.seen = news.stamp;
      if (wanted) w.input = input;
      delete w.stoppedByWatcher;
      changed = true;
    }
    if (changed) this.save();
  }
  /**
   * Restates this Mac's PR watches of `p`'s threads, so `p` keeps PR news for exactly those
   * (see prNewsFor), and delivers the news it kept, as local PR news is delivered. Runs one at a time
   * for each desktop, so replies and acknowledgements stay in order. `change` adds or replaces a watch
   * that `p` checks first, and is kept here only if `p` took it. Nothing when `p` can't take it now.
   */
  private restatePr(p: Peer, change?: PrWatchChange) {
    const run = () => this.exchangePr(p, change);
    const next = (this.prExchanges.get(p.device) ?? Promise.resolve()).then(run, run);
    this.prExchanges.set(p.device, next.catch(() => {}));
    return next;
  }
  private registering = new Set<string>();
  private prExchanges = new Map<string, Promise<unknown>>();
  private async exchangePr(p: Peer, change?: PrWatchChange) {
    if (this.peers.get(p.device) !== p || !this.agentReady(p) || !p.features.includes(PR_FEATURE)) return;
    change?.recheck?.();
    let watches: PrWatchRequest[] = (this.data.pairedWatches ?? [])
      .filter(w => w.device === p.device && (p.features.includes(LEAD_FEATURE) || w.events.some(isPrEvent)) && this.backend.getThread(w.watcher))
      .map(w => ({ ...(p.features.includes(LEAD_FEATURE) && { reopened: w.reopened, followKey: w.follow?.key, hold: w.hold }), watcher: w.watcher, thread: w.thread, key: w.prKey ??= randomUUID(), events: [...new Set(w.events.filter(isPrEvent))], ...(w.verbosePr && { verbosePr: w.verbosePr }) }));
    if (change) watches = [...watches.filter(w => !(w.watcher === change.check.watcher && w.thread === change.check.thread)), change.check];
    // Strict older hosts must never receive a field they don't know.
    if (p.readyPrs) {
      // Suppress paid fallback using only the watch target’s visible link
      // IDs. Never reflect its own offers or another watch's veto back.
      const quiet = new Set(this.store.dashboard.heldPrs());
      for (const item of this.store.dashboard.open()) {
        if (item.body.kind === "ready" && item.pr && this.backend.notes.activeOwner(item) &&
            item.threadId && !this.backend.desktopView.hidden(item.threadId)) quiet.add("pr:" + prIdentity(item.pr));
      }
      for (const other of this.peers.values()) {
        if (other !== p && other.online) for (const [key] of other.readyOwners ?? []) quiet.add("pr:" + key);
      }
      for (const w of watches) {
        const current = this.pairedWatch(w.watcher, w.thread);
        if (!this.backend.canRequestReady(w.watcher)) delete w.readiness;
        else if (w === change?.check) w.readiness ??= true;
        else w.readiness = current && !current.follow && current.events.includes("finished") && current.events.includes("pr") ? "lead" : true;
        const ids = p.directory!.threads.find(t => t.id === w.thread)?.links.flatMap(l => {
          if (l.kind !== "github-pr" || l.role !== "implementing") return [];
          const key = prIdentity(l.ref)!;
          const owner = this.store.getValue<string>("dismissedReady:" + key);
          return quiet.has("pr:" + key) || (owner && !this.backend.desktopView.hidden(owner)) ? [l.id] : [];
        });
        if (ids?.length) w.quiet = ids;
      }
    }
    // Once nothing is left, one last restatement ends what p kept.
    const sent = (this.data.prSent ??= {})[p.device] ??= { gen: 0, registered: false };
    if (!watches.length && !sent.registered) return;
    const gen = ++sent.gen;
    sent.registered = true;
    this.save();
    const ack = this.data.prAcks?.[p.device] ?? [];
    const readyAck = this.data.readyAcks?.[p.device];
    const reply = prNewsReply.parse(await this.send(p, "human", { op: "prNews", device: p.device, gen, ack, watches,
      ...(p.readyPrs && { readyAck }),
      ...(change && { check: { follow: change.follow, watcher: change.check.watcher, thread: change.check.thread } }) }));
    // Its restatements continue from the latest the owning Mac applied, should this Mac's count be behind.
    if (reply.applied) sent.gen = Math.max(sent.gen, reply.applied);
    // Unlinked meanwhile: nothing of it is kept.
    if (this.peers.get(p.device) !== p) return reply;
    if (change?.check.followKey && !reply.error && !reply.active?.includes(change.check.followKey))
      throw new Error("The follow-up was not assigned. Check get_thread.");
    if (change && !reply.error) change.commit(reply.verbosePr);
    if (reply.active) {
      for (const w of this.data.pairedWatches ?? []) {
        if (w.device === p.device && w.follow && !reply.active.includes(w.follow.key)) delete w.follow;
      }
    }
    const acked: number[] = [], delivered: number[] = [];
    for (const item of reply.items) {
      const w = this.pairedWatch(item.watcher, item.thread);
      // News a watch no longer wants is dropped. News a snoozed watcher can't take yet comes again.
      if (w?.device === p.device && w.prKey === item.key && w.events.includes(item.event)) {
        if (item.askReady) this.offer = { watcher: item.watcher, thread: item.thread, confirm: () => delivered.push(item.seq) };
        try {
          // Ordinary CI news is wanted anyway. A decision-only report
          // can spend a turn solely if this exact offer can be delivered.
          if (item.decisionOnly) {
            const row = parseWatchLine("- " + item.line);
            if (!row || !("rollup" in row) || row.rollup?.kind !== "ci" || !this.coordinates(w, row.rollup.ref) ||
                !this.backend.canTakeReadyNow(item.watcher, row.rollup.ref) ||
                !this.readyConfirmation(item.watcher, row.id, row.rollup.ref, row.rollup.head)) continue;
          }
          // Leave cancellations with the owner until they can go straight through. It can
          // still recheck the PR head and reruns on the next poll before acknowledgement.
          if (item.event === "pr-ci" && item.line.endsWith(" — CI rollup cancelled.") &&
              this.backend.deferPairedCancellation(item.watcher)) continue;
          if (!this.backend.pairedWatchNote(item.watcher, item.line)) continue;
        } finally { this.offer = undefined; }
      }
      acked.push(item.seq);
    }
    (this.data.prAcks ??= {})[p.device] = acked;
    (this.data.readyAcks ??= {})[p.device] = delivered;
    // A refused change can leave the owner a watch it had: restate once more even then.
    sent.registered = watches.length > 0 || acked.length > 0;
    this.save();
    return reply;
  }
  /**
   * A watcher's Mac's restated PR watches of threads here, its acknowledgement of news delivered, and
   * the news waiting for it. Restatements older than one already applied are ignored, so a late or
   * replayed request can't bring back a watch. `check` is checked as watch_thread checks a local watch.
   */
  private prNewsFor(device: string, request: z.infer<typeof prNewsRequest>) {
    const state = () => JSON.stringify([this.data.prApplied?.[device], this.data.prWatches?.[device], this.data.prNews?.[device]]);
    const before = state();
    let error: string | undefined;
    let verbosePr: string | undefined;
    let tookOver: boolean | undefined;
    const applied = this.data.prApplied?.[device] ?? 0;
    // The same restatement again (a retry) is applied again, with the same result.
    if (request.gen >= applied) {
      (this.data.prApplied ??= {})[device] = request.gen;
      const previous = this.data.prWatches?.[device] ?? [];
      const watches: RegisteredWatch[] = [];
      for (const w of request.watches) {
        const checked = request.check?.watcher === w.watcher && request.check.thread === w.thread;
        try {
          const thread = this.backend.getThread(w.thread);
          requireThat(thread && isOrdinary(thread) && !this.backend.desktopView.hidden(thread.id), `No thread has the id "${w.thread}" on that desktop.`);
          requireThat(!thread.assistant, ASSISTANT_UNWATCHED);
          // Never as one of this Mac's threads.
          requireThat(!this.backend.ownsThread(w.watcher), "Sender unavailable.");
          const old = previous.find(p => p.watcher === w.watcher && p.thread === w.thread);
          if (w.reopened && old?.events.length && w.events.length && old.key !== w.key && uuid.safeParse(w.watcher).success) {
            // Even a refused follow keeps the reopened subscription's new key.
            old.key = w.key;
            this.backend.reopenPairedWatch(thread, w.watcher);
          }
          const verbose = w.verbosePr !== undefined && checked ? this.backend.linkedPrRef(thread.id, w.verbosePr) : w.verbosePr;
          if (checked) {
            verbosePr = verbose;
            const follow = request.check?.follow;
            if (follow && request.gen === applied) {
              requireThat(previous.some(old => old.followKey === w.followKey && old.watcher === w.watcher && old.thread === w.thread),
                "The follow-up was not assigned. Check get_thread.");
              tookOver = old?.tookOver;
            } else if (follow) {
              requireThat(w.followKey && w.events.includes("pr") === follow.events.includes("pr") && uuid.safeParse(w.watcher).success);
              const stale = follow.boot !== this.boot || follow.revision !== this.inputChanges.get(thread.id);
              ({ tookOver } = this.backend.watchThread(w.watcher, thread.id, follow.events, follow, false, { device, key: w.followKey, permissionMode: follow.permissionMode, stale }));
            }
          }
          const acceptedRef = !w.followKey ? undefined : checked && request.check?.follow && request.gen > applied
            ? this.backend.prFollowUp(w.thread)?.ref
            : previous.find(old => old.thread === w.thread && old.watcher === w.watcher && old.followKey === w.followKey)?.acceptedRef;
          watches.push({ ...w, ...(acceptedRef && { acceptedRef }), ...(checked && tookOver && { tookOver }), ...(verbose !== undefined && { verbosePr: verbose }) });
        } catch (e) {
          if (!checked) continue;
          error = message(e);
          // As locally, a refused change leaves the watch as it was.
          const kept = previous.find(p => p.watcher === w.watcher && p.thread === w.thread);
          if (kept && !this.backend.desktopView.hidden(w.thread)) watches.push(kept);
        }
      }
      for (const old of previous) {
        const next = watches.find(w => w.watcher === old.watcher && w.thread === old.thread);
        const replaced = request.check?.watcher === old.watcher && request.check.thread === old.thread;
        const hold = next?.hold?.key === old.followKey ? next?.hold : undefined;
        if (!next || (old.followKey && !next.followKey && (replaced || hold)))
          this.backend.pairedWatchWithdrawn(device, old.watcher, old.thread, !next, old.acceptedRef, hold?.source === "indirect");
      }
      (this.data.prWatches ??= {})[device] = watches;
      this.backend.reconcileFollows(device, new Set(watches.flatMap(w => w.followKey ? [w.followKey] : [])));
    } else if (request.check) error = "Paired desktop busy. Try again.";
    const watches = this.data.prWatches?.[device] ?? [];
    const items: z.infer<typeof prNewsReply>["items"] = [];
    const kept = (this.data.prNews?.[device] ?? []).filter(item => {
      const w = watches.find(w => w.key === item.key && w.events.includes(item.event));
      if (request.ack.includes(item.seq)) {
        if (item.reminder && request.readyAck?.includes(item.seq)) this.store.setSetting(item.reminder, item.thread);
        return false;
      }
      if (item.replaced || !w || this.backend.desktopView.hidden(item.thread) || ("head" in item.news && w.verbosePr && w.verbosePr !== item.news.ref)) return false;
      // As locally, news waits while the watched thread is snoozed, and is rechecked before it's sent.
      if (this.backend.getThread(item.thread)?.snoozedUntil != null) return true;
      const line = this.backend.currentPrNews(item.thread, item.news);
      if (line && line !== "wait") {
        const { news } = item;
        const receipt = w.readiness && news.kind === "pr-ci" && this.backend.pairedReadyReceipt(item.thread, news.ref, news.head);
        item.reminder = receipt && (item.reminder === receipt || !this.pendingReady(receipt)) ? receipt : undefined;
        if (item.decisionOnly && (!item.reminder || !this.decisionWatcher(w, news.ref))) return false;
        items.push({ seq: item.seq, watcher: item.watcher, thread: item.thread, key: item.key, event: item.event, line,
          ...(item.reminder && { askReady: true }), decisionOnly: item.decisionOnly });
      }
      return !!line;
    });
    if (!this.data.prNews?.[device]?.length && !kept.length) {
      if (this.data.prNews) delete this.data.prNews[device];
    } else (this.data.prNews ??= {})[device] = kept;
    if (!watches.length) delete this.data.prWatches?.[device];
    if (state() !== before) this.save();
    const active = watches.flatMap(w => w.followKey && this.backend.prFollowUp(w.thread)?.parent === w.watcher ? [w.followKey] : []);
    return { items, ...(request.watches.some(w => w.followKey) && { active }), ...(error !== undefined && { error }), ...(verbosePr !== undefined && { verbosePr }), ...(tookOver && { tookOver }), ...(request.gen < applied && { applied }) };
  }
  private decisionWatcher(w: RegisteredWatch, ref: string) {
    if (!w.readiness) return false;
    const route = this.backend.prFollowUp(w.thread);
    return w.followKey ? w.acceptedRef === ref && route?.parent === w.watcher : !route && w.readiness === "lead";
  }

  /** Keeps PR news of `threadId` for watchers on other Macs that watch it for that (see WatchDelivery.tellWatchers). */
  remotePrNews(threadId: string, news: Extract<WatchNews, { ref: string }>, decisionOnly = false) {
    if (!this.data.prWatches) return;
    const event = decisionOnly ? "pr" : newsEvent(news) as PrEvent;
    const thread = this.backend.getThread(threadId);
    if (!thread || thread.assistant || thread.settledAt !== null || this.backend.desktopView.hidden(threadId)) return;
    const ref = news.ref.toLowerCase();
    let changed = false;
    for (const [device, watches] of Object.entries(this.data.prWatches)) {
      // None is kept for a Mac this one doesn't share control with.
      if (!this.peers.get(device)?.host?.control) continue;
      for (const w of watches) {
        if (w.thread !== threadId || !w.events.includes(event)) continue;
        if (decisionOnly && (!this.peers.get(device)?.online || !this.decisionWatcher(w, news.ref))) continue;
        if (this.backend.pairedCatchingUp(threadId, w.watcher, ref, news.kind === "pr" && news.change === "conflicts")) continue;
        if (news.kind === "pr" && news.change === "conflicts" && w.followKey && w.verbosePr !== news.ref
          && this.backend.prFollowUp(threadId)?.ref === news.ref && this.backend.prFollowUp(threadId)?.parent === w.watcher) continue;
        if ("head" in news && w.verbosePr && w.verbosePr !== news.ref) continue;
        const same = (item: PrNewsItem) => !!item.decisionOnly === decisionOnly && item.key === w.key && item.event === event && item.news.ref.toLowerCase() === ref;
        let list = (this.data.prNews ??= {})[device] ?? [];
        // Only the latest CI or review status per PR is useful, and the same change once, as in a local batch.
        if (decisionOnly && list.some(item => same(item) && "head" in item.news && "head" in news && item.news.head === news.head)) return true;
        // Preserve the receipt for an offer that may already have reached
        // the lead before a rerun. Retire it on the next acknowledgement.
        if ("head" in news) list = list.filter(item => {
          if (!same(item)) return true;
          if (!item.reminder) return false;
          item.replaced = true;
          return true;
        });
        else if (list.some(item => same(item) && JSON.stringify(item.news) === JSON.stringify(news))) continue;
        list.push({ seq: this.data.prSeq = (this.data.prSeq ?? 0) + 1, watcher: w.watcher, thread: threadId, key: w.key, event, news, ...(decisionOnly && { decisionOnly: true }) });
        if (list.length > PR_NEWS_MAX) this.retireOffers(list.splice(0, list.length - PR_NEWS_MAX));
        this.data.prNews[device] = list;
        if (decisionOnly) { this.save(); return true; }
        changed = true;
      }
    }
    if (changed) this.save();
  }
  async poll() {
    await Promise.all([...this.peers.values()].map(p => this.pollPeer(p)));
  }
  private async pollPeer(p: Peer): Promise<void> {
    if (p.polling || this.stopped) return;
    p.polling = true;
    try {
      this.check(p);
      const pair = this.data.pair;
      const upgrade = pair && await this.upgradeOffer(pair);
      const hello = await this.send(p, "hello", { questions: true, group: this.data.group, upgrade, address: this.advertisedAddress(), boot: this.boot });
      if (pair && upgrade && hello.upgrade) {
        this.upgrade(pair, upgrade, hello.upgrade);
        return this.pollPeer(this.peers.get(p.device)!);
      }
      if (this.data.group) {
        if (digest(this.data.group) !== digest(hello.group)) {
          const merged = mergeGroup(this.data.group, hello.group);
          if (merged.group.changes.length !== this.data.group.changes.length) this.install(merged.group);
        }
        this.check(p);
        this.ownerBoot(p, hello.boot);
        this.learnAddress(p, hello.address);
        const pending = this.data.pendingDismissals?.[p.device];
        if (pending) for (const [id, stamp] of Object.entries(pending)) {
          await this.send(p, "human", { op: "dismiss", id, stamp });
          if (pending[id] === stamp) delete pending[id];
          this.save();
        }
      }
      requireThat(hello.id === p.device && Array.isArray(hello.features), "Wrong desktop.");
      p.features = capabilities.filter((f) => hello.features.includes(f));
      p.peerSharing = p.features.includes("threads/1") ? hello.sharing : undefined;
      // Losing access means no news: watchers can watch again once control is shared again.
      if (p.peerSharing && p.peerSharing !== "control") {
        // @prompt Paired watch without control
        const why = "no longer shares control. Watch it again once it does.";
        // @endprompt
        this.endPairedWatches(p, why, true);
      }
      // Retire the old grant before sync, which can fail even after a successful hello.
      if (p.directory && p.peerSharing !== (p.directory.control ? "control" : "view")) this.setDirectory(p, undefined);
      // As do titles kept from an earlier run, once it no longer shares threads.
      if (p.peerSharing !== "view" && p.peerSharing !== "control") this.rememberTitles(p.device, undefined);
      p.online = true;
      p.error = undefined;
      if (!p.features.includes("work/1")) {
        p.error = "Incompatible work protocol. Review desktop versions.";
        return;
      }
      const jobs = this.data.jobs.filter((j) => j.device === p.device && !j.closed);
      const sync = await this.send(p, "sync", {
        ids: jobs.map((j) => j.id),
        operations: Object.fromEntries(jobs.map((j) => [j.id, j.queue[0]?.operation])),
      });
      if (JSON.stringify(p.projects) !== JSON.stringify(sync.projects)) {
        p.projects = sync.projects;
        if (this.data.group) this.contact(p).projects = p.projects;
        else this.data.projects = p.projects;
        this.save();
      }
      const before = JSON.stringify(jobs);
      const notices = new Map<string, { job: Job; stamp: string }[]>();
      for (const j of jobs) {
        this.check(p);
        const s = sync.jobs.find((item: { id: string }) => item.id === j.id);
        if (s && s.status !== "unknown") {
          j.activity = s.activity;
          j.workerInstruction = s.workerInstruction;
          j.thread = s.thread ?? j.thread;
          j.status = s.status;
          j.result = s.result;
        }
        // The peer may have accepted the operation before the connection dropped.
        // Reconcile that receipt before applying guards for a new delivery.
        if (s?.accepted && s.accepted === j.queue[0]?.operation) {
          if (j.queue[0].action === "start") this.remember(j.repo, j.device);
          j.queue.shift();
          j.error = undefined;
          this.save();
        }
        if (s && ["idle", "error", "stopped"].includes(s.status) && j.queue.length) {
          j.queue = [];
          j.error = "Worker finished before pending operations were confirmed. Review its result.";
          this.save();
        }
        if (
          j.failures?.length &&
          s?.status !== "snoozed" &&
          this.backend.desktopReport(
            j.owner,
            // @prompt Rejected desktop operation
            "Paired desktop assignment " +
              j.id +
              " rejected " +
              j.failures.join(", ") +
              ". The worker may still be running. Check desktop_work before retrying failed operations.",
            // @endprompt
          )
        ) {
          j.failures = undefined;
          this.save();
        }
        const c = j.queue[0];
        if (c) {
          if (j.uncertain === c.operation) {
            j.status = "blocked";
            j.error = "Delivery unconfirmed. Inspect the owning computer before cancelling.";
            this.tellBlocked(j, c);
            this.save();
            continue;
          }
          if (c.action !== "stop" || !j.humanStop) {
            try {
              requireThat(
                c.instruction === this.store.desktopInstruction(j.owner),
                "Lead instructions changed. Cancel this delivery and review the assignment.",
              );
              const caller = this.backend.desktopCaller(j.owner, true);
              requireThat(
                permissionWithin(c.ceiling, caller.permissionMode) &&
                  !this.inbound(j.owner) &&
                  p.projects.some((t) => t.id === j.project),
                "Project or permissions changed.",
              );
            } catch (e) {
              j.error = message(e);
              j.status = "blocked";
              this.tellBlocked(j, c);
              this.save();
              continue;
            }
          }
          // After a crash or lost reply, only a receipt can confirm delivery.
          j.uncertain = c.operation;
          this.save();
          let result;
          try {
            result = c.action === "stop" && j.humanStop
              ? await this.send(p, "human", { op: "stopAssignment", command: c })
              : await this.send(p, "work", c);
          } catch (error) {
            // It certainly never left, so the next poll can try again.
            if (beforeDelivery(error) && j.uncertain === c.operation) {
              delete j.uncertain;
              this.save();
            }
            throw error;
          }
          if (j.queue[0] !== c) continue;
          delete j.uncertain;
          // A busy host explicitly declined this operation before reserving it.
          if (result.busy) {
            this.save();
            continue;
          }
          j.queue.shift();
          if (!result.error && c.action === "start") this.remember(j.repo, j.device);
          if (result.error && c.action !== "start") (j.failures ??= []).push(c.action + " " + c.operation);
          if (result.error && c.action === "stop") j.stops = false;
          j.error = result.error;
          j.status = result.error ? "failed" : c.action === "stop" ? "stopped" : "delivered";
          this.save();
          continue;
        }
        const stamp = j.status + "/" + s?.seq;
        if (["idle", "error", "stopped", "failed", "unavailable", "awaiting-approval"].includes(j.status) && stamp !== j.reported) {
          const batch = notices.get(j.owner) ?? [];
          batch.push({ job: j, stamp });
          notices.set(j.owner, batch);
        }
      }
      for (const [owner, batch] of notices) {
        const summary = batch.map(({ job }) => job.id + " · " + job.status).join(", ");
        if (
          this.backend.desktopReport(
            owner,
            // @prompt Desktop report
            "Paired desktop " +
              p.device +
              " assignments: " +
              summary +
              ". Check desktop_work, finish pending work and report once.",
            // @endprompt
          )
        ) {
          for (const { job, stamp } of batch) {
            job.reported = stamp;
            if (job.status !== "awaiting-approval" && !job.queue.length) {
              job.closed = true;
              job.closedAt = Date.now();
            }
          }
          this.save();
        }
      }
      if (before !== JSON.stringify(jobs)) this.save();
      if (p.peerSharing === "view" || p.peerSharing === "control") {
        await this.refreshDirectory(p);
        await this.pairedWatchNews(p);
        await this.restatePr(p).catch(() => {});
      }
    } catch (e) {
      this.disconnect(p);
      if (this.data.discovery) this.refreshBrowse();
      p.error = message(e);
    } finally {
      p.polling = false;
      this.schedule(p, p.online ? 4000 : 15000);
    }
  }
}
