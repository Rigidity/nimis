// Makes threads of Claude Code sessions the user started outside Nimis. The thread resumes a copy, so the
// original is never written to and can stay open in its terminal: each carries on by itself. Listing and
// importing run no turn. Only the user's next message does.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mapLimit } from "@shared/mapLimit";
import { PROVIDERS, providerLabel } from "@shared/providers";
import type { NewThreadDefaults } from "@shared/projectDefaults";
import { type ImportableSession, NO_PROJECT, type Project, type Settings, type Thread } from "@shared/types";
import { copyClaudeSession, findClaudeSessions, openSessions, readClaudeSession } from "./claude/sessions";
import type { Store } from "./db";
import { listWorktrees, realPath } from "./git";
import { fitTitle, promptTitle } from "./titler";

/** Bigger transcripts would hold up everything else while they're copied. */
export const MAX_SESSION_BYTES = 256 * 1024 * 1024;

/** What importing needs of the backend. */
export interface ImportHost {
  settings(): Settings;
  defaults(projectId: string): NewThreadDefaults;
  /** Throws if the folder is one a withheld private thread uses. */
  checkFolder(path: string): void;
  /** The model asked for, or without one the user's default for Claude Code in the project. */
  model(projectId: string, model?: string): string;
  /** Whether a thread in the folder starts out hidden from other computers, as one hidden there makes it. */
  hidden(path: string): boolean | null;
  /** Whether the folder is being removed. */
  removing(path: string): boolean;
  imported(thread: Thread): void;
}

export class SessionImports {
  private importing = new Set<string>();

  constructor(private store: Store, private host: ImportHost) {}

  /** The sessions the user can import into the project, the latest first. */
  async list(projectId: string): Promise<ImportableSession[]> {
    const project = this.project(projectId);
    const open = await openSessions();
    const sessions = await mapLimit(await this.folders(project), 6, async ({ path, branch }) => {
      const missing = !existsSync(path);
      const found = await findClaudeSessions(path, open);
      return found.map(({ bytes, ...s }): ImportableSession => ({
        ...s, folder: path, branch, worktree: path !== project.path,
        blocked: missing ? "Its folder no longer exists."
          : bytes > MAX_SESSION_BYTES ? `It's too big to import (over ${MAX_SESSION_BYTES / 1024 ** 2} MB).` : null,
      }));
    });
    // Read last, so one imported meanwhile isn't offered.
    const taken = this.store.takenSessions();
    return sessions.flat().filter((s) => !taken.has(s.id)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Makes a thread that carries on from a copy of the session, with its history. */
  async import(projectId: string, sessionId: string): Promise<Thread> {
    if (this.importing.has(sessionId)) throw new Error("This session is already being imported.");
    this.importing.add(sessionId);
    try {
      // Only what the list offers: the ID comes from the page.
      const session = (await this.list(projectId)).find((s) => s.id === sessionId);
      if (!session) throw new Error("This session can't be imported. It may be gone, or already a thread.");
      if (session.blocked) throw new Error(session.blocked);
      const { folder } = session;
      const history = await readClaudeSession(sessionId, folder);
      const fits = fitTitle(session.title);
      const title = fits ?? promptTitle(session.title);
      const copy = await copyClaudeSession(sessionId, folder, history.last, `${title} (Nimis)`).catch((err) => {
        console.error("[import] copying a session failed", err);
        throw new Error("This session couldn't be copied. Its file may be damaged.");
      });
      this.store.ownSession(copy);

      // Any of this can have changed while the session was copied.
      const project = this.project(projectId);
      if (!existsSync(folder)) throw new Error("Its folder no longer exists.");
      if (this.host.removing(folder)) throw new Error("Its worktree is being removed, or the thread it belongs to is being deleted.");
      const defaults = this.host.defaults(projectId);
      const now = Date.now();
      const listed = PROVIDERS.claude.models.some((m) => m.value === history.model);
      const thread = this.store.importThread({
        id: randomUUID(), projectId: project.id, title,
        // The name the user picked it by stays through the first turns, and is then checked now and then like any other.
        titleSource: fits ? "auto" : "prompt", titledAtTurn: fits ? 1 : 0,
        status: "idle",
        // Never a worktree of its own, even in one: Nimis would delete that with the thread.
        workspace: "local", cwd: folder, worktreePath: null, branch: null,
        sessionId: copy, provider: "claude",
        model: this.host.model(projectId, listed ? history.model! : undefined),
        hideFromComputers: this.host.hidden(folder),
        // Never what the session ran with: that's for the user to choose here.
        permissionMode: defaults.defaultPermissionMode, effort: defaults.defaultEffort,
        costUsd: 0, error: null, createdAt: now, updatedAt: now,
      }, sessionId, [
        ...history.messages.map(({ at, message }) => ({ at, event: { kind: "imported" as const, message } })),
        { at: now, event: { kind: "import-end", provider: "claude", ...(history.cut && { cut: true as const }) } },
      ]);
      this.host.imported(thread);
      return thread;
    } finally {
      this.importing.delete(sessionId);
    }
  }

  private project(id: string): Project {
    const project = id === NO_PROJECT ? undefined : this.store.getProject(id);
    if (!project) throw new Error("Unknown project.");
    if (project.assistant) throw new Error("The assistant's project holds only the assistant.");
    if (!this.host.settings().providers.includes("claude")) throw new Error(`${providerLabel("claude")} is turned off. Turn it on in Settings to import its sessions.`);
    return project;
  }

  /** The project's folder and its repository's worktrees, whoever made them. */
  private async folders(project: Project): Promise<{ path: string; branch: string | null }[]> {
    // Without the main checkout: it's the project's folder, or one this project is only part of or a worktree of.
    const worktrees = (await listWorktrees(project.path).catch(() => [])).slice(1);
    const root = realPath(project.path);
    return [{ path: project.path, branch: null }, ...worktrees.filter((w) => realPath(w.path) !== root)].filter(({ path }) => {
      try {
        this.host.checkFolder(path);
        return true;
      } catch {
        return false;
      }
    });
  }
}
