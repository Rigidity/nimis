import { toast } from "sonner";

export function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // Electron prefixes IPC errors with "Error invoking remote method '…': Error: ".
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export const showError = (err: unknown) => toast.error(errorText(err));
