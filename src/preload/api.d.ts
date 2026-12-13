import type { NimisApi } from "@shared/types";

declare global {
  interface Window {
    testWakeAlarm?: (start: boolean) => Promise<void>;
    setReadingMusic?: (active: boolean) => Promise<void>;
    nimis: NimisApi;
  }
}
