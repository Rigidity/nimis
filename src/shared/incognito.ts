import type { ProviderId } from "./providers";
import type { InlineUpload } from "./types";

// Release gate. No setting, URL parameter or environment override. Enable only
// after local visibility and paired-device exclusions pass end-to-end checks.
export const INCOGNITO_ENABLED = false;

export interface IncognitoInfo {
  provider: ProviderId;
  model: string;
  assistants: { assistantId: string; name: string }[];
}

/** Exclusively for the disposable desktop window. Never part of NimisApi. */
export interface IncognitoApi {
  start(): Promise<IncognitoInfo | null>;
  send(text: string, images: InlineUpload[], assistantId?: string): Promise<string | null>;
}

// Dedicated desktop command. It never reads or writes #359 capture destinations.
export function incognitoShortcut(input: {
  type: string; key: string; shift: boolean; alt: boolean; meta: boolean; control: boolean;
  isAutoRepeat?: boolean; isComposing?: boolean;
}, mac: boolean): boolean {
  return input.type === "keyDown" && !input.isAutoRepeat && !input.isComposing &&
    input.shift && !input.alt && input.meta === mac && input.control === !mac && input.key.toLowerCase() === "n";
}
