// What both packages (package-mac.mjs, package-linux.mjs) take from the checkout being built.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

/** Where the build came from, recorded in the package so its updates come from there too. */
export function buildInfo(requestedBranch) {
  // Read the configured URL before any credential-bearing Git insteadOf rewrite.
  const source = git("config", "--get", "remote.origin.url");
  // Never put embedded credentials into an application readable by other users.
  if (/^https?:\/\/[^/]*@|^[a-z]+:\/\/[^/]*:[^/]*@|[?#]/i.test(source)) throw Error("Use an origin URL without embedded credentials.");
  return { source, commit: git("rev-parse", "HEAD"), branch: requestedBranch || git("branch", "--show-current") };
}

export const electronVersion = () => JSON.parse(readFileSync("node_modules/electron/package.json")).version;

/** Everything but these stays out of the package, as do the caches Vite and Vitest keep in node_modules (.vite, .vitest-cache). */
export const ignore = /^\/(?!assets(?:\/|$)|out(?:\/|$)|node_modules(?!\/\.vite)(?:\/|$)|package\.json$|scripts(?:\/|$))/;
