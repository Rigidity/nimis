import type { NimisApi } from "@shared/types";

declare global {
  interface Window {
    nimis: NimisApi;
  }
}
