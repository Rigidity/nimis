import { conversationThread } from "./conversation";
import { viaHttp } from "./httpBridge";
import { dictating } from "./voice";

/**
 * Whether this page is this Mac's own window, which can start and show private threads: the desktop
 * app, or a sandbox's own page. A paired device's page is not, and the remote API refuses it anyway.
 */
export function localWindow(): boolean {
  return !viaHttp() || document.querySelector<HTMLMetaElement>('meta[name="nimis-local-origin"]')?.content === location.origin;
}

/**
 * Opens a temporary Incognito conversation over this window, for its button or Command-Shift-N. Only the
 * built desktop app has it. Not while this page listens to the microphone: hidden behind Incognito, it
 * would go on hearing everything said there.
 */
export function incognitoOpener(): (() => Promise<void>) | undefined {
  const open = window.openIncognito;
  if (location.protocol !== "file:" || !open) return undefined;
  return async () => {
    if (conversationThread() || dictating()) {
      throw new Error("Stop dictation or end the hands-free conversation before opening Incognito.");
    }
    await open();
  };
}
