import { requiresLookupOnly } from "@shared/templates";
import { z } from "zod";
import { ASSISTANT_BROWSER_PROFILES, type AssistantBrowserProfile, type AssistantBrowserSettings } from "@shared/assistantBrowser";
import { isOrdinary } from "@shared/privacy";
import { NO_PROJECT, type Thread } from "@shared/types";
import { browserPartition } from "./browser";
import type { Store } from "./db";

const profiles = z.enum(ASSISTANT_BROWSER_PROFILES);
const saved = z.strictObject({ revision: z.int().positive(), profile: profiles });
const key = (id: string) => `assistantBrowser:${id}`;

function permitsBrowser(thread: Thread) {
  return isOrdinary(thread) && !requiresLookupOnly(thread);
}

export function readAssistantBrowser(store: Store, assistantId: string, primaryId: string): AssistantBrowserSettings {
  const home = typeof assistantId === "string" && assistantId && store.getAssistantHome(assistantId);
  const primary = home && store.getAssistantThread(assistantId);
  if (!home || home.id !== assistantId || !primary || primary.id !== primaryId || !primary.assistant ||
      primary.assistantId !== assistantId || primary.projectId !== assistantId ||
      !permitsBrowser(primary)) {
    throw new Error("This assistant is unavailable.");
  }
  const value = store.readSetting<unknown>(key(assistantId));
  if (value === undefined) return { revision: 0, profile: "home" };
  const result = saved.safeParse(value);
  if (!result.success) throw new Error("The saved browser profile is unavailable.");
  return result.data;
}

export function saveAssistantBrowser(store: Store, assistantId: string, primaryId: string, revision: number, profile: AssistantBrowserProfile) {
  const current = readAssistantBrowser(store, assistantId, primaryId);
  if (current.revision !== revision) throw new Error("The browser profile changed. Review the current selection.");
  if (!profiles.safeParse(profile).success) throw new Error("Unknown browser profile.");
  if (current.profile === profile) return current;
  const next = { revision: revision + 1, profile };
  store.setSetting(key(assistantId), next);
  return next;
}

/** Missing, stale and unsupported bindings must never open the project's cookie jar. */
export function browserAccess(store: Store, thread: Thread) {
  if (!permitsBrowser(thread)) return;
  if (!thread.assistant) {
    if (thread.assistantId || (thread.projectId !== NO_PROJECT && store.getProject(thread.projectId)?.assistant !== false)) return;
    return { partition: browserPartition(thread.projectId === NO_PROJECT ? thread.id : thread.projectId), revision: 0 };
  }
  if (!thread.assistantId) return;
  try {
    const { profile, revision } = readAssistantBrowser(store, thread.assistantId, thread.id);
    if (profile === "off") return;
    const partition = profile === "home" ? browserPartition(thread.assistantId) : `persist:nimis-alt-${thread.assistantId}`;
    return { partition, revision };
  } catch {
    return;
  }
}
