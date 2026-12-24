import { ASSISTANT_INSTRUCTIONS, CODING_PRESET_VERSION } from "@shared/assistantPreset";
import type { InstructionsEdit } from "./CodingPresetUpdate";
import { assistantDraftKey, drafts } from "./drafts";

/** What the user asked an assistant's new session to change, and what was saved at the time. */
export type RequestedSession = {
  edit: InstructionsEdit;
  model?: string;
  before: { instructions: string; model: string | null };
};

// The Coding preset with nothing but lines added after it follows its updates (see codingPreset.ts), so a copy kept across one does too.
const PRESET = "\0coding-preset";
const pack = (text: string | undefined) => text && (text + "\n").startsWith(ASSISTANT_INSTRUCTIONS + "\n") ? PRESET + text.slice(ASSISTANT_INSTRUCTIONS.length) : text;
const unpack = (text: string | undefined) => text?.startsWith(PRESET) ? ASSISTANT_INSTRUCTIONS + text.slice(PRESET.length) : text;
const each = ({ edit: { draft, replaced, version }, model, before }: RequestedSession, change: typeof pack): RequestedSession => ({
  edit: { draft: change(draft), ...(replaced && { replaced: { draft: change(replaced.draft) } }), ...(version && { version }) },
  model, before: { ...before, instructions: change(before.instructions)! },
});

/**
 * Keeps the changes a new session was asked for until it saves them. It can still be called off, by a stop or
 * a restart, once Settings is closed. Without changes, forgets any kept before. Returns whether there are any.
 */
export function keepRequest(threadId: string, request: RequestedSession, store = drafts): boolean {
  const changed = request.edit.draft !== undefined || (request.model !== undefined && request.model !== request.before.model);
  store.set(assistantDraftKey(threadId), changed ? JSON.stringify(each({ ...request, edit: { version: CODING_PRESET_VERSION, ...request.edit } }, pack)) : "");
  return changed;
}

/** The changes kept for the assistant, less the instructions or model saved since: by that session, or anything later. */
export function keptRequest(threadId: string, now: RequestedSession["before"], store = drafts): Pick<RequestedSession, "edit" | "model"> | undefined {
  const raw = store.get(assistantDraftKey(threadId));
  if (!raw) return;
  try {
    const packed: RequestedSession = JSON.parse(raw);
    const { edit, model, before } = each(packed, unpack);
    if (edit.version === CODING_PRESET_VERSION || edit.draft === undefined || packed.edit.draft?.startsWith(PRESET)) delete edit.version;
    const kept = { edit: before.instructions === now.instructions ? edit : {}, model: before.model === now.model ? model : undefined };
    if (keepRequest(threadId, { ...kept, before: now }, store)) return kept;
  } catch {
    store.set(assistantDraftKey(threadId), "");
  }
}
