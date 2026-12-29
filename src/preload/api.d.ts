import type { NimisApi } from "@shared/types";

declare global {
  interface Window {
    onServerForm?: (listener: (id: string, form?: import("@shared/elicitation").Prompt) => void) => () => void;
    answerServerForm?: (id: string, reply: import("@shared/elicitation").Reply) => void;
    viewLocalLink?: (url: string) => Promise<void>;
    /** Selects a local file or folder in the file manager; only in the Linux app. */
    revealLocalLink?: (url: string) => Promise<void>;
    testWakeAlarm?: (start: boolean) => Promise<void>;
    setReadingMusic?: (active: boolean) => Promise<void>;
    /** The backend's calls as the preload script exposes them, in the desktop app only. */
    nimisHost?: NimisApi;
    /** Those calls, with the ones about a linked computer's threads sent there (see pairedApi.ts). */
    nimis: NimisApi;
  }
}
