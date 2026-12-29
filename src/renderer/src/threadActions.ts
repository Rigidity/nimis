// Actions on a thread that the sidebar, the thread's header and the command palette all offer,
// each reporting a failure as a toast.

import { type OpenApps, openedNote, openLabel, type OpenTarget } from "@shared/openIn";
import { otherProvider, type ProviderId } from "@shared/providers";
import { autoSettles, hiddenFromComputers, COMPACT_COMMAND, DEFAULT_SETTLE_MERGED, DEFAULT_SNOOZE_MINUTES, type EffortLevel, type PermissionMode, queueHeld, type Settings, type Thread, type ThreadQueue } from "@shared/types";
import { toast } from "sonner";
import { AlreadyShown, showError } from "./errors";
import { hostPlatform } from "./hostPlatform";
import { viaHttp } from "./httpBridge";
import { machineOf, pairedPlatform } from "./pairedApi";
import { isPaired } from "./pairedId";

/** The lengths a thread can be snoozed for, in minutes, from Settings (the defaults until they've loaded). */
export function snoozeChoices(settings: Settings | null): readonly number[] {
  return settings?.snoozeMinutes ?? DEFAULT_SNOOZE_MINUTES;
}

export const snoozeThread = (threadId: string, minutes: number) => window.nimis.snoozeThread(threadId, minutes).catch(showError);
export const unsnoozeThread = (threadId: string) => window.nimis.unsnoozeThread(threadId).catch(showError);

/** Settles the thread now, with no questions. */
export const settleThreadNow = (threadId: string) => window.nimis.settleThread(threadId).catch(showError);

/** What the app does when the user asks to settle a thread; see onSettleRequest. */
let settleRequest: ((threadId: string) => void) | null = null;

/**
 * Has `handler` take the user's requests to settle a thread (from the sidebar, the header or the
 * palette), so the app can offer to settle the threads it started too. Returns how to stop.
 */
export function onSettleRequest(handler: (threadId: string) => void): () => void {
  settleRequest = handler;
  return () => {
    if (settleRequest === handler) settleRequest = null;
  };
}

/** The user asked to settle the thread: the app may ask about the threads it started first. */
export const settleThread = async (threadId: string): Promise<void> => {
  if (settleRequest) settleRequest(threadId);
  else await settleThreadNow(threadId);
};
export const unsettleThread = (threadId: string) => window.nimis.unsettleThread(threadId).catch(showError);

/** Whether threads settle on their own once their PRs are done, unless one says otherwise (the default until Settings have loaded). */
export function autoSettleDefault(settings: Settings | null): boolean {
  return settings?.autoSettleMerged ?? DEFAULT_SETTLE_MERGED;
}

/** Whether the thread settles on its own once its PRs are done (see autoSettles), going by Settings once they've loaded. */
export const threadAutoSettles = (thread: Pick<Thread, "autoSettle" | "assistant">, fallback: boolean) => autoSettles(thread, { autoSettleMerged: fallback });

export const setAutoSettle = (threadId: string, on: boolean) => window.nimis.setAutoSettle(threadId, on).catch(showError);

/** Whether the thread is hidden from the user's other computers, by its own choice or the setting. */
export const threadHidden = (thread: Pick<Thread, "hideFromComputers" | "assistant">, fallback: boolean) =>
  hiddenFromComputers(thread, { hideFromComputers: fallback });

export const setHideFromComputers = (threadId: string, hide: boolean) => window.nimis.setHideFromComputers(threadId, hide).catch(showError);

/** Starts the assistant on a new session with the model it has; Settings → Assistant can switch it too. */
export const startNewSession = (threadId: string) =>
  window.nimis.startNewSession(threadId).then(() => void toast("Starting a new assistant session."), showError);

export const regenerateTitle = (threadId: string) => window.nimis.regenerateTitle(threadId).catch(showError);
/** Says so if the queue's next message went just before the user paused it. `after`: the queue as the pause left it. */
export function tellIfGone(before: ThreadQueue | null | undefined, after: ThreadQueue) {
  const next = before?.items[0];
  if (next && !after.items.some((m) => m.id === next.id)) toast.info("The next message had already gone. The queue is paused behind it.");
}

/** Pauses the queue without stopping the turn, or resumes it. `queue`: as the user sees it. */
export async function toggleQueue(threadId: string, queue: ThreadQueue | null) {
  try {
    if (queueHeld(queue)) await window.nimis.resumeQueue(threadId);
    else tellIfGone(queue, await window.nimis.pauseQueue(threadId));
  } catch (err) {
    showError(err);
  }
}

export const interruptThread = (threadId: string, pauseQueue: boolean, seenThrough?: number) => window.nimis.interruptThread(threadId, pauseQueue, seenThrough).catch(showError);

/** Has Claude Code summarize the thread's conversation so far, as /compact does, to shrink its context. */
export const compactThread = (threadId: string) => window.nimis.sendMessage(threadId, COMPACT_COMMAND).catch((err: unknown) => {
  if (!(err instanceof AlreadyShown)) showError(err);
});

/** The provider the user could continue the thread on, or null where that isn't offered. */
export function switchChoice(thread: Pick<Thread, "assistant" | "settledAt" | "provider">, settings: Pick<Settings, "providers"> | null): ProviderId | null {
  const to = otherProvider(thread.provider);
  return !thread.assistant && thread.settledAt === null && settings?.providers.includes(to) ? to : null;
}

export const setPermissionMode = (threadId: string, mode: PermissionMode) => window.nimis.setPermissionMode(threadId, mode).catch(showError);
export const setEffort = (threadId: string, effort: EffortLevel) => window.nimis.setEffort(threadId, effort).catch(showError);
export const setModel = (threadId: string, model: string) => window.nimis.setModel(threadId, model).catch(showError);
const platformFor = (threadId: string) => pairedPlatform(threadId) ?? (isPaired(threadId) ? null : hostPlatform());
/** What a control that opens the thread's folder says. It opens on the thread's own computer. */
export const openInLabel = (threadId: string, target: OpenTarget, apps: OpenApps | null) => {
  const machine = machineOf(threadId);
  return openLabel(target, apps, platformFor(threadId)) + (machine ? ` on ${machine}` : "");
};
/** Opens the thread's folder on its computer. From afar nothing shows, so the user is told where it opened. */
export const openThreadIn = (threadId: string, target: OpenTarget, apps: OpenApps | null) =>
  window.nimis.openThreadIn(threadId, target).then(() => void ((viaHttp() || isPaired(threadId)) && toast(openedNote(target, apps, platformFor(threadId), machineOf(threadId) ?? undefined))), showError);
