// Actions on a thread that the sidebar, the thread's header and the command palette all offer,
// each reporting a failure as a toast.

import type { OpenTarget } from "@shared/openIn";
import { DEFAULT_SNOOZE_MINUTES, type EffortLevel, type PermissionMode, type Settings } from "@shared/types";
import { showError } from "./errors";

/** The lengths a thread can be snoozed for, in minutes, from Settings (the defaults until they've loaded). */
export function snoozeChoices(settings: Settings | null): readonly number[] {
  return settings?.snoozeMinutes ?? DEFAULT_SNOOZE_MINUTES;
}

export const snoozeThread = (threadId: string, minutes: number) => window.nimis.snoozeThread(threadId, minutes).catch(showError);
export const unsnoozeThread = (threadId: string) => window.nimis.unsnoozeThread(threadId).catch(showError);

export const settleThread = (threadId: string) => window.nimis.settleThread(threadId).catch(showError);
export const unsettleThread = (threadId: string) => window.nimis.unsettleThread(threadId).catch(showError);

export const regenerateTitle = (threadId: string) => window.nimis.regenerateTitle(threadId).catch(showError);
export const interruptThread = (threadId: string) => window.nimis.interruptThread(threadId).catch(showError);

export const setPermissionMode = (threadId: string, mode: PermissionMode) => window.nimis.setPermissionMode(threadId, mode).catch(showError);
export const setEffort = (threadId: string, effort: EffortLevel) => window.nimis.setEffort(threadId, effort).catch(showError);
export const setModel = (threadId: string, model: string) => window.nimis.setModel(threadId, model).catch(showError);
export const openThreadIn = (threadId: string, target: OpenTarget) => window.nimis.openThreadIn(threadId, target).catch(showError);
