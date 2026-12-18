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
    /** Desktop only: threads in windows of their own. */
    threadWindows?: {
      open(threadId: string): Promise<void>;
      current(): ThreadWindowsState;
      subscribe(listener: (state: ThreadWindowsState) => void): () => void;
      /** From a thread's own window: shows something other than its thread in the main window. */
      showInMain(view: unknown): void;
      onShowView(listener: (view: unknown) => void): () => void;
    };
    nimis: NimisApi;
  }
  /** Which threads have windows of their own, and which of those has the focus. */
  interface ThreadWindowsState {
    open: string[];
    focused: string | null;
  }
}
