// Made-up Claude Code sessions, as a terminal's would be on disk, in a temporary folder that stands in for ~/.claude.

import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { tempDir } from "./helpers";

export type Row = Record<string, unknown> & { uuid: string };

/** Points Claude Code's files at an empty temporary folder until the test unstubs its environment. */
export function claudeHome() {
  const home = tempDir();
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  return {
    home,
    /** Where the transcripts of sessions started in `folder` are. */
    folder(folder: string) {
      const name = realpathSync(folder).normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-");
      return join(home, "projects", name.length > 200 ? `${name.slice(0, 200)}-abc123` : name);
    },
    /** Writes a session started in `folder` and returns its ID, file and rows. `raw` lines go after them as they are. */
    write(folder: string, build: (s: SessionRows) => void, { raw = [] as string[], ...head }: Record<string, unknown> & { raw?: string[] } = {}) {
      const id = randomUUID();
      const rows = new SessionRows(id, realpathSync(folder), head);
      build(rows);
      const dir = this.folder(folder);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${id}.jsonl`);
      writeFileSync(path, [...rows.all.map((r) => JSON.stringify(r)), ...raw].join("\n") + "\n");
      return { id, path, rows: rows.all };
    },
    /** Records the session as open in the process `pid`, as Claude Code does. */
    open(id: string, pid = process.pid) {
      mkdirSync(join(home, "sessions"), { recursive: true });
      writeFileSync(join(home, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id }));
    },
  };
}

/** Builds a transcript row by row, each after the last unless given another parent. */
export class SessionRows {
  all: Row[] = [];
  last: string | null = null;
  private at = Date.UTC(2026, 10, 2, 9);

  constructor(private id: string, private cwd: string, private head: Record<string, unknown>) {}

  add(row: Record<string, unknown>, parent = this.last): string {
    const uuid = randomUUID();
    this.all.push({
      parentUuid: parent, isSidechain: false, userType: "external", cwd: this.cwd, sessionId: this.id, version: "2.1.300", entrypoint: "cli",
      gitBranch: "main", timestamp: new Date((this.at += 60_000)).toISOString(), ...this.head, ...row, uuid,
    });
    return (this.last = uuid);
  }

  user(content: unknown, extra: Record<string, unknown> = {}, parent?: string | null) {
    return this.add({ type: "user", message: { role: "user", content }, ...extra }, parent);
  }

  reply(content: unknown, { id = randomUUID(), model = "claude-haiku-5-5", parent }: { id?: string; model?: string; parent?: string } = {}) {
    return this.add({ type: "assistant", message: { id, role: "assistant", model, content: typeof content === "string" ? [{ type: "text", text: content }] : content } }, parent);
  }

  call(id: string, name: string, input: unknown, how?: { id?: string; parent?: string }) {
    return this.reply([{ type: "tool_use", id, name, input }], how);
  }

  result(id: string, content: unknown, parent?: string) {
    return this.user([{ type: "tool_result", tool_use_id: id, content }], {}, parent);
  }
}
