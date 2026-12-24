// Which processes have files open, run from or are working in which folders, so nothing is deleted
// under one. Like lsof without root, it only sees the current user's processes.

import { execFile } from "node:child_process";
import { lsofMissing, procFileUsers } from "./procFs";

/** A process and every path it has open, runs from or is working in. */
export interface FileUser {
  command: string;
  paths: string[];
  /** This process, or one started by it, however deep: an agent's session, say, but not what a session left running. */
  own: boolean;
}

export interface OpenFilesRow {
  pid: number;
  ppid: number;
  command: string;
  paths: string[];
}

const LSOF = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
const ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", "\\": "\\" };

/** A name as lsof prints it in the C locale: bytes that aren't printable ASCII are escaped. */
function unescape(name: string): string {
  if (!name.includes("\\")) return name;
  const bytes = name.replace(/\\(?:x([0-9a-f]{2})|([bfnrt\\]))/g, (_, hex?: string, char?: string) => (hex ? String.fromCharCode(Number.parseInt(hex, 16)) : ESCAPES[char!]!));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** Parses `lsof -F pRcn`: a line per field, each process's `p`, `R` and `c` before the `n` of its files. */
export function parseOpenFiles(output: string): OpenFilesRow[] {
  const rows: OpenFilesRow[] = [];
  for (const line of output.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") rows.push({ pid: Number(value), ppid: 0, command: "", paths: [] });
    const row = rows.at(-1);
    if (!row) continue;
    if (line[0] === "R") row.ppid = Number(value);
    if (line[0] === "c") row.command = unescape(value);
    // A Mac's data disk is also reachable through this folder.
    if (line[0] === "n" && value.startsWith("/")) row.paths.push(unescape(value).replace(/^\/System\/Volumes\/Data(?=\/)/, ""));
  }
  return rows;
}

export function markOwn(rows: OpenFilesRow[], self = process.pid): FileUser[] {
  const parents = new Map(rows.map((r) => [r.pid, r.ppid]));
  const own = (pid: number) => {
    const seen = new Set<number>();
    for (let p: number | undefined = pid; p && !seen.has(p); p = parents.get(p)) {
      if (p === self) return true;
      seen.add(p);
    }
    return false;
  };
  return rows.map(({ pid, command, paths }) => ({ command, paths, own: own(pid) }));
}

/** Every process's open files. Rejects if they can't be listed, so nothing is taken to be unused by mistake. */
export async function fileUsers(): Promise<FileUser[]> {
  const rows = await new Promise<OpenFilesRow[]>((resolve, reject) => {
    execFile(
      LSOF,
      ["-nPw", "-F", "pRcn"],
      { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 256 * 1024 * 1024, timeout: 60_000 },
      // lsof exits 1 when it couldn't look at something, still listing the rest.
      (err, stdout) => {
        if (lsofMissing(err)) resolve(procFileUsers());
        else if (err && err.code !== 1) reject(err);
        else resolve(parseOpenFiles(stdout));
      },
    );
  });
  // It always sees at least this process.
  if (!rows.some((r) => r.pid === process.pid && r.paths.length)) throw new Error("Nimis couldn't check which folders are in use.");
  return markOwn(rows);
}
