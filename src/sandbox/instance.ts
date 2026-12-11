// What lets several sandboxes run at once: a lock that gives each data folder to one sandbox, and
// a search for a free port. Kept apart from server.ts, which starts a server on import, so they can be tested.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Who holds a data folder: the sandbox's pid, and its URL once it's listening. */
export interface LockOwner {
  pid?: number;
  url?: string;
}

export interface FolderLock {
  /** Records the URL, so a sandbox refused the folder can point to this one. */
  recordUrl(url: string): void;
  release(): void;
}

/**
 * Takes a data folder for this process, or returns who holds it.
 *
 * The lock is an exclusive SQLite transaction on `sandbox.lock`, held open until release. SQLite
 * takes it with an OS file lock, which the kernel drops when the process dies, so a crash or
 * `kill -9` can't leave a stale lock behind, and two sandboxes starting at once can't both get it.
 * Who holds it goes in `sandbox.json` next to it, for the refusal message only.
 */
export function lockFolder(dir: string): { lock: FolderLock } | { owner: LockOwner } {
  const db = new DatabaseSync(join(dir, "sandbox.lock"));
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch {
    db.close();
    let owner: LockOwner = {};
    try {
      owner = JSON.parse(readFileSync(join(dir, "sandbox.json"), "utf8")) as LockOwner;
    } catch {
      // Not written yet, or the holder is between writes.
    }
    return { owner };
  }
  const info = join(dir, "sandbox.json");
  const write = (owner: LockOwner) => writeFileSync(info, JSON.stringify(owner));
  write({ pid: process.pid });
  let released = false;
  return {
    lock: {
      recordUrl: (url) => write({ pid: process.pid, url }),
      release: () => {
        if (released) return;
        released = true;
        rmSync(info, { force: true });
        db.close();
      },
    },
  };
}

// "localhost" can resolve to either IPv4 or IPv6, and another server holding the port on the
// other family would silently shadow the sandbox, so a port is taken if anything answers on either.
function answers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

export async function portFree(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "::1"]) if (await answers(host, port)) return false;
  return true;
}

/**
 * Listens on the first of `candidates` that's free, returning it, or null if none was.
 * `listen` resolves false when the port was taken between checking and listening (another
 * sandbox starting at the same moment), and the search moves on.
 */
export async function listenOnFreePort(
  candidates: number[],
  listen: (port: number) => Promise<boolean>,
  isFree: (port: number) => Promise<boolean> = portFree,
): Promise<number | null> {
  for (const port of candidates) {
    if ((await isFree(port)) && (await listen(port))) return port;
  }
  return null;
}
