import type { Project, Thread } from "./types";

// The caller must check device access and availability for the current operation.
// Never accept this list from a sending client or send these records to a picker.
export interface CaptureCandidate {
  available: boolean;
  home: Pick<Project, "id" | "name" | "assistant"> & { privacy?: string };
  thread: Pick<Thread, "id" | "projectId" | "assistant" | "settledAt"> & {
    assistantId?: string;
    assistantDisabled?: boolean;
    privacy?: string;
  };
}

export interface CaptureDestination {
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

export function captureChoices(candidates: readonly CaptureCandidate[]): CaptureDestination[] {
  return candidates.flatMap(({ home }) => {
    const target = resolve(candidates, home.id);
    return target ? [{ assistantId: target.assistantId, name: target.name }] : [];
  });
}

/** At backend dispatch, read current candidates again. A handoff may have replaced the primary.
 * Never consult device defaults here. Keep the normal send checks on the resolved thread. */
export function captureThreadId(assistantId: string, current: () => readonly CaptureCandidate[]): string | null {
  return resolve(current(), assistantId)?.threadId ?? null;
}
