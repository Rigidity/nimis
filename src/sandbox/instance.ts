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

const SQLITE_BUSY = 5;

// Held locks, so a caller that drops what lockFolder returned can't lose the lock: a collected
// DatabaseSync closes, and closing it unlocks the file.
const heldLocks = new Set<DatabaseSync>();

function readOwner(dir: string): LockOwner {
  try {
    return JSON.parse(readFileSync(join(dir, "sandbox.json"), "utf8")) as LockOwner;
  } catch {
    return {}; // Not written yet, or the holder is between writes.
  }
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
  const file = join(dir, "sandbox.lock");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    // Without a busy timeout, sandboxes starting together can each see another's partial lock
    // and all give up. With one they keep retrying, and the last still retrying when the others
    // give up and close gets the lock. A folder that's really held is refused after a second or two.
    db.exec("PRAGMA busy_timeout = 1000; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch (err) {
    db?.close();
    if ((err as { errcode?: number }).errcode === SQLITE_BUSY) return { owner: readOwner(dir) };
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not lock ${dir}: ${message}. If no sandbox is using it, delete ${file}.`);
  }
  const held = db;
  heldLocks.add(held);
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
        heldLocks.delete(held);
        held.close();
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
