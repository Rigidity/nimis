import { toast } from "sonner";

export function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // Electron prefixes IPC errors with "Error invoking remote method '…': Error: ".
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

/** What a paired device or the sandbox says when a request gets no answer from Nimis. */
export const UNREACHABLE = "Couldn't reach Nimis. Check your connection.";

/** One outage fails many requests at once, which share a toast. */
export function showError(err: unknown) {
  const text = errorText(err);
  return text === UNREACHABLE ? toast.error(text, { id: "unreachable" }) : toast.error(text);
}
