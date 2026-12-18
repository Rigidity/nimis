import { viaHttp } from "./httpBridge";

/**
 * Whether this page is this Mac's own window, which can start and show private threads: the desktop
 * app, or a sandbox's own page. A paired device's page is not, and the remote API refuses it anyway.
 */
export function localWindow(): boolean {
  return !viaHttp() || document.querySelector<HTMLMetaElement>('meta[name="nimis-local-origin"]')?.content === location.origin;
}

/** Opens a temporary Incognito conversation over this window, as Command-Shift-N does. Only the built desktop app has it. */
export function incognitoOpener(): (() => Promise<void>) | undefined {
  const open = (window as Window & { openIncognito?: () => Promise<void> }).openIncognito;
  return location.protocol === "file:" ? open : undefined;
}
