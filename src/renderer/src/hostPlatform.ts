let platform: string | null = null;

/** The operating system of the computer running Nimis, which a paired device's own can differ from. Null until it's loaded. */
export const hostPlatform = () => platform;

/** Asks the host once; it can't change while the page is open. */
export async function loadHostPlatform(): Promise<void> {
  platform ??= await window.nimis.hostPlatform();
}
