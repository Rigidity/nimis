import type { CaptureDestination } from "@shared/captureDestination";

export type CaptureSource = "shortcut" | "voice" | "mobileShare";

/** Device-local IDs only. A one-off override never changes the next capture. */
export function captureDefaults(scopeId: string, storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem"> = () => globalThis.localStorage) {
  const key = (source: CaptureSource) => `nimis.capture.${scopeId}.${source}`;
  return {
    preview(source: CaptureSource, choices: readonly CaptureDestination[], override?: CaptureDestination): CaptureDestination | null {
      try {
        if (override && override.scopeId !== scopeId) return null;
        const id = override ? override.assistantId : storage().getItem(key(source));
        return choices.find(choice => choice.scopeId === scopeId && choice.assistantId === id) ?? null;
      } catch {
        return null;
      }
    },
    remember(source: CaptureSource, choice: CaptureDestination | null): boolean {
      try {
        if (choice && choice.scopeId !== scopeId) return false;
        if (choice) storage().setItem(key(source), choice.assistantId);
        else storage().removeItem(key(source));
        return true;
      } catch {
        return false;
      }
    },
  };
}
