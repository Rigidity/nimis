import type { NimisApi } from "@shared/types";

declare global {
  interface Window {
    onServerForm?: (listener: (id: string, form?: import("@shared/elicitation").Prompt) => void) => () => void;
    answerServerForm?: (id: string, reply: import("@shared/elicitation").Reply) => void;
    viewLocalLink?: (url: string) => Promise<void>;
    testWakeAlarm?: (start: boolean) => Promise<void>;
    setReadingMusic?: (active: boolean) => Promise<void>;
    captureRegistered?: () => Promise<boolean>;
    onQuickCapture?: (open: () => void) => () => void;
    openIncognito?: () => Promise<void>;
    onIncognitoShortcut?: (open: () => void) => () => void;
    nimis: NimisApi;
  }
}
