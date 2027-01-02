// What a linked computer's thread page may ask of this one (see PAIRED_CALLS). Its calls run the same
// handlers as this computer's own window, once this has checked who asks, what about and with what. Nothing
// about a thread hidden from other computers is answered or changed, and answers go through desktopView.

import { buildAction } from "./buildAction";
import { mergeRevision } from "@shared/readyMerges";
import { LINKED_CLIENT } from "./linkedQuestions";
import { dashboardAction } from "@shared/dashboardReview";
import { linkedDashboard, validateReview } from "./linkedDashboard";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { type AttachmentUpload, type CommitPrDraft, EFFORT_LEVELS, base64Bytes, MAX_ATTACHMENTS, MAX_INLINE_MESSAGE_BYTES, MAX_INLINE_UPLOAD_BYTES, NO_PROJECT, PERMISSION_MODES, type Settings, type Thread, type ThreadQueue } from "@shared/types";
import { localImageSource, localLinkPath } from "@shared/localLink";
import { COMPUTER_SETTINGS, type ComputerSettings, PAIRED_ARGUMENTS_BYTES, PAIRED_CHUNK_BYTES, PAIRED_DOWNLOAD_BYTES, pairedRule, type PairedCall, type PairedFetch } from "@shared/pairedCalls";
import type { PromptTemplate } from "@shared/templates";
import type { SideExchange } from "@shared/sideChat";
import type { Handlers } from "@shared/apiCalls";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { withinFolder } from "./insideFolder";

type Call = PairedFetch | PairedCall;

const word = z.string().min(1).max(4096);
const text = z.string().max(200_000);
const count = z.number().int().nonnegative();
const none = z.tuple([]);
const on = z.tuple([z.boolean()]);
const provider = z.enum(["claude", "codex"]);
const effort = z.enum(EFFORT_LEVELS.map((e) => e.value) as [string, ...string[]]);
const mode = z.enum(PERMISSION_MODES.map((m) => m.value) as [string, ...string[]]);
const role = z.enum(["implementing", "reviewing"]);
const plainNames = z.array(count).max(32000);
/** Files come ahead in pieces: a request has no room for one. */
const staged = z.strictObject({ kind: z.literal("staged"), name: word, upload: word, size: count });
const uploads = z.array(staged).max(MAX_ATTACHMENTS);
/** One the message has already. saveAttachments only takes those. */
const kept = z.union([
  z.strictObject({ kind: z.literal("image"), name: z.string(), mediaType: z.string(), file: z.string() }),
  z.strictObject({ kind: z.literal("file"), name: z.string(), size: count, path: z.string() }),
]);

/** Each call's arguments, without the thread it's about. */
const review = z.strictObject({ threadId: word, ref: word, revision: text, afterEdit: word.optional(), mark: count.optional(), markId: word.optional(), notReady: z.boolean().optional(), question: z.boolean().optional() });
const reply = z.strictObject({
  written: z.literal(true).optional(),
  text,
  choice: text.optional(),
  viewing: word.optional(),
  target: z.union([
    review,
    z.strictObject({ stack: z.array(review).min(1).max(50) }),
    z.strictObject({ version: text, report: count.optional(), conflict: review.optional() }),
    z.strictObject({ outcome: word, revision: count }),
    z.strictObject({ suggestion: word, revision: count }),
  ]),
});

export const ARGS = {
  dashboardReply: z.tuple([z.union([reply, z.strictObject({workers: z.array(review).min(1).max(50), instruction: word, received:z.number().int().nonnegative()})])]),
  dashboardDescription:z.tuple([review]),
  latestReply:none,
  readyConflicts:none,
  answerDashboardItem:z.tuple([word,z.strictObject({revision:count,choice:text.nullable(),note:text.optional(),client:word.optional(),replaces:word.optional()})]),
  resendDashboardAnswer:z.tuple([word]),
  dismissDashboardItem:z.tuple([word,count.optional()]),
  organizeOutcome:z.tuple([word,count,z.enum(["save","restore","try","ready"])]),
  reopenDashboardItem:z.tuple([word]),
  startDashboardItem:z.tuple([word,count]),
  // Ones left out before the last arrive as null.
  sendMessage: z.tuple([text, uploads.nullish(), z.boolean().nullish(), plainNames.nullish(), z.boolean().optional()]),
  resendMessage: z.tuple([word]),
  startUpload: z.tuple([count]),
  uploadChunk: z.tuple([word, count, z.string().max(Math.ceil(PAIRED_CHUNK_BYTES / 3) * 4)]),
  cancelUpload: z.tuple([word]),
  toolImage: z.tuple([word]),
  readAttachment: z.tuple([word]),
  previewAttachment: z.tuple([word]),
  previewLocalImage: z.tuple([z.union([word, z.strictObject({ linked: word })])]),
  previewLocalFile: z.tuple([word]),
  composerCommands: none,
  updateQueuedMessage: z.tuple([word, z.strictObject({
    plainNames: plainNames.optional(), editor: word, text: text.optional(), editing: z.boolean().optional(),
    attachments: z.array(z.union([staged, kept])).max(MAX_ATTACHMENTS).optional(),
  })]),
  removeQueuedMessage: z.tuple([word]),
  reorderQueue: z.tuple([z.array(word).max(10_000)]),
  sendQueuedMessage: z.tuple([word, z.enum(["steer", "now", "scheduled"])]),
  pauseQueue: none,
  resumeQueue: none,
  interruptThread: z.tuple([z.boolean(), count.optional()]),
  stopTask: z.tuple([word]),
  backgroundTask: z.tuple([word]),
  setPermissionMode: z.tuple([mode]),
  setEffort: z.tuple([effort]),
  setModel: z.tuple([word]),
  previewProviderSwitch: z.tuple([provider]),
  switchProvider: z.tuple([z.strictObject({ provider, model: word.optional(), effort: effort.optional() })]),
  previewRollback: z.tuple([count]),
  rollBack: z.tuple([count, z.string().max(4096)]),
  startNewSession: none,
  providerStatus: none,
  createThread: z.tuple([z.strictObject({
    prompt: text, attachments: uploads.optional(), title: z.string().max(4096).optional(), workspace: z.enum(["local", "worktree"]).optional(),
    provider: provider.optional(), model: word.optional(), permissionMode: mode.optional(), effort: effort.optional(),
    workerRole: z.strictObject({ id: word, updatedAt: z.number() }).optional(),
    fork: z.strictObject({ threadId: word, seq: count }).optional(),
  })]),
  renameThread: z.tuple([z.string().max(32000)]),
  regenerateTitle: none,
  settleThread: none,
  unsettleThread: none,
  setAutoSettle: on,
  snoozeThread: z.tuple([z.number().positive()]),
  unsnoozeThread: none,
  deleteThread: on,
  addLink: z.tuple([word, role.optional()]),
  removeLink: z.tuple([word]),
  setLinkRole: z.tuple([word, role]),
  setAutoReview: z.tuple([word, z.boolean()]),
  setConflictResolution: z.tuple([word, z.boolean()]),
  getStorage: z.tuple([z.boolean().optional()]),
  removeDiskWorktree: z.tuple([word]),
  openThreadIn: z.tuple([z.enum(["editor", "terminal", "finder"])]),
  listTemplates: none,
  getSettings: none,
  buildQueue: none,
  controlBuild: z.tuple([buildAction]),
  getUsage: none,
  getChanges: none,
  getFileDiff: z.tuple([z.enum(["committed", "uncommitted"]), word, z.boolean()]),
  reviewCommits: none,
  reviewList: z.tuple([word]),
  reviewFile: z.tuple([z.strictObject({
    source: word, path: word, untracked: z.boolean().optional(), revision: word.optional(),
    separateDeletion: z.boolean().optional(), knownBinary: z.string().max(4096).optional(),
  })]),
  viewedPaths: none,
  setViewed: z.tuple([word, z.string().nullable(), z.string().max(64).optional()]),
  draftCommitPr: z.tuple([z.boolean().optional()]),
  commitAndPr: z.tuple([z.strictObject({ commitMessage: text, title: text, body: text, draft: z.boolean() })]),
  sideChat: none,
  askSideChat: z.tuple([text]),
  stopSideChat: none,
  closeSideChat: none,
  navigateBrowser: z.tuple([z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("url"), url: word }), z.strictObject({ kind: z.enum(["back", "forward", "reload"]) }),
  ])]),
  closeBrowser: none,
  setBrowserViewport: z.tuple([z.union([z.enum(["desktop", "fit"]), z.number().int().positive()])]),
  spokenBrief: z.tuple([count]),
} satisfies Record<Call, z.ZodType>;

/** Files on their way, which belong to no thread yet. */
const UPLOADS: ReadonlySet<Call> = new Set<Call>(["startUpload", "uploadChunk", "cancelUpload"]);
/** Whether a call names a thread, or something of one, that has to be shared. A new thread's project is checked with the rest of it. */
const ofThread = (call: Call) => call !== "createThread" && !UPLOADS.has(call) && pairedRule(call).where !== "none";

/** The settings a linked computer's pages go by, or `only` some of them. The rest stay here. */
export const computerSettings = (all: Settings, only: readonly (keyof ComputerSettings)[] = COMPUTER_SETTINGS) =>
  Object.fromEntries(only.map((key) => [key, all[key]])) as Partial<ComputerSettings>;

/** Why a request couldn't be read, in words. Linked computers can run different versions. */
export const unreadable = (error: z.ZodError) => new Error(error.issues.some((i) => i.code === "too_big" && i.origin === "string")
  ? "That's too long for a linked computer." : "The linked computer couldn't read this request. Check that both run the same version of Nimis.");

/** What's said about a hidden thread as well as a missing one. */
export const UNAVAILABLE = "Thread unavailable on the owning computer.";

export class PairedCalls {
  constructor(private readonly b: Backend, private readonly store: Store, private readonly control: boolean) {}

  /**
   * Checks a call and carries it out. Arguments too long for a request come ahead as an upload, whose id
   * `given` is. `recheck` throws once the asking computer's access has changed. `questionTrust` names that
   * computer, for the questions of a thread it starts.
   */
  async run(id: string, call: Call, given: unknown[] | string, recheck: () => void, questionTrust?: string): Promise<unknown> {
    if (pairedRule(call).access !== "view" && !this.control) throw new Error("View only on the owning computer.");
    let sent: unknown = given;
    if (typeof given === "string") {
      const data = this.b.readUpload(given, PAIRED_ARGUMENTS_BYTES);
      this.b.cancelUpload(given);
      if (!data) throw new Error("This didn't all arrive on the linked computer. Try again.");
      try { sent = JSON.parse(data.toString()); } catch { sent = null; }
    }
    const { data: args, error } = (ARGS[call] as z.ZodType<unknown[]>).safeParse(sent);
    if (error) throw unreadable(error);
    const about = () => {
      if (ofThread(call) && !this.shared(id)) throw new Error(UNAVAILABLE);
    };
    recheck();
    about();
    try {
      const value = await this.carryOut(id, call, args, recheck, questionTrust);
      // It may have been hidden meanwhile. Deleting it leaves nothing to hide.
      if (call !== "deleteThread") about();
      return this.shown(id, call, value);
    } catch (error) {
      if (ofThread(call) && this.b.desktopView.hidden(id)) throw new Error(UNAVAILABLE);
      throw new Error(this.b.desktopView.problem(error instanceof Error ? error.message : String(error)));
    }
  }

  private shared(id: string): Thread | undefined {
    return this.b.desktopView.hidden(id) ? undefined : this.b.getThread(id);
  }

  private async carryOut(id: string, call: Call, args: unknown[], recheck: () => void, questionTrust?: string): Promise<unknown> {
    const handlers = this.b.handlers;
    if (!handlers) throw new Error("Not available on the owning computer yet.");
    const run = (...all: unknown[]) => (handlers[call] as (...args: unknown[]) => unknown)(...all);
    if (UPLOADS.has(call)) return run(...args);
    const view = this.b.desktopView;
    const board = () => linkedDashboard(this.b, view.threads(this.b.pollThreads()), this.store.hasHiddenThreads()).snapshot;
    if (call === "readyConflicts") {
      const pairs = (await run()) as string[];
      const visible = view.threads(this.b.pollThreads());
      const refs = new Set(visible.flatMap((t) => t.links.map((l) => mergeRevision(l))));
      return pairs.filter((pair) => pair.split("\n").every((r) => refs.has(r)));
    }
    if (call === "dashboardDescription") {
      const [target] = args as Parameters<Handlers["dashboardDescription"]>;
      if (target.threadId !== id) throw Error(UNAVAILABLE);
      return run(target);
    }
    if (call === "dashboardReply") {
      const [input] = args as [import("@shared/dashboardReview").ReplyInput | {workers:import("@shared/dashboardReview").ReviewTarget[];instruction:string;received:number}];
      if ("workers" in input) {
        if (input.workers[0].threadId !== id || input.workers.some(w=>w.threadId==="external")) throw Error(UNAVAILABLE);
        validateReview(input.workers,view.threads(this.b.pollThreads()),board(),false);
        this.b.linkedStackInstructions(input.workers,input.instruction, Math.min(Date.now(), input.received));
        return;
      }
      const { target } = input;
      if ("outcome" in target || "suggestion" in target) {
        const key = "outcome" in target ? target.outcome : target.suggestion;
        if (!board().items.some((i) => i.id === key && i.threadId === id)) throw Error(UNAVAILABLE);
      }
      if ("stack" in target || "ref" in target) {
        validateReview(
          "stack" in target ? target.stack : [target],
          view.threads(this.b.pollThreads()),
          this.b.getDashboard(),
          !input.written && dashboardAction(id, input).ship,
        );
        return this.b.dashboardReply(id, input, true);
      }
      return this.b.dashboardReply(id, input);
    }
    if (call === "latestReply") {
      const result = this.b.latestReply(id);
      if (!result) return null;
      return {
        ...result,
        text: view.quotes(result.text),
        error: result.error && view.problem(result.error),
        about: this.store.hasHiddenThreads() ? undefined : result.about,
      };
    }
    if (
      call === "answerDashboardItem" ||
      call === "resendDashboardAnswer" ||
      call === "dismissDashboardItem" ||
      call === "organizeOutcome" ||
      call === "reopenDashboardItem" ||
      call === "startDashboardItem"
    ) {
      const snapshot = board();
      const item = [...snapshot.items, ...snapshot.closed].find(
        (i) => i.threadId === id && (call === "resendDashboardAnswer" ? i.answer?.id : i.id) === args[0],
      );
      if (!item) throw Error(UNAVAILABLE);
      const result = await (call === "answerDashboardItem"
        ? run({ ...(args[1] as object), id: item.id, client: LINKED_CLIENT }, "Linked computer")
        : call === "resendDashboardAnswer" ? this.b.dashboard.resend(item.answer!.id, true) : run(...args));
      if (call === "startDashboardItem") {
        const thread = result as Thread;
        if (!this.shared(thread.id)) throw Error("Started on the owning computer. The new thread is hidden there.");
        return view.thread(thread);
      }
      if (!result) return;
      const updated = board();
      const current = [...updated.items, ...updated.closed].find((i) => i.id === item.id);
      if (!current) throw Error(UNAVAILABLE);
      return call === "answerDashboardItem" ? { status: (result as { status: string }).status, item: current } : current;
    }
    if (pairedRule(call).where === "part") {
      if (this.store.getQueued(args[0] as string)?.threadId !== id) throw new Error("That message isn't in the queue any more.");
      if (call !== "updateQueuedMessage") return run(...args);
      const [message, patch] = args as Parameters<Handlers["updateQueuedMessage"]>;
      // Saving what was shown there would lose what it was shown without.
      if (patch.text !== undefined && this.b.desktopView.queue(this.b.getQueue(id)).items.find((m) => m.id === message)?.text !== this.store.getQueued(message)?.text)
        throw new Error("Part of this message isn't shown on linked computers. Edit it on the thread's own computer.");
      return this.attaching(patch.attachments, (attachments) => run(message, { ...patch, ...(attachments && { attachments }) }));
    }
    if (call === "buildQueue") return this.b.buildQueue(true);
    if (call === "controlBuild") return this.b.controlBuild(args[0], true, recheck);
    if (call === "getUsage") return this.b.usageForLinked();
    if (pairedRule(call).where === "none") return call === "providerStatus" ? run(true) : run();
    switch (call) {
      case "sendMessage": {
        const [message, files, duringSetup, names, later] = (args as unknown[]).map((arg) => arg ?? undefined) as [string, AttachmentUpload[]?, boolean?, number[]?, boolean?];
        // Steer was chosen there, so whatever waits in the queue, it goes into the turn if that takes messages.
        const steer = later === false && !duringSetup;
        return this.attaching(files, (attachments) => (steer && this.b.steerFromDesktop(id, message, names, attachments)) || run(id, message, attachments, duringSetup, names, later));
      }
      case "createThread": {
        const input = args[0] as Omit<Parameters<Handlers["createThread"]>[0], "projectId">;
        if (this.b.desktopView.hidden(id)) throw new Error("Project unavailable on the owning computer.");
        if (input.fork && !this.shared(input.fork.threadId)) throw new Error(UNAVAILABLE);
        if (id === NO_PROJECT && input.workspace === "worktree") throw new Error("Choose a project for a worktree.");
        // Visible, whatever the setting here, or whoever asked for it couldn't reach it.
        const thread = await this.attaching(input.attachments, (attachments) =>
          this.b.createThread({ ...input, attachments, projectId: id, hideFromComputers: false, fromUser: true }, undefined, [], recheck, undefined, { questionTrust }));
        return thread.id;
      }
      case "deleteThread":
        if (this.b.getThread(id)?.assistant) throw new Error("An assistant can only be removed on its own computer.");
        return run(id, ...args);
      case "getStorage":
        return run({ threadId: id }, ...args);
      case "removeDiskWorktree":
        if (args[0] !== this.b.getThread(id)?.worktreePath) throw new Error("That isn't this thread's worktree.");
        return run(...args);
      case "previewLocalImage": {
        const [src] = args as Parameters<Handlers["previewLocalImage"]>;
        const at = localImageSource(typeof src === "string" ? src : src.linked);
        const root = at?.base === "thread" ? this.b.getThread(id)?.cwd : at?.base === "home" ? homedir() : "";
        this.checkPath(id, at && root !== undefined ? root + at.path : undefined);
        return run(src, id);
      }
      case "previewLocalFile": {
        const [url] = args as [string];
        this.checkPath(id, localLinkPath(url) ?? undefined);
        return run(url);
      }
      case "navigateBrowser": {
        const to = args[0] as Parameters<Handlers["navigateBrowser"]>[1];
        // As the browser reads it, whatever the spelling. One that's no address is refused there.
        const url = to.kind === "url" && URL.canParse(to.url) ? new URL(to.url) : null;
        if (url?.protocol === "file:") {
          url.search = url.hash = "";
          const path = localLinkPath(url.href);
          if (!path) throw new Error("That file can't be opened from another computer.");
          this.checkPath(id, path);
        }
        return run(id, to);
      }
      default:
        return run(id, ...args);
    }
  }

  /**
   * Refuses a file that belongs to a hidden thread: in a folder only it works in, or among what Nimis keeps
   * for it. A worktree left by a deleted thread may have been a hidden one's. The reading that follows takes any spelling of a path, so this has to as well.
   */
  private checkPath(id: string, path: string | undefined): void {
    if (!path || !this.store.hasHiddenThreads()) return;
    const real = (p: string) => {
      try { return realpathSync.native(p); } catch { return p; }
    };
    const file = real(path);
    const asking = this.b.getThread(id);
    // Threads here share these folders, whichever of them are hidden.
    const shared = [...this.b.listProjects().map((p) => p.path), asking?.worktreePath ?? asking?.cwd].flatMap((p) => (p ? [real(p)] : []));
    const threads = this.store.listThreads(undefined, true);
    const hidden = threads.some((t) => {
      const folder = t.worktreePath ?? t.cwd;
      if (!folder || !this.b.desktopView.hidden(t.id)) return false;
      return (t.worktreePath || !shared.includes(real(folder))) && withinFolder(file, real(folder));
    });
    const left = () => withinFolder(file, real(this.b.getSettings().worktreesDir))
      && !threads.some((t) => t.worktreePath && !this.b.desktopView.hidden(t.id) && withinFolder(file, real(t.worktreePath)));
    if (hidden || left() || this.b.desktopView.mentions(file)) throw new Error("That file isn't shared with linked computers.");
  }

  /**
   * Attaches files that came in pieces as the window here would have: small ones inline, so an image goes to
   * the session as an image. The pieces go once it worked, and stay for another try if it didn't.
   */
  private async attaching<T, A>(files: A[] | undefined, use: (files: (A | AttachmentUpload)[] | undefined) => Promise<T> | T): Promise<T> {
    const inlined: string[] = [];
    let room = MAX_INLINE_MESSAGE_BYTES;
    const ready = files?.map((file): A | AttachmentUpload => {
      const { kind, upload, name, size } = file as Partial<Extract<AttachmentUpload, { kind: "staged" }>>;
      if (kind !== "staged" || !upload || size! > MAX_INLINE_UPLOAD_BYTES || size! > room) return file;
      const data = this.b.readUpload(upload, MAX_INLINE_UPLOAD_BYTES);
      if (data === null) return file;
      room -= data.length;
      inlined.push(upload);
      return { kind: "upload", name: name!, mediaType: "", data: data.toString("base64") };
    });
    const result = await use(ready);
    for (const id of inlined) this.b.cancelUpload(id);
    return result;
  }

  /** What the other computer gets of an answer. */
  private shown(id: string, call: Call, value: unknown): unknown {
    const view = this.b.desktopView;
    switch (call) {
      // These answer why it can't be done, rather than failing, and a hidden thread can be why.
      case "previewRollback":
      case "previewProviderSwitch": {
        // Nor which account it would go to.
        const { account: _, ...shown } = value as { blocked: string | null; account?: string };
        return shown.blocked ? { ...shown, blocked: view.problem(shown.blocked) } : shown;
      }
      // It says why the text wasn't written for the user, which can be the account.
      case "draftCommitPr": {
        const draft = value as CommitPrDraft;
        return draft.note ? { ...draft, note: view.problem(draft.note) } : draft;
      }
      case "pauseQueue": return view.queue(value as ThreadQueue);
      case "sideChat": return (value as SideExchange[]).map((e) => ({ ...e, question: view.quotes(e.question), answer: view.quotes(e.answer), ...(e.error && { error: view.problem(e.error) }) }));
      // Global ones and the project's own.
      case "listTemplates": return (value as PromptTemplate[]).filter((t) => t.projectId === null || (t.projectId === id && !view.hidden(id)));
      case "getSettings": return computerSettings(value as Settings);
      case "readAttachment":
        if (base64Bytes(value as string) > PAIRED_DOWNLOAD_BYTES) throw new Error("That file is too big to open from another computer.");
        return value;
      default: return value;
    }
  }
}
