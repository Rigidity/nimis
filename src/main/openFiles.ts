// Which processes have files open, run from or are working in which folders, so nothing is deleted
// under one. Like lsof without root, it only sees the current user's processes.

import { execFile } from "node:child_process";
import { lsofMissing, procFileUsers } from "./procFs";

/** A process and every path it has open, runs from or is working in. */
export interface FileUser {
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
export function parseOpenFiles(output: string): FileUser[] {
  const rows: FileUser[] = [];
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

/** Every process's open files. Rejects if they can't be listed, so nothing is taken to be unused by mistake. */
export async function fileUsers(lsof = LSOF, timeout = 60_000): Promise<FileUser[]> {
  const listed = await new Promise<FileUser[] | null>((resolve) => {
    execFile(lsof, ["-nPw", "-F", "pRcn"], { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 256 * 1024 * 1024, timeout }, (err, stdout) => {
      if (lsofMissing(err)) return resolve(null);
      // lsof exits 1 when it couldn't look at something, still listing the rest.
      if (err && err.code !== 1) console.warn(`[nimis] Couldn't list open files: ${err.message}`);
      resolve(err && err.code !== 1 ? [] : parseOpenFiles(stdout));
    });
  });
  const users = listed ?? procFileUsers();
  // It always sees at least this process.
  if (!users.some((u) => u.pid === process.pid && u.paths.length)) throw new Error("Nimis couldn't check which folders are in use.");
  return users;
}
