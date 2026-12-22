/**
 * Whether relaunching into the build signs it with the user's own macOS identity. Its seal (macSeal)
 * binds an approval to one exact package, and on Linux is only a checksum ("sha256:…"). The field kept
 * its name because linked desktops of different versions exchange it.
 */
export const signsBuild = (seal: string | undefined): boolean => !!seal && !seal.startsWith("sha256:");
