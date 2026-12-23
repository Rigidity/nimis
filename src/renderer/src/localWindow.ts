import { viaHttp } from "./httpBridge";

/**
 * Whether this page is this computer's own window, which asks about its private threads: the desktop
 * app, or a sandbox's own page. A paired device's page is not, and the remote API refuses it anyway.
 */
export function localWindow(): boolean {
  return !viaHttp() || document.querySelector<HTMLMetaElement>('meta[name="nimis-local-origin"]')?.content === location.origin;
}
