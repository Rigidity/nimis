// `window.nimis` for threads on linked computers too. A call that names such a thread (see pairedId.ts) goes
// to its computer, so the thread page's components work there unchanged, and so will new ones. A call that
// can't go there fails: it's never carried out on this computer instead. One that names no thread or project,
// like getSettings, is about this computer, so shared pages take its value as a prop or use `fetchThere`.

import { dashboardAction } from "@shared/dashboardReview";
import { pairedItem } from "./dashboard/combined";
import type { DashboardItem, DashboardResult } from "@shared/dashboard";
import { operationId } from "@/operationId";
import type { DesktopRequest, DesktopResponse, DesktopState } from "@shared/desktop";
import { type PAIRED_CALLS, PAIRED_CALLS_FEATURE, PAIRED_CHUNK_BYTES, pairedRule, type PairedCall, type PairedFetch } from "@shared/pairedCalls";
import type { AttachmentInput, BackendEvent, NimisApi, QueuedMessagePatch, Thread } from "@shared/types";
import { blobBase64 } from "./attachmentFiles";
import { AlreadyShown, errorText, NoAnswer } from "./errors";
import { pairedId, pairedPart, pairedRef, type PairedRef } from "./pairedId";
import { PairedSession } from "./pairedSession";
import { computerName } from "./sidebarLayout";

/** What the pages of a linked computer's threads need to know about it. */
export interface PairedHost {
  name: string;
  /** Nothing can be done there now. An unconfirmed message only holds others back. */
  blocked: boolean;
  offline: boolean;
  /** It only shares its threads to be read. */
  viewOnly: boolean;
  /** The thread's running turn takes messages now. */
  canSteer?: boolean;
  /** Why it can't be reached, to tell the user. */
  notice?: string;
  /** A message that may or may not have arrived, until the user says they've checked. Nothing else is sent meanwhile. */
  unconfirmed?: { text: string; onChecked: () => void };
}

let peers: readonly DesktopState[] = [];
let host: NimisApi | undefined;
const sessions = new Map<string, PairedSession>();
const listeners = new Set<(event: BackendEvent) => void>();
const emit = (event: BackendEvent) => {
  for (const listener of [...listeners]) listener(event);
};

/** Whether the computer takes the thread page's calls. An older one gets the simpler page (see PairedConversation). */
export const takesCalls = (peer: Pick<DesktopState, "features"> | undefined): boolean => !!peer?.features.includes(PAIRED_CALLS_FEATURE);

/** Sessions kept for going back to a thread, besides the ones on screen. */
const KEPT = 5;

/** A queued message's editor here, while its changes are on their way to the message's computer (see changeQueued). */
interface QueuedEdit {
  message: string;
  editor: string;
  /** Its computer may hold the message for the editor. */
  held: boolean;
  /** The editor is open. If it isn't, a held message is let go of, or it would be held for good. */
  open: boolean;
  /** How many more times it's asked to let go, and again once it was away: an error doesn't say whether it refused or was just gone. */
  tries: number;
  /** How many times it was opened or closed. */
  turns: number;
  /** Changes not answered yet. */
  waiting: number;
  /** Saves that haven't been sent yet, which Cancel can still take back. */
  unsent: Set<QueuedMessagePatch>;
  /** Settles with the last change. */
  last: Promise<void>;
}
const edits = new Map<string, QueuedEdit>();
const editKey = (message: string, editor: string) => `${message} ${editor}`;
const TRIES = 3;
/** When it's asked again if nothing else has the app look at the linked computers. */
const RELEASE_RETRY_MS = 2500;
function release(): void {
  for (const [key, edit] of edits) {
    if (edit.waiting) continue;
    const { trustId } = pairedRef(edit.message)!;
    if (!peerOf(trustId)) edits.delete(key);
    else if (!reachable(trustId)) edit.tries = TRIES;
    else if (edit.tries > 0) void changeQueued(pairedRef(edit.message)!, edit.message, { editor: edit.editor, editing: false }, edit.tries - 1).catch(() => {});
  }
}

/** Settles as the window closes, when nothing can wait any longer. */
let leaving: Promise<void>, leave: () => void;
const stay = () => (leaving = new Promise((done) => (leave = done)));
stay();
const LEFT = "nimis.leftQueueEdits";
/** Takes over the editors of windows that closed before their messages were known to be let go. */
function takeLeft(): void {
  try {
    const kept = globalThis.localStorage.getItem(LEFT);
    if (!kept) return;
    const left = JSON.parse(kept) as [message: string, editor: string][];
    globalThis.localStorage.removeItem(LEFT);
    for (const [message, editor] of left) if (pairedRef(message) && !edits.has(editKey(message, editor))) edits.set(editKey(message, editor), { message, editor, held: true, open: false, tries: TRIES, turns: 0, waiting: 0, unsent: new Set(), last: Promise.resolve() });
  } catch {
    // Without storage, only what was sent as the window closed lets go.
  }
}
function keepLeft(): void {
  // One that was asked often enough has most likely been sent or removed.
  const left = [...edits.values()].filter((edit) => edit.waiting || edit.tries > 0);
  if (!left.length) return;
  try {
    const before = JSON.parse(globalThis.localStorage.getItem(LEFT) ?? "[]") as unknown[];
    globalThis.localStorage.setItem(LEFT, JSON.stringify([...before, ...left.map((edit) => [edit.message, edit.editor])]));
  } catch {
    // As above.
  }
}

/** Takes back a save of a linked thread's queued message that waits to be sent. False if it's on its way, as one here always is. */
export function withdrawSave(message: string, editor: string): boolean {
  const edit = edits.get(editKey(message, editor));
  const waiting = !!edit?.unsent.size;
  edit?.unsent.clear();
  return waiting;
}

/** Opens or closes a queued message's editor, or saves it, which closes it. One change at a time, as they could arrive in any order. */
async function changeQueued(ref: PairedRef, message: string, patch: QueuedMessagePatch, tries = TRIES): Promise<void> {
  const { editor, editing } = patch;
  const key = editKey(message, editor);
  const edit = edits.get(key) ?? { message, editor, held: !editing, open: true, tries, turns: 0, waiting: 0, unsent: new Set(), last: Promise.resolve() };
  edits.set(key, edit);
  if (editing !== undefined) Object.assign(edit, { open: editing, tries, turns: edit.turns + 1 });
  const turn = edit.turns;
  const earlier = edit.last;
  let settled!: () => void;
  edit.last = new Promise((done) => (settled = done));
  edit.waiting++;
  if (editing === undefined) edit.unsent.add(patch);
  await Promise.race([earlier, leaving]);
  try {
    // It was opened or closed again while this waited, which is all that counts.
    if (editing !== undefined && edit.turns !== turn) return;
    if (editing === undefined && !edit.unsent.delete(patch)) return;
    await act(ref, "updateQueuedMessage", [ref.part, { ...patch, ...(patch.attachments && { attachments: ownFiles(ref, patch.attachments) }) }]);
    edit.held = !!editing;
  } catch (error) {
    if (editing && error instanceof NoAnswer) edit.held = true;
    if (editing && edit.turns === turn) edit.open = false;
    throw error;
  } finally {
    settled();
    if (!--edit.waiting) {
      if (edit.held && !edit.open) setTimeout(release, RELEASE_RETRY_MS);
      else edits.delete(key);
    }
  }
}

/** The linked computers as they were last heard from. Reads and calls go by these. */
export function setPairedPeers(next: readonly DesktopState[]): void {
  // The app says so each time it renders, which mustn't use up the tries.
  if (next !== peers) {
    peers = next;
    // None are known until the app has asked, which doesn't mean they aren't linked.
    if (next.length) takeLeft();
    release();
  }
  for (const [thread, session] of sessions) {
    const { trustId, id } = pairedRef(thread)!;
    const peer = peerOf(trustId);
    // Unlinked, or the thread isn't shared any more.
    if (!session.isOpen && (!peer || (peer.online && !peer.directory?.threads.some((t) => t.id === id)))) sessions.delete(thread);
  }
}

const peerOf = (trustId: string) => peers.find((p) => p.trustId === trustId);
const reachable = (trustId: string) => {
  const peer = peerOf(trustId);
  return !!peer?.online && !!peer.directory;
};

/** What a linked computer is called in the pages of its threads: as in the sidebar. */
export const machineName = (peer: DesktopState | undefined): string => (peer ? computerName(peer, peers) : "the linked computer");

/** What the thread's computer is called, or null for a thread on this one. */
export function decisionOwner(threadId: string) {
  const ref = pairedRef(threadId);
  if (!ref) return;
  const p = peerOf(ref.trustId);
  return { trustId: ref.trustId, device: p?.device ?? "", grant: p?.directory?.grant, disabled: !p?.online || !p.directory?.control };
}

export function machineOf(threadId: string | null | undefined): string | null {
  const ref = pairedRef(threadId);
  return ref && machineName(peerOf(ref.trustId));
}

/** Whether a control that makes this call belongs on the thread's page: one on a linked computer can't take them all. */
export const offered = (threadId: string, call: keyof typeof PAIRED_CALLS): boolean => !pairedRef(threadId) || pairedRule(call).access !== false;

async function ask(ref: Pick<PairedRef, "trustId">, request: DesktopRequest): Promise<DesktopResponse> {
  const peer = peerOf(ref.trustId);
  if (!host || !peer?.online || !peer.directory) throw new Error(`${machineName(peer)} is offline.`);
  try {
    return await host.desktop({ op: "thread", device: peer.device!, trustId: ref.trustId, grant: peer.directory.grant, request });
  } catch (err) {
    const [text, name] = [errorText(err), machineName(peer)];
    // It says these as if to someone in front of it.
    throw /\bSettings\b|computer (?:Nimis runs on|running Nimis)/.test(text) && !text.includes(name) ? new Error(`On ${name}: ${text}`) : err;
  }
}

export function pairedSession(threadId: string): PairedSession {
  const ref = pairedRef(threadId);
  if (!ref) throw new Error("This thread isn't on a linked computer.");
  let session = sessions.get(ref.thread);
  if (!session) {
    const spare = [...sessions].filter(([, s]) => !s.isOpen);
    for (const [id] of spare.slice(0, Math.max(0, spare.length - KEPT + 1))) sessions.delete(id);
    sessions.set(ref.thread, (session = new PairedSession(ref.trustId, ref.id, (request) => ask(ref, request), emit)));
  }
  return session;
}

/** The operating system of the thread's computer, or null when it isn't known. Undefined for a thread on this one. */
export function pairedPlatform(threadId: string): string | null | undefined {
  const ref = pairedRef(threadId);
  return ref ? (sessions.get(ref.thread)?.get().conversation?.page?.platform ?? null) : undefined;
}

/** Asks the computer of a linked thread or project (`about`) something that isn't about that alone. */
export async function fetchThere<K extends PairedFetch>(about: string, call: K): Promise<Awaited<ReturnType<NimisApi[K]>>> {
  const ref = pairedRef(about)!;
  return (await ask(ref, { kind: "fetch", id: ref.id, call, args: [] })).value as Awaited<ReturnType<NimisApi[K]>>;
}

/** The linked thread or project a call is about, or null for one on this computer. Only looks where ids go, never in what the user wrote. */
function subject(name: string, args: readonly unknown[]): PairedRef | null {
  const named = (value: unknown) => {
    const { threadId, projectId } = (value ?? {}) as { threadId?: unknown; projectId?: unknown };
    return pairedRef(threadId) ?? pairedRef(projectId);
  };
  if(name==="answerDashboardItem") return pairedRef((args[0] as {id:string}).id) ?? pairedRef(args[0]);
  const { where } = pairedRule(name);
  if (where === "first" || where === "part") return pairedRef(args[0]);
  if (where === "last") return pairedRef(args.at(-1));
  if (where === "input") return named(args[0]);
  // Not meant for a linked thread, so wherever one is named, it's refused.
  return args.map((value) => pairedRef(value) ?? named(value)).find((ref) => ref) ?? null;
}

/** What the thread's computer calls something of the thread's. Throws for another thread's: it would mean nothing there, or something else. */
function ownPart(ref: PairedRef, id: string): string {
  const other = pairedRef(id);
  if (other?.thread !== ref.thread || !other.part) throw new Error("That isn't part of this thread.");
  return other.part;
}

const UNSURE = "nimis.unsure";
/** Kept with the drafts, which hold the unsent copies (see drafts.ts), so that Nimis starting again doesn't offer those as never sent. */
const unsureOf = new Map<string, string>((() => {
  try {
    return Object.entries(JSON.parse(globalThis.localStorage.getItem(UNSURE) ?? "{}") as Record<string, string>);
  } catch {
    return [];
  }
})());
const unsureListeners = new Set<() => void>();
/**
 * What may or may not have arrived, until the user says they've checked: a thread's last message, by its id, and a new
 * thread, by startKey. Kept apart from the pages and sessions, which come and go.
 */
export const unsure = {
  subscribe: (listener: () => void) => {
    unsureListeners.add(listener);
    return () => void unsureListeners.delete(listener);
  },
  get: (key: string): string | null => unsureOf.get(key) ?? null,
  /** Null once the user has checked. */
  set: (key: string, text: string | null) => {
    if (text) unsureOf.set(key, text);
    else unsureOf.delete(key);
    try {
      globalThis.localStorage.setItem(UNSURE, JSON.stringify(Object.fromEntries(unsureOf)));
    } catch {
      // Then it's known until Nimis is closed.
    }
    for (const listener of unsureListeners) listener();
  },
  /** Drops those of computers that aren't linked any more. */
  pruneUnlinked: (trustIds: ReadonlySet<string>) => {
    for (const key of [...unsureOf.keys()]) if (!trustIds.has(pairedRef(key.replace(START, ""))!.trustId)) unsure.set(key, null);
  },
};
const START = "start:";
/** A new thread's, by the project it's for or the thread it forks. */
export const startKey = (about: string) => START + about;

/** For a call that would do something twice if one that may have arrived were made again. */
interface Once {
  /** What's kept in `unsure`, and what it says. */
  key: string;
  unsure: string;
  /** Why it isn't made again until the user has checked. */
  first: string;
}
const message = (ref: PairedRef): Once => ({
  key: ref.thread,
  unsure: `Your last message may or may not have reached ${machineName(peerOf(ref.trustId))}. Look for it in the chat or its queue. If it’s there, clear any unsent copy here. Then choose I’ve checked.`,
  first: "Check on your last message before sending another.",
});

async function act(ref: PairedRef, call: PairedCall, args: unknown[], { once, lost }: { once?: Once; /** What it says when contact is lost. */ lost?: string } = {}): Promise<unknown> {
  if (once && unsure.get(once.key)) throw new Error(once.first);
  const session = sessions.get(ref.thread);
  try {
    const answer = await ask(ref, { kind: "call", id: ref.id, operation: operationId(), call, ...(await carried(ref, call, args)) });
    if (answer.unconfirmed && once) {
      unsure.set(once.key, once.unsure);
      throw new AlreadyShown(once.unsure);
    }
    if (answer.unconfirmed) throw new NoAnswer(lost ?? `Contact with ${machineName(peerOf(ref.trustId))} was lost, so this may or may not have happened. Check there before trying again.`);
    return answer.outcome?.state === "done" ? answer.outcome.value : undefined;
  } finally {
    if (session?.isOpen) session.poke();
  }
}

/** A call's arguments as they travel: ahead in pieces when they're too long for a request, like a whole file marked as viewed. */
async function carried(ref: PairedRef, call: PairedCall, args: unknown[]): Promise<{ args: unknown[]; upload?: string }> {
  if (call === "uploadChunk") return { args };
  const json = new Blob([JSON.stringify(args)]);
  if (json.size <= PAIRED_CHUNK_BYTES) return { args };
  const upload = await start(ref, json.size);
  await sendPiece(pairedRef(upload)!, 0, await blobBase64(json));
  return { args: [], upload: pairedRef(upload)!.part };
}

/** For what leaves nothing in doubt, like a file's piece or a draft: whether it arrived doesn't matter, as it won't be used. */
const onlyLost = (ref: PairedRef) => ({ lost: `Contact with ${machineName(peerOf(ref.trustId))} was lost.` });

/** Sends a file's piece in smaller ones, as a linked computer reads less at once than this one does. */
async function sendPiece(ref: PairedRef, offset: number, data: string): Promise<void> {
  // Whole groups of 4 characters stand for 3 bytes each, so a cut between them needs no padding.
  const step = (Math.floor(PAIRED_CHUNK_BYTES / 3)) * 4;
  for (let at = 0; at < data.length; at += step) await act(ref, "uploadChunk", [ref.part, offset + (at / 4) * 3, data.slice(at, at + step)], onlyLost(ref));
}

const start = async (ref: PairedRef, size: number) => pairedPart(ref.thread, (await act(ref, "startUpload", [size], onlyLost(ref))) as string);

/** A file on its way there is only copied: whatever it was for hasn't been sent, so it's safe to try again. */
const copying = <T>(ref: PairedRef, copy: Promise<T>): Promise<T> => copy.catch((error: unknown) => {
  throw new Error(`The files couldn’t be copied to ${machineName(peerOf(ref.trustId))}, so nothing was sent. ${errorText(error)}`);
});

/** Files for a linked computer, by the ids it gave them. They've all gone ahead (see UploadApi.pieces). */
function ownFiles(ref: PairedRef, files: readonly AttachmentInput[]): AttachmentInput[] {
  return files.map((file) => {
    if (file.kind === "upload") throw new Error("Attach this file again to send it to another computer.");
    return file.kind === "staged" ? { ...file, upload: ownPart(ref, file.upload) } : file;
  });
}

/** Answers from the conversation, which is read all the time. */
async function fromPage(name: string, ref: PairedRef): Promise<unknown> {
  const session = pairedSession(ref.thread);
  if (name === "placeBrowser") return;
  if (name === "getEvents") {
    await session.load();
    return session.events;
  }
  if (!session.get().conversation) await session.load();
  const conversation = session.get().conversation!;
  if (name === "getQueue") return conversation.queue;
  if (name === "turnChanges") return conversation.turns ?? [];
  if (name === "getBrowser") return conversation.page?.browser ?? null;
  throw new Error("This isn't available for a thread on another computer.");
}

async function route(name: string, ref: PairedRef, given: unknown[]): Promise<unknown> {
  const { access, where } = pairedRule(name);
  // Closes this computer's own notification about it (see main/notifications.ts). The page tells the thread's computer it was seen.
  if (name === "markThreadSeen") {
    if (given.length === 1) return host!.markThreadSeen(ref.thread);
    const at = (given[1] as { attentionAt?: number })?.attentionAt;
    const directory = peerOf(ref.trustId)?.directory;
    if (at != null && directory?.control) await ask(ref, { kind: "seen", id: ref.id, at, wake: directory.wakes?.[ref.id] });
    return;
  }
  if (access === "page") return fromPage(name, ref);
  if (access === false || access === "here") throw new Error(`That can only be done on ${machineName(peerOf(ref.trustId))}.`);
  const peer = peerOf(ref.trustId);
  if (peer?.online && !takesCalls(peer)) throw new Error(`Update Nimis on ${machineName(peer)} to do this from here.`);
  if (access !== "view" && peer?.directory && !peer.directory.control) throw new Error(`${machineName(peer)} only shares its threads to view.`);
  if (name === "dashboardDescription")
    return (await ask(ref, { kind: "fetch", id: ref.id, call: name, args: [{ ...(given[0] as object), threadId: ref.id }] })).value;
  if (name === "answerDashboardItem") {
    const { id, replaces, ...input } = given[0] as import("@shared/dashboard").DashboardAnswerInput;
    const result = (await act(ref, name, [ownPart(ref, id), { ...input, replaces: replaces && ownPart(ref, replaces) }])) as DashboardResult;
    return { ...result, item: pairedItem(ref.trustId, result.item) };
  }
  if (name === "resendDashboardAnswer" || name === "reopenDashboardItem")
    return pairedItem(ref.trustId, (await act(ref, name, [ownPart(ref, given[0] as string)])) as DashboardItem);
  if (name === "startDashboardItem") {
    const thread = (await act(ref, name, [ownPart(ref, given[0] as string), given[1]])) as Thread;
    return { ...thread, id: pairedId(ref.trustId, thread.id) };
  }
  if (name === "dashboardReply") {
    const input = given[1] as import("@shared/dashboardReview").ReplyInput;
    const t = input.target;
    const target =
      "outcome" in t
        ? { ...t, outcome: ownPart(ref, t.outcome) }
        : "suggestion" in t
          ? { ...t, suggestion: ownPart(ref, t.suggestion) }
          : "version" in t
            ? {
                ...t,
                version: JSON.stringify([ref.id, ...JSON.parse(t.version).slice(1)]),
                conflict: t.conflict && { ...t.conflict, threadId: ref.id },
              }
            : t;
    return act(ref, name, [{ ...input, target }], { once: message(ref) });
  }
  if (name === "startUpload") return copying(ref, start(ref, given[0] as number));
  if (name === "uploadChunk") return copying(ref, sendPiece(ref, given[1] as number, given[2] as string));
  const args = where === "last" ? given.slice(0, -1) : where === "part" ? [ref.part, ...given.slice(1)] : given.slice(1);
  // Left-out arguments travel as nothing at all, not as null.
  while (args.length && args.at(-1) === undefined) args.pop();
  if (access !== "act") return (await ask(ref, { kind: "fetch", id: ref.id, call: name as PairedFetch, args })).value;
  const call = name as PairedCall;
  switch (name) {
    case "sendMessage": {
      const [text, files, ...rest] = args as [string, AttachmentInput[] | undefined, ...unknown[]];
      return act(ref, call, [text, ownFiles(ref, files ?? []), ...rest], { once: message(ref) });
    }
    case "resendMessage":
      return act(ref, call, args, { once: message(ref) });
    case "updateQueuedMessage":
      return changeQueued(ref, given[0] as string, args[1] as QueuedMessagePatch);
    case "reorderQueue":
      return act(ref, call, [(args[0] as string[]).map((id) => ownPart(ref, id))]);
    case "draftCommitPr":
      return act(ref, call, args, onlyLost(ref));
    case "createThread": {
      const { projectId: _, hideFromComputers: _hide, links, fork, ...input } = given[0] as Parameters<NimisApi["createThread"]>[0];
      if (links?.length) throw new Error("Links can't be added to a new thread on another computer. Add them once it has started.");
      const from = fork && pairedRef(fork.threadId);
      if (fork && from?.trustId !== ref.trustId) throw new Error("A thread can only be forked on its own computer.");
      const attachments = input.attachments && ownFiles(ref, input.attachments);
      const there = { ...input, attachments, ...(fork && { fork: { ...fork, threadId: from!.id } }) };
      const id = (await act(ref, call, [there], { once: {
        key: startKey(from?.thread ?? ref.thread),
        unsure: `Contact with ${machineName(peerOf(ref.trustId))} was lost, so the thread may or may not have started. Look for it in the sidebar. If it’s there, clear your unsent copy. Then choose I’ve checked.`,
        first: "Check whether your last thread started before starting another.",
      } })) as string;
      return { id: pairedId(ref.trustId, id), title: input.prompt.trim().split("\n")[0].slice(0, 80) } as Thread;
    }
    case "pauseQueue":
      return pairedSession(ref.thread).queue((await act(ref, call, args)) as Awaited<ReturnType<NimisApi["pauseQueue"]>>);
    case "setViewed": {
      const value = await act(ref, call, args);
      emit({ type: "viewed-changed", threadId: ref.thread, key: args[0] as string, marked: args[1] !== null });
      return value;
    }
    case "deleteThread": {
      const value = await act(ref, call, args);
      unsure.set(ref.thread, null);
      // As a thread here does, so its draft and what was read of it go too.
      emit({ type: "thread-deleted", threadId: ref.thread });
      return value;
    }
    default:
      return act(ref, call, args);
  }
}

/** `api` with calls about linked computers' threads sent to them. */
export function withPairedThreads(api: NimisApi): NimisApi {
  host = api;
  // Before the pages' own listeners, so what they still send as the window closes doesn't wait either.
  globalThis.addEventListener?.("beforeunload", () => {
    leave();
    // Should the window stay open after all.
    setTimeout(stay);
  });
  globalThis.addEventListener?.("pagehide", keepLeft);
  const open = () => [...sessions.values()].filter((s) => s.isOpen);
  const routed = Object.fromEntries(Object.entries(api).filter(([name]) => name !== "onEvent").map(([name, call]) => [name, (...args: unknown[]) => {
    const run = call as (...a: unknown[]) => unknown;
    if (name==="readyConflicts" && !args.length) return Promise.all([api.readyConflicts(),...peers.flatMap(p=>p.online && p.directory?.dashboard && p.trustId ?
      [fetchThere(pairedId(p.trustId,"dashboard"),"readyConflicts").catch(()=>[])] : [])]).then(all=>all.flat());
    if (name==="dashboardReply") {
      const {target}=args[1] as import("@shared/dashboardReview").ReplyInput;
      if (target && ("ref" in target || "stack" in target)) {
        const prs="stack" in target ? target.stack : [target];
        const ship=dashboardAction(args[0] as string,args[1] as import("@shared/dashboardReview").ReplyInput).ship;
        if(prs.some(p=>pairedRef(p.threadId)) || (ship && peers.some(p=>p.online && p.directory?.control && p.directory.dashboard))) return api.desktop({op:"review",id:args[0] as string,input:args[1] as import("@shared/dashboardReview").ReplyInput}).then(r=>{
          if(!r.sent) throw Error("Check the receiving thread before trying again.");
          return r.sent;
        });
      }
    }
    const ref = subject(name, args);
    if (!ref) return run(...args);
    // It runs on this computer, where the thread it's for isn't known.
    if (pairedRule(name).access === "here") return run(...args.map((value) => (value && typeof value === "object" && "threadId" in value ? { ...value, threadId: undefined } : value)));
    return route(name, ref, args);
  }])) as unknown as NimisApi;
  return {
    ...routed,
    // Lists of every thread's include the ones open from linked computers.
    liveTasks: async () => ({ ...(await api.liveTasks()), ...Object.fromEntries(open().flatMap((s) => {
      const tasks = s.get().conversation?.page?.tasks;
      return tasks ? [[s.thread, tasks]] : [];
    })) }),
    // Also those kept from before: going back to one only says what changed since.
    changeTotals: async () => ({ ...(await api.changeTotals()), ...Object.fromEntries([...sessions.values()].flatMap((s) => {
      const totals = s.get().conversation?.page?.totals;
      return totals ? [[s.thread, totals]] : [];
    })) }),
    onEvent(listener) {
      const off = api.onEvent(listener);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        off();
      };
    },
  };
}

export function controlBuildThere(trustId: string, change: import("@shared/buildQueue").BuildAction) {
  return act(pairedRef(pairedId(trustId, "slots"))!, "controlBuild", [change]);
}
