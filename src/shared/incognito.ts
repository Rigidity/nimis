import type { ProviderId } from "./providers";
import type { InlineUpload } from "./types";

// Built desktop renderer only. Independent of persistent Private conversations.
export const INCOGNITO_ENABLED = true;

export interface IncognitoInfo {
  provider: ProviderId;
  model: string;
  assistants: { assistantId: string; name: string }[];
}

/** Exclusively for the disposable Incognito view in the desktop window. Never part of NimisApi. */
export interface IncognitoApi {
  start(): Promise<IncognitoInfo | null>;
  send(text: string, images: InlineUpload[], assistantId?: string): Promise<string | null>;
  /** Ends the session and returns to the main window. */
  close(): Promise<void>;
}

// Dedicated desktop command. It never reads or writes #359 capture destinations.
export function incognitoShortcut(input: {
  type: string; key: string; shift: boolean; alt: boolean; meta: boolean; control: boolean;
  isAutoRepeat?: boolean; isComposing?: boolean;
}, mac: boolean): boolean {
  return input.type === "keyDown" && !input.isAutoRepeat && !input.isComposing &&
    input.shift && !input.alt && input.meta === mac && input.control === !mac && input.key.toLowerCase() === "n";
}
