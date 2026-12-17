import { isCompactCommand, isSessionMenuCommand, type Project, type Thread } from "./types";

// The caller must check device access and availability for the current operation.
// Never accept this list from a sending client or send these records to a picker.
export interface CaptureCandidate {
  available: boolean;
  home: Pick<Project, "id" | "name" | "assistant"> & { privacy?: string };
  thread: Pick<Thread, "id" | "projectId" | "assistant" | "settledAt" | "assistantDisabled"> & {
    assistantId?: string;
    privacy?: string;
  };
}

export interface CaptureContext {
  /** Opaque, non-secret ID for the current device and host pairing. */
  scopeId: string;
  candidates: readonly CaptureCandidate[];
}

export interface CaptureDestination {
  readonly scopeId: string;
  readonly assistantId: string;
  readonly name: string;
}

function ordinary(privacy?: string): boolean {
  return privacy === undefined || privacy === "ordinary";
}

function resolve(candidates: readonly CaptureCandidate[], id: string) {
  if (!id.trim()) return null;
  const matches = candidates.filter(({ home }) => home.id === id);
  if (matches.length !== 1) return null;
  const { available, home, thread } = matches[0];
  if (available !== true || home.assistant !== true || thread.assistant !== true ||
      thread.assistantId !== id || thread.projectId !== id || !thread.id ||
      thread.assistantDisabled || thread.settledAt !== null ||
      !ordinary(home.privacy) || !ordinary(thread.privacy)) return null;
  return { assistantId: id, name: home.name, threadId: thread.id };
}

export function captureChoices({ scopeId, candidates }: CaptureContext): CaptureDestination[] {
  if (!scopeId.trim()) return [];
  return candidates.flatMap(({ home }) => {
    const target = resolve(candidates, home.id);
    return target ? [{ scopeId, assistantId: target.assistantId, name: target.name }] : [];
  });
}

/** Before transferring any content or attachments, obtain the authoritative context again. A handoff may have replaced the primary.
 * Never consult device defaults here. Keep the normal send checks on the resolved thread. */
export function captureThreadId(selection: Pick<CaptureDestination, "scopeId" | "assistantId">, current: () => CaptureContext): string | null {
  const { scopeId, candidates } = current();
  if (!scopeId.trim() || selection.scopeId !== scopeId) return null;
  return resolve(candidates, selection.assistantId)?.threadId ?? null;
}

export type CaptureSelection = Pick<CaptureDestination, "scopeId" | "assistantId">;
export type CapturePayload =
  | { op: "transcribe"; audio: string }
  | { op: "send"; text: string; image?: import("./types").InlineUpload };

export type CaptureRequest =
  | { op: "choices" }
  | { op: "check"; operation: CapturePayload["op"]; target: CaptureSelection }
  | (CapturePayload & { target: CaptureSelection });

export interface CaptureResult {
  ok: boolean;
  choices?: CaptureDestination[];
  transcript?: string;
  speechFailed?: true;
}

/** A pasted note must not turn into a session command. */
export function captureCommand(text: string): boolean {
  return isCompactCommand(text) || isSessionMenuCommand(text);
}
