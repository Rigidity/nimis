/**
 * What binds an approval to one exact package (RelaunchState's macSeal): on a Mac the signing
 * certificate and the build's code directory hash, on Linux a checksum of everything in the package.
 * The field kept its name because linked desktops of different versions exchange it.
 */
export const PACKAGE_SEAL = /[a-f0-9]{40}:[a-f0-9]{40}|sha256:[a-f0-9]{64}/;

/** Whether relaunching into the build signs it with the user's own macOS identity. */
export const signsBuild = (seal: string | undefined): boolean => !!seal && !seal.startsWith("sha256:");
