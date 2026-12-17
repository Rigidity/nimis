import type { NimisApi } from "@shared/types";

declare global {
  interface Window {
    viewLocalLink?: (url: string) => Promise<void>;
    testWakeAlarm?: (start: boolean) => Promise<void>;
    setReadingMusic?: (active: boolean) => Promise<void>;
    captureRegistered?: () => Promise<boolean>;
    onQuickCapture?: (open: () => void) => () => void;
    nimis: NimisApi;
  }
}
