import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** The folders in `projects` that may be the project's. Claude Code cuts a long name short and ends it its own way, so those are found by their start. */
export async function projectFolders(projects: string, projectKey: string): Promise<string[]> {
  if (projectKey.length <= 200) return [projectKey];
  return (await readdir(projects).catch(() => [])).filter((name) => name.startsWith(projectKey.slice(0, 200)));
}

/**
 * The sessions Claude Code keeps in an added account's folder, for the SDK's own session functions. Those
 * otherwise look where CLAUDE_CONFIG_DIR says for the whole process, which is the existing sign-in's.
 */
export function homeSessions(home: string): SessionStore {
  const projects = join(home, "projects");
  const file = async ({ projectKey, sessionId, subpath }: SessionKey) => {
    const names = await projectFolders(projects, projectKey);
    const folder = names.find((name) => existsSync(join(projects, name, `${sessionId}.jsonl`))) ?? names[0] ?? projectKey;
    const path = join(projects, folder, ...(subpath === undefined ? [`${sessionId}.jsonl`] : [sessionId, `${subpath}.jsonl`]));
    if (!path.startsWith(projects + "/")) throw new Error("Invalid session.");
    return path;
  };
  return {
    async load(key) {
      const text = await readFile(await file(key), "utf8").catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (text === null) return null;
      return text.split("\n").flatMap((line): SessionStoreEntry[] => {
        try {
          return line.trim() ? [JSON.parse(line) as SessionStoreEntry] : [];
        } catch {
          return []; // Cut short by a crash.
        }
      });
    },
    async append(key, entries) {
      if (!entries.length) return;
      const path = await file(key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await appendFile(path, entries.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
    },
  };
}
