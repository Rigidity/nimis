import { heardText } from "@shared/voiceConversation";
import { isOrdinary, localEvent } from "@shared/privacy";
// Remote access: serves the nimis UI and `window.nimis` over HTTP to paired devices, such as a phone,
// so threads can be followed and approvals answered away from the Mac. Off until the user turns it on.
//
// - It listens on 127.0.0.1 (reach it from elsewhere through `tailscale serve`, which adds HTTPS) or
//   on the Mac's Tailscale address, never on every interface.
// - The paired UI requires a device cookie. The pairing page and the self-contained G2
//   client are public to this network. Neither includes credentials or user data.
// - The voice shortcut (Siri's, on a phone) sends dictation to the assistant at POST /voice with a
//   token of its own (Authorization: Bearer), made in Settings, that can do nothing else.
// - Even Realities G2 glasses ("Hey Even", Even AI's Custom agent) ask the same assistant through an
//   OpenAI-style chat completions endpoint under /even, with another token of their own that also can
//   do nothing else.
// - A device pairs with a one-time code shown on the Mac (single use, short-lived, burned after a few
//   wrong tries) and gets a random token, of which only a hash is stored. Revoking a device, or turning
//   remote access off, cuts it off at once, open event streams included.
//
// Kept free of Electron so the sandbox can run it too.

import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream";
import { createGzip } from "node:zlib";
import { packPartial } from "@shared/partialDelta";
import type { BackendEvent, NimisApi, RemoteAccessPatch, RemoteAccessState, RemoteBind, RemoteDevice, SpeechState } from "@shared/types";
import { glassesReply, UNFINISHED_NOTE } from "./assistant";
import { serveDesktop } from "./desktopLan";
import { acceptsGzip, BodyTooLarge, eventData, openEventStream, readBody, readBytes, sendJson, serveCall } from "./httpApi";
import { DEVICES_KEY } from "./remoteDevices";

export const DEFAULT_REMOTE_PORT = 4780;
/** Where the settings table keeps remote access's own values, outside the user's Settings. */
const CONFIG_KEY = "remoteAccess";
const VOICE_KEY = "remoteVoice";
/** Dictation is a few sentences; a voice request is refused past this. */
const MAX_VOICE_BODY = 16 * 1024;
const REFUSED_VOICE_TOKEN = "Nimis didn't accept this shortcut's token. Make a new one in Nimis: Settings, Devices, Voice shortcut.";
const HUB_KEY = "remoteEvenHub";
export const HUB_HINT = "(Asked through my Even Hub plugin: reply in plain text, under 80 characters.)";
const GLASSES_KEY = "remoteGlasses";
/** Even sends only the current question, but other OpenAI-style clients may send some history. */
const MAX_GLASSES_BODY = 64 * 1024;
const REFUSED_GLASSES_TOKEN = "Nimis didn't accept this token. Make a new one in Nimis: Settings, Devices, Even G2 glasses.";
/**
 * The glasses' Custom agent reportedly posts to exactly the URL it's given, while OpenAI-style clients
 * add `/v1/models` or `/chat/completions` to a base. So `/even`, with or without either, is served:
 * a GET lists the model and a POST asks. Nothing else is.
 */
const GLASSES_PATH = /^\/even(?:\/v1)?(?:\/(models|chat\/completions))?\/?$/;
/**
 * Fields naming a destination, which the glasses' endpoint can't honor: the question would otherwise
 * go to the default assistant when another was meant. The last two asked for conversations Nimis no
 * longer has, which an ordinary one mustn't stand in for. Other fields are ignored.
 */
const GLASSES_DESTINATIONS = ["assistantId", "threadId", "projectId", "privacy", "incognito"];
/** Added to what was asked, so the assistant answers in a form the glasses' small display shows whole. */
export const GLASSES_HINT = "(Asked through my Even G2 glasses: reply in plain text, under 300 characters.)";
/** How long a pairing code works, and how many wrong codes use it up. */
export const PAIRING_MS = 10 * 60_000;
export const PAIRING_TRIES = 5;
/** No 0/O or 1/I, so a code read off the screen is typed right. 8 of these is 40 bits. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
export const DEVICE_COOKIE = "nimis_device";
const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;
/** Attachments are sent as base64 in sendMessage's body, and big ones in uploadChunk's pieces. */
const MAX_CALL_BODY = 64 * 1024 * 1024;
const MAX_FORM_BODY = 4 * 1024;
/** A device's last use is saved at most this often. */
const SEEN_EVERY_MS = 60_000;
/** Proxies (tailscale serve) and phones drop connections that are silent for long. */
const KEEPALIVE_MS = 25_000;
/**
 * How much may wait for a device that has stopped reading its events (a phone asleep, a lost connection)
 * before its stream is dropped. Back again, it reconnects and loads what it shows afresh.
 */
export const MAX_UNREAD_EVENTS = 16 * 1024 * 1024;
/** How long closing waits for replies still being worked on before cutting their connections. */
const CLOSE_GRACE_MS = 1_000;
/** How often to look again for a Tailscale address that wasn't there (Tailscale still starting after a reboot). */
export const TAILNET_RETRY_MS = 15_000;
const MAX_DEVICE_NAME = 60;

type ApiCall = Exclude<keyof NimisApi, "onEvent">;
export type CallTable = Record<string, (...args: unknown[]) => unknown>;

/**
 * Which calls a paired device may make. Every call is listed, so a new one is a type error until it's
 * decided. Paired devices can manage remote access, relaunch Nimis, review, edit, apply or cancel
 * assistant settings and worker role proposals ("proposal": scoped to the proposal's thread), and manage
 * an assistant's browser profile ("home" checks both the home and the primary thread). Reply memory
 * inspection and placement of the native browser view stay on the originating Mac.
 */
export const REMOTE_CALLS: { [K in ApiCall]: boolean | "id" | "home" | "queued" | "image" | "reorder" | "proposal" } = {
  listProjects: true,
  addProject: true,
  projectIssues: "id",
  projectIssue: "id",
  updateProject: "id",
  removeProject: "id",
  toggleProjectCollapsed: "id",
  reorderProjects: "reorder",
  manageAssistant: "id",
  createAssistant: true,
  inspectReplyMemory: false,
  getAssistantInstructions: "id",
  getAssistantTracking: "id",
  // Ids here are items' or PRs, never threads'.
  getDashboard: true,
  // Only for an ordinary thread on this computer (see DashboardReviews.thread).
  dashboardDescription: true,
  readyConflicts: true,
  answerDashboardItem: true,
  resendDashboardAnswer: true,
  dismissDashboardItem: true,
  organizeOutcome: true,
  reopenDashboardItem: true,
  startDashboardItem: true,
  // DashboardReviews checks the other threads of a stack.
  dashboardReply: "id",
  setQuestionMode: "id",
  getAssistantPresetUpdate: "id",
  keepAssistantInstructions: "id",
  getAssistantMemory: true,
  changeAssistantMemory: true,
  getAssistantBrowserProfile: "home",
  setAssistantBrowserProfile: "home",
  getAssistantPreferences: true,
  changeAssistantPreference: true,
  assistantFolder: true,
  testNotification: true,
  startNewSession: "id",
  listThreads: "id",
  reorderThreads: "reorder",
  createThread: true,
  listSessions: "id",
  importSession: "id",
  // Asked only on this Mac, in its own window.
  listPrivateThreads: false,
  keepPrivateThread: false,
  sendMessage: "id",
  resendMessage: "id",
  startUpload: true,
  uploadChunk: true,
  cancelUpload: true,
  getQueue: "id",
  updateQueuedMessage: "queued",
  removeQueuedMessage: "queued",
  reorderQueue: "id",
  sendQueuedMessage: "queued",
  pauseQueue: "id",
  resumeQueue: "id",
  interruptThread: "id",
  setPermissionMode: "id",
  setEffort: "id",
  setModel: "id",
  previewProviderSwitch: "id",
  switchProvider: "id",
  previewRollback: "id",
  rollBack: "id",
  sideChat: "id",
  askSideChat: "id",
  stopSideChat: "id",
  closeSideChat: "id",
  renameThread: "id",
  regenerateTitle: "id",
  regenerateOpenTitles: true,
  titlingThreads: true,
  compactingThreads: true,
  settleThread: "id",
  unsettleThread: "id",
  setAutoSettle: "id",
  setHideFromComputers: "id",
  snoozeThread: "id",
  unsnoozeThread: "id",
  deleteThread: "id",
  composerCommands: "id",
  getEvents: "id",
  searchThreads: true,
  toolImage: "id",
  toolOutput: "id",
  addLink: "id",
  removeLink: "id",
  setLinkRole: "id",
  setAutoReview: "id",
  setConflictResolution: "id",
  dashboardLive: true,
  latestReply: "id",
  markThreadSeen: "id",
  pendingApprovals: true,
  resolveApproval: true,
  answerQuestion: true,
  liveTasks: true,
  stopTask: "id",
  backgroundTask: "id",
  openThreadIn: "id",
  hostPlatform: true,
  listTerminals: true,
  openAttachment: "id",
  readAttachment: "id",
  previewAttachment: "id",
  previewLocalImage: "image",
  previewLocalFile: true,
  reviewCommits: "id",
  reviewList: "id",
  reviewFile: "id",
  viewedPaths: "id",
  setViewed: "id",
  getChanges: "id",
  getFileDiff: "id",
  turnChanges: "id",
  changeTotals: true,
  draftCommitPr: "id",
  commitAndPr: "id",
  getBrowser: "id",
  navigateBrowser: "id",
  closeBrowser: "id",
  placeBrowser: false,
  buildQueue: true,
  controlBuild: true,
  getUsage: true,
  respondDecision: true,
  listPrAssignments: true,
  getSettings: true,
  providerStatus: true,
  updateSettings: true,
  // Accounts are signed in to in a terminal on this computer, so they're managed only here.
  addAccount: false,
  updateAccount: false,
  removeAccount: false,
  accountSignIn: false,
  checkAccount: false,
  // The device asking is filled in below, so each can have a theme of its own.
  themeState: true,
  chooseTheme: true,
  deleteTheme: true,
  themeImage: true,
  setThemeImage: true,
  listSchedules: true,
  createSchedule: true,
  updateSchedule: true,
  setSchedulePaused: true,
  deleteSchedule: true,
  runScheduleNow: true,
  listTemplates: true,
  reviewAssistantSettings: "proposal",
  cancelAssistantSettings: "proposal",
  approveAssistantSettings: "proposal",
  approveWorkerRole: "proposal",
  createTemplate: true,
  updateTemplate: true,
  deleteTemplate: true,
  removedFeatures: true,
  dismissRemovedFeatures: true,
  relaunchInfo: true,
  buildForRelaunch: true,
  relaunch: true,
  desktop: true,
  getRemoteAccess: true,
  updateRemoteAccess: true,
  startRemotePairing: true,
  revokeRemoteDevice: true,
  createVoiceToken: true,
  revokeVoiceToken: true,
  createGlassesToken: true,
  revokeGlassesToken: true,
  createHubToken: true,
  revokeHubToken: true,
  listDiskWorktrees: true,
  measureWorktree: true,
  getStorage: true,
  removeDiskWorktree: true,
  getBuildOutput: true,
  clearBuildOutput: "id",
  getComputerStats: true,
  getDiskSpace: true,
  dismissDiskWarning: true,
  pruneMissingWorktrees: true,
  getUsageHistory: true,
  getCodexHistory: true,
  getPrOutcomes: true,
  // Sizes the page the agent sees, which a device may want to change too.
  setBrowserViewport: "id",
  // Voice input records on the device and transcribes on the Mac, which works the same from a phone.
  speechState: true,
  prepareSpeech: true,
  transcribe: true,
  // The performance monitor: the Mac's numbers, and a trace of its processes (saved on the Mac).
  perfStats: true,
  recordPerfTrace: true,
  // Read aloud speaks on the Mac and plays on the device, which is what it's for on a phone.
  readAloudState: true,
  spokenBrief: "id",
  prepareReadAloud: true,
  readAloud: true,
};

/** The calls that answer with remote access's state. */
const REMOTE_ACCESS_CALLS = new Set<string>(["getRemoteAccess", "updateRemoteAccess", "startRemotePairing", "revokeRemoteDevice", "revokeVoiceToken", "revokeGlassesToken", "revokeHubToken"] satisfies ApiCall[]);

export function remoteCallAllowed(name: string): boolean {
  return Object.hasOwn(REMOTE_CALLS, name) && REMOTE_CALLS[name as ApiCall] !== false;
}

interface RemoteConfig {
  enabled: boolean;
  bind: RemoteBind;
  port: number;
}

const DEFAULT_CONFIG: RemoteConfig = { enabled: false, bind: "localhost", port: DEFAULT_REMOTE_PORT };

interface StoredDevice extends RemoteDevice {
  /** SHA-256 of the device's token, hex. The token itself is only in the device's cookie. */
  tokenHash: string;
}

/** A voice shortcut's or the glasses' token. */
interface StoredToken {
  /** SHA-256 of the token, hex. The token itself is only in the user's shortcut or glasses app. */
  tokenHash: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** The part of Store remote access keeps its values in. */
export interface RemoteStore {
  getAssistantThread(): { id: string; assistantDisabled?: boolean } | undefined;
  isLocalOnly(id: string): boolean;
  isPrivateHome(id: string): boolean;
  getQueued(id: string): { threadId: string } | undefined;
  assertRemovable(id: string): void;
  getValue<T>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
}

export interface RemoteAccessOptions {
  peer?: (channel:string, bearer:string, body:unknown)=>Promise<unknown>;
  store: RemoteStore;
  /** Serves the UI's page and files to a paired device. */
  serveApp(req: IncomingMessage, res: ServerResponse): void;
  /** Only the built, self-contained Even Hub client. Never proxy an unpaired request to Vite. */
  serveHub?(req: IncomingMessage, res: ServerResponse): void;
  /** Remote access changed; Settings pages (the Mac's and paired devices') show the new state. */
  onChange(state: RemoteAccessState): void;
  /**
   * Gives the assistant what was said to the voice shortcut and answers with what to say back (see
   * Backend.askAssistant). `signal` aborts when the shortcut stops waiting. Without it, the shortcut is refused.
   * The glasses ask through it too, with `from` "glasses".
   */
  voice?: (text: string, signal: AbortSignal, from?: "glasses") => Promise<string>;
  /**
   * A pending assistant settings or worker role proposal's thread, and whether it switches a browser
   * profile (see Backend.remoteProposal).
   */
  proposal: (id: string) => { threadId: string; browserProfile: boolean } | undefined;
  /** The thread an approval waits in, withheld private ones included. */
  approvalThread(id: string): string | undefined;
  /** The Mac's Tailscale addresses; read from its network interfaces unless given (tests). */
  tailnetAddresses?: () => string[];
  /** How often to look again for a missing Tailscale address (tests shorten it). */
  tailnetRetryMs?: number;
  now?: () => number;
}

/** Tailscale gives each machine an IPv4 address in 100.64.0.0/10. */
export function isTailnetAddress(address: string): boolean {
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address);
  return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

/**
 * The Tailscale addresses among `interfaces`: an IPv4 address in Tailscale's range on Tailscale's own
 * interface (a utun tunnel on macOS, tailscale0 on Linux). The range alone isn't enough: some
 * carrier and hotspot networks hand out addresses in it too, and those are shared with strangers.
 */
export function tailnetAddresses(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const out: string[] = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!/^(utun\d+|tailscale\d*)$/.test(name)) continue;
    for (const a of addresses ?? []) if (a.family === "IPv4" && !a.internal && isTailnetAddress(a.address)) out.push(a.address);
  }
  return out;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A code as typed: case, spaces and dashes don't matter. */
export function normalizeCode(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function newCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** Shown as XXXX-XXXX. */
const formatCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieValue(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

const isLoopback = (address: string | undefined) => address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

/**
 * Whether a browser's request came from a page of this server. Browsers send Origin on POSTs; one from
 * another site is refused even with the device's cookie (which SameSite=Lax keeps back from other sites' POSTs anyway).
 */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  // Not no-referrer: with it, browsers send `Origin: null` on the page's own POSTs, which sameOrigin refuses.
  res.setHeader("referrer-policy", "same-origin");
}

export class RemoteAccess {
  private server: Server | null = null;
  private url: string | null = null;
  private error: string | null = null;
  private pairing: { code: string; expiresAt: number; triesLeft: number; timer: NodeJS.Timeout } | null = null;
  /** Open event streams: the device each belongs to, and the streaming text it was last sent (see packPartial). */
  private readonly streams = new Map<ServerResponse, { deviceId: string; texts: Map<string, string> }>();
  /** Requests being answered, so closing can have their connections end with the reply. */
  private readonly answering = new Set<ServerResponse>();
  private keepalive: NodeJS.Timeout | null = null;
  private tailnetRetry: NodeJS.Timeout | null = null;
  private calls: CallTable = {};
  /** Starting, stopping and restarting the server, one at a time. */
  private applying: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly tailnetAddresses: () => string[];

  constructor(private readonly options: RemoteAccessOptions) {
    this.now = options.now ?? Date.now;
    this.tailnetAddresses = options.tailnetAddresses ?? tailnetAddresses;
  }

  /** How many event streams are open. */
  get streamCount(): number {
    return this.streams.size;
  }

  /** Serves `calls` (the handlers behind window.nimis), listening now if remote access is on. */
  start(calls: CallTable): Promise<void> {
    this.calls = calls;
    return this.apply();
  }

  /** Stops listening and closes every connection, for quitting. */
  stop(): Promise<void> {
    this.applying = this.applying.then(() => this.close());
    return this.applying;
  }

  state(): RemoteAccessState {
    const { enabled, bind, port } = this.config();
    const voice = this.token(VOICE_KEY);
    const glasses = this.token(GLASSES_KEY);
    const hub = this.token(HUB_KEY);
    const pairing = this.pairing && this.pairing.expiresAt > this.now() ? { code: formatCode(this.pairing.code), expiresAt: this.pairing.expiresAt } : null;
    return {
      enabled,
      bind,
      port,
      url: this.server ? this.url : null,
      error: enabled ? this.error : null,
      pairing,
      devices: this.devices().map(({ tokenHash: _hash, ...device }) => device),
      voice: voice && { createdAt: voice.createdAt, lastUsedAt: voice.lastUsedAt },
      hub: hub && { createdAt: hub.createdAt, lastUsedAt: hub.lastUsedAt },
      glasses: glasses && { createdAt: glasses.createdAt, lastUsedAt: glasses.lastUsedAt },
    };
  }

  /** Makes the voice shortcut's token, replacing any earlier one. The token is only in this answer. */
  createVoiceToken(): { token: string; state: RemoteAccessState } {
    return this.createToken(VOICE_KEY);
  }

  revokeVoiceToken(): RemoteAccessState {
    return this.revokeToken(VOICE_KEY);
  }

  /** Makes the glasses' token, replacing any earlier one. The token is only in this answer. */
  createGlassesToken(): { token: string; state: RemoteAccessState } {
    return this.createToken(GLASSES_KEY);
  }

  revokeGlassesToken(): RemoteAccessState {
    return this.revokeToken(GLASSES_KEY);
  }

  createHubToken(): { token: string; state: RemoteAccessState } {
    return this.createToken(HUB_KEY);
  }

  revokeHubToken(): RemoteAccessState {
    return this.revokeToken(HUB_KEY);
  }

  private createToken(key: string): { token: string; state: RemoteAccessState } {
    const token = randomBytes(32).toString("base64url");
    this.options.store.setSetting(key, { tokenHash: sha256(token), createdAt: this.now(), lastUsedAt: null } satisfies StoredToken);
    return { token, state: this.changed() };
  }

  private revokeToken(key: string): RemoteAccessState {
    if (!this.token(key)) return this.state();
    this.options.store.setSetting(key, null);
    return this.changed();
  }

  private token(key: string): StoredToken | null {
    return this.options.store.getValue<StoredToken>(key);
  }

  /** The stored token `req`'s bearer token matches, if any. */
  private bearer(req: IncomingMessage, key: string): StoredToken | null {
    const stored = this.token(key);
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    return stored && bearer && sameText(sha256(bearer), stored.tokenHash) ? stored : null;
  }

  /** `stored`, if it's still the token: it may have been turned off or replaced while a body came in. */
  private stillValid(key: string, stored: StoredToken): StoredToken | null {
    const current = this.token(key);
    return current && current.tokenHash === stored.tokenHash ? current : null;
  }

  private used(key: string, current: StoredToken): void {
    const now = this.now();
    if (now - (current.lastUsedAt ?? 0) < SEEN_EVERY_MS) return;
    this.options.store.setSetting(key, { ...current, lastUsedAt: now } satisfies StoredToken);
    this.changed();
  }

  async update(patch: RemoteAccessPatch): Promise<RemoteAccessState> {
    if (this.configure(patch)) await this.apply();
    return this.state();
  }

  /**
   * Saves a change to the config, checking it, without applying it yet. Returns whether anything
   * changed: applying restarts the server, which closes every connection.
   */
  private configure(patch: RemoteAccessPatch): boolean {
    const before = this.config();
    const next = { ...before };
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
    if (patch.bind !== undefined) {
      if (patch.bind !== "localhost" && patch.bind !== "tailnet") throw new Error(`Unknown address ${String(patch.bind)}.`);
      next.bind = patch.bind;
    }
    if (patch.port !== undefined) {
      if (!Number.isInteger(patch.port) || patch.port < 1024 || patch.port > 65535) throw new Error("The port must be a whole number from 1024 to 65535.");
      next.port = patch.port;
    }
    if (next.enabled === before.enabled && next.bind === before.bind && next.port === before.port) return false;
    this.options.store.setSetting(CONFIG_KEY, next);
    if (!next.enabled) this.endPairing(false);
    return true;
  }

  /** Offers a new pairing code, replacing any earlier one. */
  startPairing(): RemoteAccessState {
    if (!this.config().enabled) throw new Error("Turn on remote access first.");
    this.endPairing(false);
    const timer = setTimeout(() => this.endPairing(), PAIRING_MS);
    timer.unref();
    this.pairing = { code: newCode(), expiresAt: this.now() + PAIRING_MS, triesLeft: PAIRING_TRIES, timer };
    return this.changed();
  }

  /** Signs out one device, or every one with null, closing its event streams now. */
  revoke(id: string | null): RemoteAccessState {
    const devices = this.devices();
    const kept = id === null ? [] : devices.filter((d) => d.id !== id);
    if (kept.length === devices.length) return this.state();
    this.options.store.setSetting(DEVICES_KEY, kept);
    for (const [res, { deviceId }] of this.streams) {
      if (id !== null && deviceId !== id) continue;
      // Out of the map now, not when its close event comes, or the next event would be written after its end.
      this.streams.delete(res);
      res.end();
    }
    return this.changed();
  }

  /** Passes a backend event to paired devices' pages, all but the Mac's notification clicks. */
  broadcast(event: BackendEvent): void {
    // open-thread is a notification clicked on the Mac, which opens the thread there.
    if (event.type === "open-thread" || event.type === "paired-attention" || (event.type === "paired-clear" && event.threadId.startsWith("paired/")) || this.streams.size === 0) return;
    if (localEvent(event, this.options.store)) return;
    if (event.type === "thread-partial") {
      for (const [res, { texts }] of this.streams) this.writeTo(res, eventData(packPartial(texts, event)));
    } else this.write(eventData(event));
  }

  private write(data: string): void {
    for (const res of this.streams.keys()) this.writeTo(res, data);
  }

  private writeTo(res: ServerResponse, data: string): void {
    if (res.writableEnded || res.destroyed) return;
    // Checked before writing, so an event isn't held against itself. Node counts a write as waiting until
    // all of it is out, so a slow device can be dropped while it's still catching up.
    if (res.writableLength > MAX_UNREAD_EVENTS) {
      this.streams.delete(res);
      res.destroy();
      return;
    }
    res.write(data);
  }

  private config(): RemoteConfig {
    return { ...DEFAULT_CONFIG, ...this.options.store.getValue<Partial<RemoteConfig>>(CONFIG_KEY) };
  }

  private devices(): StoredDevice[] {
    return this.options.store.getValue<StoredDevice[]>(DEVICES_KEY) ?? [];
  }

  private changed(): RemoteAccessState {
    const state = this.state();
    this.options.onChange(state);
    return state;
  }

  private endPairing(notify = true): void {
    if (!this.pairing) return;
    clearTimeout(this.pairing.timer);
    this.pairing = null;
    if (notify) this.changed();
  }

  /** Brings the server in line with the config: closed when off, listening where it says when on. */
  private apply(): Promise<void> {
    this.applying = this.applying.then(async () => {
      await this.close();
      const { enabled, bind, port } = this.config();
      this.error = null;
      if (enabled) await this.listen(bind, port);
      this.changed();
    });
    return this.applying;
  }

  private async listen(bind: RemoteBind, port: number): Promise<void> {
    let host = "127.0.0.1";
    if (bind === "tailnet") {
      const addresses = this.tailnetAddresses();
      // Keep watching the addresses, and start again when they change: Tailscale may still be starting
      // (nimis opened at login, before it), or another VPN may have come up first, and nobody may be at
      // the Mac to turn this off and on.
      const seen = addresses.join(",");
      this.tailnetRetry = setInterval(() => {
        if (this.tailnetAddresses().join(",") !== seen) void this.apply();
      }, this.options.tailnetRetryMs ?? TAILNET_RETRY_MS);
      this.tailnetRetry.unref();
      // Other VPNs (Cloudflare WARP, NetBird) use the same range on the same kind of interface. Rather than guess, which
      // could open the pairing page to that network's peers, refuse.
      if (addresses.length > 1) {
        this.error = `More than one address looks like Tailscale's (${addresses.join(", ")}), so Nimis won't guess. Choose This computer only and use tailscale serve instead.`;
        return;
      }
      const address = addresses[0];
      if (!address) {
        this.error = "This computer has no Tailscale address. Nimis will start listening once Tailscale connects.";
        return;
      }
      host = address;
    }
    const server = createServer((req, res) => {
      setSecurityHeaders(res);
      // A server being closed (turned off, moved, quitting) finishes the replies it was working on, but takes no new requests.
      if (this.server !== server) {
        res.shouldKeepAlive = false;
        return sendJson(res, 503, { error: "Remote access is off or has moved." });
      }
      this.answering.add(res);
      res.once("close", () => this.answering.delete(res));
      this.handle(req, res).catch((err: unknown) => {
        if (!res.headersSent) sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        else res.destroy();
      });
    });
    try {
      await new Promise<void>((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolveListen();
        });
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      this.error = code === "EADDRINUSE" ? `Port ${port} is already in use. Pick another.` : `Couldn't listen on ${host}:${port}: ${(err as Error).message}`;
      return;
    }
    this.server = server;
    // Where it really listens, so the address shown (and tested) can't differ from it.
    const bound = server.address() as AddressInfo;
    this.url = `http://${bound.address}:${bound.port}`;
    this.keepalive = setInterval(() => this.write(": keepalive\n\n"), KEEPALIVE_MS);
    this.keepalive.unref();
  }

  private async close(): Promise<void> {
    if (this.keepalive) clearInterval(this.keepalive);
    if (this.tailnetRetry) clearInterval(this.tailnetRetry);
    this.keepalive = null;
    this.tailnetRetry = null;
    for (const res of this.streams.keys()) res.end();
    this.streams.clear();
    const server = this.server;
    this.server = null;
    this.url = null;
    if (!server) return;
    // Replies already being worked on get a moment to go out, each closing its connection after it: a
    // device relaunching nimis is answered as it quits. Idle connections close at once.
    for (const res of this.answering) if (!res.headersSent) res.shouldKeepAlive = false;
    await new Promise<void>((done) => {
      const timer = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
      timer.unref();
      server.close(() => {
        clearTimeout(timer);
        done();
      });
    });
  }

  /** The paired device a request's cookie belongs to, if any. */
  private authenticate(req: IncomingMessage): StoredDevice | null {
    const value = cookieValue(req, DEVICE_COOKIE);
    const dot = value?.indexOf(".") ?? -1;
    if (!value || dot <= 0) return null;
    const id = value.slice(0, dot);
    const device = this.devices().find((d) => d.id === id);
    if (!device || !sameText(sha256(value.slice(dot + 1)), device.tokenHash)) return null;
    this.seen(device);
    return device;
  }

  private seen(device: StoredDevice): void {
    const now = this.now();
    if (now - device.lastSeenAt < SEEN_EVERY_MS) return;
    const devices = this.devices().map((d) => (d.id === device.id ? { ...d, lastSeenAt: now } : d));
    this.options.store.setSetting(DEVICES_KEY, devices);
    this.changed();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://remote").pathname;
    if (path.startsWith("/peer/v1/") && this.options.peer) return serveDesktop(req,res,this.options.peer);
    if (path === "/pair") return this.pairPage(req, res);
    if (path === "/voice") return this.voice(req, res);
    if (req.url === "/even-hub.html" && req.method === "GET" && this.options.serveHub) {
      res.setHeader("content-security-policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      return this.options.serveHub(req, res);
    }
    if (path === "/even/audio" || path === "/even/audio/stop") return this.hubAudio(req, res);
    const glasses = GLASSES_PATH.exec(path);
    if (glasses) return this.glasses(req, res, glasses[1]);

    const device = this.authenticate(req);
    if (!device) {
      // A page load goes to pairing; anything else (the page's API calls) is told it isn't signed in.
      if (req.method === "GET" && !path.startsWith("/api/")) {
        res.writeHead(303, { location: "/pair", "cache-control": "no-store" });
        res.end();
      } else sendJson(res, 401, { error: "This device isn't paired with Nimis.", unpaired: true });
      return;
    }

    if (path === "/api/events") {
      openEventStream(req, res, () => this.streams.delete(res));
      this.streams.set(res, { deviceId: device.id, texts: new Map() });
      return;
    }

    const call = /^\/api\/call\/(\w+)$/.exec(path);
    if (call) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "Use POST." });
      // A JSON body can't come from a plain form, and from another site's script it needs CORS, which isn't offered.
      if (!sameOrigin(req) || !req.headers["content-type"]?.startsWith("application/json")) return sendJson(res, 403, { error: "Refused." });
      const handler = this.calls[call[1]];
      if (!handler || !remoteCallAllowed(call[1])) return sendJson(res, 403, { error: "That can only be done on the computer running Nimis." });
      // serveCall awaits the body. Recheck pairing before changing credentials or forwarding linked work.
      const checkPairing = () => {
        if (!this.config().enabled || this.authenticate(req)?.id !== device.id) throw new Error("This device isn't paired with Nimis.");
      };
      const fn = call[1] === "createHubToken" || call[1] === "revokeHubToken"
        ? () => {
            checkPairing();
            return handler();
          }
        : handler;
      // Remote access's state says which device is asking, so its page can warn before cutting itself off.
      if (REMOTE_ACCESS_CALLS.has(call[1])) {
        // Applying a change closes every connection, this request's included, so a device's own change is
        // answered first and applied once the answer is out. (The app's handler for it is this.update.)
        const answer =
          call[1] === "updateRemoteAccess"
            ? (patch: unknown) => {
                if (!this.configure(patch as RemoteAccessPatch)) return this.state();
                res.once("close", () => void this.apply());
                // Where it will listen isn't known until it does, and this device won't hear of it.
                return { ...this.state(), url: null };
              }
            : fn;
        return serveCall(req, res, async (...args) => ({ ...((await answer(...args)) as RemoteAccessState), thisDevice: device.id }), MAX_CALL_BODY);
      }
      // Which device is asking comes from its cookie, never from the page.
      if (call[1] === "themeState") return serveCall(req, res, async () => fn(device.id), MAX_CALL_BODY);
      if (call[1] === "chooseTheme") return serveCall(req, res, async (choice, where) => fn(choice, where, device.id), MAX_CALL_BODY);
      // Which device answered is saved with the answer.
      if (call[1] === "answerDashboardItem") return serveCall(req, res, async (input) => fn(input, device.name), MAX_CALL_BODY);
      if (call[1] === "setThemeImage") return serveCall(req, res, async (choice, data) => fn(choice, data, device.id), MAX_CALL_BODY);
      // Forward thread requests through the same trust, grant and owner checks as the desktop.
      // Pairing settings and cached titles of offline computers stay on the host.
      if (call[1] === "desktop") return serveCall(req, res, async (action) => {
        checkPairing();
        const { op } = action as { op: string };
        if (!["state", "thread", "human", "view", "cancel", "answerLinked", "dismissReady", "review"].includes(op)) throw new Error("Use the desktop app for linked computer settings.");
        const result = await fn(action) as import("@shared/desktop").DesktopResponse;
        if (result.state) {
          const clean = (s: import("@shared/desktop").DesktopState) => {
            const { localName, lastUsed, checkRemovals, sharing, known, peers, pending, joining, inviteId, inviteExpires, ...safe } = s;
            // The project routing catalog includes worker titles and PRs even
            // for snoozed work. A phone only needs the project identities.
            return { ...safe, projects: safe.projects?.map(p => ({ ...p, work: [] })) };
          };
          // The top level repeats the first peer. Send its directory only once.
          const { directory, directoryKey, ...state } = clean(result.state);
          return { state: { ...state, peers: result.state.peers?.map(clean) } };
        }
        return result;
      }, MAX_CALL_BODY);
      return serveCall(req, res, async (...args) => {
        const store = this.options.store;
        const name = call[1];
        // Direct thread and project calls take the id first. Queue mutations
        // address a message instead. Never forward these to the local handlers.
        const first = args[0];
        const hidden = (id: unknown) => typeof id === "string" && (store.isLocalOnly(id) || store.isPrivateHome(id));
        const scope = REMOTE_CALLS[name as ApiCall];
        if ((scope === "id" && hidden(first)) ||
            (scope === "home" && (hidden(first) || hidden(args[1]))) ||
            (scope === "image" && hidden(args[1])) ||
            (scope === "reorder" && args.some(a => Array.isArray(a) ? a.some(hidden) : hidden(a))) ||
            (scope === "queued" && typeof first === "string" &&
              hidden(store.getQueued(first)?.threadId))) throw new Error("Unavailable.");
        if (scope === "proposal") {
          const proposal = typeof first === "string" ? this.options.proposal(first) : undefined;
          // A hidden thread's proposal looks like none at all.
          if (!proposal || hidden(proposal.threadId)) throw new Error("This proposal is no longer pending.");
          // Switching browser profiles can expose saved logins. Cancelling it from here is fine.
          if (proposal.browserProfile && name !== "cancelAssistantSettings") throw new Error("Review browser profile changes on the computer running Nimis. You can cancel this proposal here.");
        }
        // An older client may ask for a private thread. Refuse, rather than start an ordinary one.
        if (name === "createThread" && (typeof first !== "object" || first === null || !isOrdinary(first))) throw new Error("Unavailable.");
        // The window is told why. A paired device isn't told that a project holds withheld private threads.
        if (name === "removeProject" && typeof first === "string") {
          try {
            store.assertRemovable(first);
          } catch {
            throw new Error("Project cannot be removed.");
          }
        }
        if (name === "resolveApproval" || name === "answerQuestion") {
          if (typeof first !== "string" || hidden(this.options.approvalThread(first))) throw new Error("Unavailable.");
        }
        return fn(...args);
      }, MAX_CALL_BODY);
    }
    if (path.startsWith("/api/")) return sendJson(res, 404, { error: "Not found." });
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "Not allowed." });
    this.options.serveApp(req, res);
  }

  /**
   * The voice shortcut: a POST with the voice token as a bearer token and what was said as the body
   * (`{"text": …}`, or plain text). The answer is plain text to read aloud, errors included, since the
   * shortcut speaks whatever comes back.
   */
  private async voice(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const say = (status: number, text: string) => {
      // The shortcut may have stopped waiting.
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(text);
    };
    try {
      await this.handleVoice(req, res, say);
    } catch {
      // The shortcut reads this aloud. Backend errors can include local paths.
      if (res.headersSent) return void res.destroy();
      say(500, "Nimis couldn't answer your voice message.");
    }
  }

  private async handleVoice(req: IncomingMessage, res: ServerResponse, say: (status: number, text: string) => void): Promise<void> {
    if (req.method !== "POST") return say(405, "Send what was said with POST.");
    const stored = this.bearer(req, VOICE_KEY);
    if (!stored) return say(401, REFUSED_VOICE_TOKEN);
    if (!this.options.voice) return say(503, "This Nimis can't take voice messages.");
    // This shortcut serves only the ordinary default. Never silently retarget a
    // request from a client that supplies a destination we cannot honor.
    if (new URL(req.url ?? "/", "http://remote").search) return say(400, "Unsupported voice destination.");
    let text: string;
    try {
      const body = await readBody(req, MAX_VOICE_BODY);
      const format = req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
      if (format === "application/json") {
        const parsed = JSON.parse(body) as unknown;
        if (typeof parsed === "string") text = parsed;
        else if (parsed && typeof parsed === "object" && "text" in parsed && typeof parsed.text === "string" && Object.keys(parsed).length === 1) text = parsed.text;
        else return say(400, "Send only the dictated text.");
      } else if (!format || format === "text/plain") text = body;
      else return say(415, "Send plain text or JSON.");
    } catch (err) {
      res.shouldKeepAlive = false;
      return say(err instanceof BodyTooLarge ? 413 : 400, err instanceof BodyTooLarge ? "That was too long to send." : "Nimis couldn't read what the shortcut sent.");
    }
    const current = this.stillValid(VOICE_KEY, stored);
    if (!current) return say(401, REFUSED_VOICE_TOKEN);
    if (!text.trim()) return say(400, "Nothing was said.");
    this.used(VOICE_KEY, current);
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    say(200, await this.options.voice(text, gone.signal));
  }

  private hubStarts: number[] = [];
  private hubTranscribing = false;
  private hubAnswering = false;

  /** QR clients post on this same HTTPS origin. Only the installed local-file client
   * needs CORS. Neither origin is a credential, and cookies are ignored. */
  private async hubAudio(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fail = (status: number, error: string) => {
      if (!res.destroyed && !res.writableEnded) sendJson(res, status, { error });
    };
    if (req.url !== "/even/audio" && req.url !== "/even/audio/stop") return fail(400, "Invalid destination.");
    res.setHeader("vary", "Origin");
    if (req.headers.origin === "null") {
      res.setHeader("access-control-allow-origin", "null");
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-methods": "POST", "access-control-allow-headers": "Authorization, Content-Type" });
        return void res.end();
      }
    } else if (!req.headers.host || req.headers.origin !== `https://${req.headers.host}`) {
      return fail(403, "Use the installed plugin or this computer’s HTTPS QR code.");
    }
    if (req.method !== "POST") return fail(405, "Use POST.");
    try {
      await this.handleHubAudio(req, res, fail);
    } catch {
      fail(503, "Check Nimis setup.");
    }
  }

  private async handleHubAudio(req: IncomingMessage, res: ServerResponse, fail: (status: number, error: string) => void): Promise<void> {
    const stored = this.bearer(req, HUB_KEY);
    if (!stored) return fail(401, "Reopen plugin. Paste new Even Hub token.");
    if (req.headers["content-type"] !== "application/octet-stream") return fail(415, "Expected PCM audio.");
    const ask = this.options.voice;
    const transcribe = this.calls.transcribe;
    if (!ask || !transcribe) return fail(503, "Voice unavailable.");
    const assistant = this.options.store.getAssistantThread();
    if (!assistant || assistant.assistantDisabled) return fail(503, "Enable the default assistant.");
    const voiceEnabled = () => (this.calls.getSettings() as { voiceModel: string }).voiceModel !== "off";
    if (!voiceEnabled()) return fail(503, "Enable Dictation in Nimis → Settings → Voice.");
    const stopOnly = req.url!.endsWith("/stop");
    const now = this.now();
    this.hubStarts = this.hubStarts.filter(t => t > now - 60_000);
    if (this.hubStarts.length >= 12 || this.hubTranscribing || (!stopOnly && this.hubAnswering)) return fail(429, "Busy. Try again in a minute.");
    this.hubStarts.push(now);
    this.hubTranscribing = true;
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    const server = this.server;
    const valid = () => !gone.signal.aborted && !res.destroyed && server === this.server && this.config().enabled && this.stillValid(HUB_KEY, stored);
    // Keep the concurrency gate until the actual Whisper job settles even
    // after timeout. A late transcript must never become a new question.
    const expire = () => {
      gone.abort();
      fail(504, "Timed out. Check Nimis.");
    };
    let timer = setTimeout(() => req.destroy(), 8_000);
    let answering = false;
    try {
      const pcm = await readBytes(req, 20 * 32_000);
      clearTimeout(timer);
      if (!valid()) return fail(401, "Connection turned off.");
      // Empty POST checks the connection while the mic is still off.
      if (!pcm.length) {
        const speech = await this.calls.speechState?.() as SpeechState | undefined;
        if (!valid()) return fail(401, "Connection turned off.");
        if (speech?.status === "unavailable") return fail(503, "Install whisper.cpp on the computer and try Dictation in Settings → Voice.");
        return sendJson(res, 200, { ready: true });
      }
      if (pcm.length < 6400 || pcm.length % 2) return fail(400, "Invalid audio.");
      timer = setTimeout(expire, 30_000);
      const transcript = await transcribe(pcm.toString("base64")) as string;
      const current = valid();
      if (!current) return fail(401, "Connection turned off.");
      if (!voiceEnabled()) return fail(503, "Enable Dictation in Nimis → Settings → Voice.");
      const target = this.options.store.getAssistantThread();
      if (target?.id !== assistant.id || target.assistantDisabled) return fail(503, "Check default assistant.");
      this.used(HUB_KEY, current);
      if (/\bstop[\W_]*listen(?:ing|in)?\b/i.test(transcript)) return sendJson(res, 200, { stop: true });
      const text = heardText(transcript);
      if (stopOnly || !text) return sendJson(res, 200, { ignored: true });
      if (text.length > 2000) return fail(413, "Try a shorter question.");
      clearTimeout(timer);
      timer = setTimeout(expire, 55_000);
      this.hubTranscribing = false;
      this.hubAnswering = answering = true;
      const reply = await ask(`${text}\n\n${HUB_HINT}`, gone.signal, "glasses");
      if (!valid()) return fail(401, "Connection turned off.");
      // Put failure first so the G2's shorter preview also carries it.
      sendJson(res, 200, { reply: glassesReply(reply.endsWith(UNFINISHED_NOTE) ? "Unfinished. " + reply : reply) });
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        res.shouldKeepAlive = false;
        return fail(413, "Keep it under 20 seconds.");
      }
      fail(503, answering ? "Check assistant in Nimis." : "Check Dictation in Nimis → Settings → Voice.");
    } finally {
      clearTimeout(timer);
      if (answering) this.hubAnswering = false;
      else this.hubTranscribing = false;
    }
  }

  /**
   * Even G2 glasses' Custom agent: an OpenAI-style chat completions endpoint with the glasses' token as
   * a bearer token. The last user message goes to the assistant (as the voice shortcut's does); the
   * model, any system message and earlier history are ignored. The reply comes back as
   * `choices[0].message.content`, cut short enough for the glasses to show, or as one server-sent
   * event when the client asks to stream.
   *
   * Errors keep their status, and also carry their message as a reply, since the glasses reportedly
   * show only `choices[0].message.content`.
   */
  private async glasses(req: IncomingMessage, res: ServerResponse, route: string | undefined): Promise<void> {
    const fail = (status: number, message: string) => {
      if (res.destroyed || res.writableEnded) return;
      sendJson(res, status, {
        error: { message, type: status >= 500 ? "server_error" : "invalid_request_error" },
        choices: [{ index: 0, message: { role: "assistant", content: message }, finish_reason: "stop" }],
      });
    };
    try {
      await this.handleGlasses(req, res, route, fail);
    } catch {
      // Shown on the glasses. Backend errors can include local paths.
      if (res.headersSent) return void res.destroy();
      fail(500, "Nimis couldn't answer.");
    }
  }

  private async handleGlasses(req: IncomingMessage, res: ServerResponse, route: string | undefined, fail: (status: number, message: string) => void): Promise<void> {
    const stored = this.bearer(req, GLASSES_KEY);
    if (!stored) return fail(401, REFUSED_GLASSES_TOKEN);
    if (req.method === "GET" && route !== "chat/completions") {
      return sendJson(res, 200, { object: "list", data: [{ id: "nimis", object: "model", created: 0, owned_by: "nimis" }] });
    }
    if (req.method !== "POST" || route === "models") return fail(405, "Send the question with POST.");
    if (!this.options.voice) return fail(503, "This Nimis can't take questions from glasses.");
    // As with the voice shortcut, a destination that can't be honored is refused, not retargeted.
    if (new URL(req.url ?? "/", "http://remote").search) return fail(400, "Unsupported destination.");
    let request: unknown;
    try {
      request = JSON.parse(await readBody(req, MAX_GLASSES_BODY));
    } catch (err) {
      res.shouldKeepAlive = false;
      return fail(err instanceof BodyTooLarge ? 413 : 400, err instanceof BodyTooLarge ? "That was too long to send." : "Send a JSON chat completions request.");
    }
    if (request && typeof request === "object" && GLASSES_DESTINATIONS.some((key) => Object.hasOwn(request as object, key))) {
      return fail(400, "Unsupported destination.");
    }
    const question = lastUserText(request);
    const current = this.stillValid(GLASSES_KEY, stored);
    if (!current) return fail(401, REFUSED_GLASSES_TOKEN);
    if (!question) return fail(400, "Nothing was asked.");
    this.used(GLASSES_KEY, current);
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    const answer = glassesReply(await this.options.voice(`${question}\n\n${GLASSES_HINT}`, gone.signal, "glasses"));
    if (res.destroyed || res.writableEnded) return;
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(this.now() / 1000);
    if ((request as { stream?: unknown }).stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: "nimis", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return void res.end(chunk({ role: "assistant", content: answer }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
    }
    sendJson(res, 200, { id, object: "chat.completion", created, model: "nimis", choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }] });
  }

  private async pairPage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET" || req.method === "HEAD") {
      if (this.authenticate(req)) {
        res.writeHead(303, { location: "/", "cache-control": "no-store" });
        res.end();
        return;
      }
      return sendPairPage(res, 200, null);
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "Not allowed." });
    if (!sameOrigin(req)) return sendPairPage(res, 403, "This form has to be sent from this page.");
    let form: URLSearchParams;
    try {
      form = new URLSearchParams(await readBody(req, MAX_FORM_BODY));
    } catch {
      // Too large (or broken off): answer and hang up, without reading the rest.
      res.shouldKeepAlive = false;
      return sendPairPage(res, 413, "That request was too large.");
    }

    const pairing = this.pairing;
    const typed = normalizeCode(form.get("code") ?? "");
    if (!pairing || pairing.expiresAt <= this.now() || !sameText(typed, pairing.code)) {
      if (pairing && --pairing.triesLeft <= 0) this.endPairing();
      return sendPairPage(res, 401, "That code isn't right, or it's no longer valid. Get a new one in Nimis (on the computer running it or a paired device): Settings → Devices → Pair a device.");
    }

    this.endPairing(false);
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    const name = (form.get("name") ?? "").trim().slice(0, MAX_DEVICE_NAME) || `Device ${this.devices().length + 1}`;
    const device: StoredDevice = { id, name, createdAt: this.now(), lastSeenAt: this.now(), tokenHash: sha256(token) };
    this.options.store.setSetting(DEVICES_KEY, [...this.devices(), device]);
    this.changed();

    // Secure when the browser came through HTTPS (tailscale serve, on this Mac); plain HTTP inside the tailnet otherwise.
    const secure = req.headers["x-forwarded-proto"] === "https" && isLoopback(req.socket.remoteAddress);
    // Lax rather than Strict, so following a link to nimis (from Messages, say) arrives signed in. What changes
    // anything is a POST, which Lax keeps the cookie from on other sites, and which also needs this origin and a JSON body.
    const cookie = [`${DEVICE_COOKIE}=${id}.${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${COOKIE_MAX_AGE_S}`, ...(secure ? ["Secure"] : [])];
    res.writeHead(303, { location: "/", "set-cookie": cookie.join("; "), "cache-control": "no-store" });
    res.end();
  }
}

/**
 * The text of the last user message in a chat completions request: a string, or the text parts of a
 * list of parts. "" when there's none.
 */
function lastUserText(request: unknown): string {
  const messages = request && typeof request === "object" && "messages" in request ? request.messages : null;
  if (!Array.isArray(messages)) return "";
  const last = messages.findLast((m: unknown) => !!m && typeof m === "object" && (m as { role?: unknown }).role === "user") as { content?: unknown } | undefined;
  const content = last?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** The pairing page: a plain form, no script. `error` is one of the fixed messages above, never user input. */
function sendPairPage(res: ServerResponse, status: number, error: string | null): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair with Nimis</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  form { width: min(22rem, calc(100vw - 3rem)); display: grid; gap: 0.9rem; }
  h1 { font-size: 1.35rem; margin: 0; }
  p { margin: 0; opacity: 0.75; font-size: 0.95rem; line-height: 1.4; }
  label { display: grid; gap: 0.35rem; font-size: 0.9rem; font-weight: 600; }
  input { font: inherit; font-size: 16px; padding: 0.65rem 0.75rem; border-radius: 0.6rem; border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); background: Canvas; color: CanvasText; }
  #code { font-family: ui-monospace, monospace; font-size: 1.25rem; letter-spacing: 0.15em; text-transform: uppercase; }
  button { font: inherit; font-weight: 600; padding: 0.7rem; border: 0; border-radius: 0.6rem; background: CanvasText; color: Canvas; }
  .error { color: #d33; opacity: 1; }
</style>
</head>
<body>
<form method="post" action="/pair">
  <h1>Pair with Nimis</h1>
  <p>In Nimis, on the computer running it or a device already paired, open Settings → Devices and choose Pair a device, then enter the code it shows.</p>
  ${error ? `<p class="error">${error}</p>` : ""}
  <label>Pairing code <input id="code" name="code" required autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" maxlength="12" autofocus></label>
  <label>Name this device <input name="name" maxlength="${MAX_DEVICE_NAME}" placeholder="My phone"></label>
  <button type="submit">Pair</button>
</form>
</body>
</html>`);
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

/** Serves the built UI (out/renderer) from `root`; nothing outside it. */
export function serveStatic(root: string): (req: IncomingMessage, res: ServerResponse) => void {
  const base = resolve(root);
  return (req, res) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://remote").pathname);
    } catch {
      return sendJson(res, 400, { error: "Bad path." });
    }
    const file = resolve(base, `.${path === "/" ? "/index.html" : path}`);
    let size: number;
    try {
      if (!file.startsWith(base + sep)) throw new Error("outside");
      const stat = statSync(file);
      if (!stat.isFile()) throw new Error("not a file");
      size = stat.size;
    } catch {
      return sendJson(res, 404, { error: "Not found." });
    }
    const type = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
    // Vite names each file in assets after its contents, so a page never has to ask for one again.
    const headers = { "content-type": type, "cache-control": file.startsWith(join(base, "assets") + sep) ? "private, max-age=31536000, immutable" : "no-cache" };
    const zip = /^text\/|json|svg|wasm/.test(type) && acceptsGzip(req);
    res.writeHead(200, { ...headers, ...(zip ? { "content-encoding": "gzip" } : { "content-length": size }) });
    if (req.method === "HEAD") return void res.end();
    // Closes the file if the device goes away partway.
    pipeline([createReadStream(file), ...(zip ? [createGzip()] : []), res], () => {});
  };
}

/** Serves the UI from a running dev server (electron-vite's), for nimis started with `pnpm run dev`. */
export function proxyTo(origin: string): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void fetch(new URL(req.url ?? "/", origin)).then(
      async (upstream) => {
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream", "cache-control": "no-cache" });
        res.end(Buffer.from(await upstream.arrayBuffer()));
      },
      () => sendJson(res, 502, { error: "The dev server isn't answering." }),
    );
  };
}
