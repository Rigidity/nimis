import type { NimisApi } from "@shared/types";

declare global {
  interface Window {
    setReadingMusic?: (active: boolean) => Promise<void>;
    nimis: NimisApi;
  }
}
