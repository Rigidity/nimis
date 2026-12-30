import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { claudeHome } from "../../test/claudeSessions";
import { tempDir } from "../../test/helpers";
import { homeSessions } from "./homeSessions";
import { readClaudeTranscript } from "./runner";
import { claudeSessionGone, copyClaudeSession } from "./sessions";

/** A session in an added account's folder, while Nimis itself runs with the existing sign-in's. */
function account() {
  const added = claudeHome();
  const folder = tempDir();
  const session = added.write(folder, (s) => {
    s.user("Water the ferns");
    s.reply("Watered.");
    s.user("And the moss");
    s.reply("Done.");
  }, { raw: ['{"cut sho'] });
  const own = claudeHome();
  onTestFinished(() => void vi.unstubAllEnvs());
  return { added, own, folder, session };
}

it("reads and copies an added account's sessions without touching the existing sign-in's folder", async () => {
  const { added, own, folder, session } = account();
  const { received } = await readClaudeTranscript(session.id, folder, added.home);
  expect([...received]).toEqual(session.rows.filter((r) => r.type === "user").map((r) => r.uuid));
  expect((await readClaudeTranscript(session.id, folder)).received.size).toBe(0);

  const before = readFileSync(session.path, "utf8");
  const copy = await copyClaudeSession(session.id, folder, session.rows[1].uuid, undefined, added.home);
  const path = join(added.folder(folder), `${copy}.jsonl`);
  expect(readFileSync(path, "utf8")).toContain("Water the ferns");
  expect(readFileSync(path, "utf8")).not.toContain("And the moss");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(session.path, "utf8")).toBe(before);
  expect(readdirSync(own.home)).toEqual([]);
});

it("takes an added account's session for gone only by its own folder", () => {
  const { added, own, folder, session } = account();
  expect(claudeSessionGone(session.id, [], added.home)).toBe(false);
  own.write(folder, (s) => s.user("Mine"));
  expect(claudeSessionGone(session.id, [])).toBe(true);
  // Known elsewhere or not, only the account's folder counts for it.
  const mine = own.write(folder, (s) => s.user("Mine too"));
  expect(claudeSessionGone(mine.id, [own.home], added.home)).toBe(true);
});

it("finds a session whose folder's long name Claude Code ended its own way", async () => {
  const home = tempDir();
  const start = "-" + "x".repeat(199);
  mkdirSync(join(home, "projects", `${start}-claude`), { recursive: true });
  writeFileSync(join(home, "projects", `${start}-claude`, "one.jsonl"), '{"uuid":"a"}\n');
  const sessions = homeSessions(home);
  expect(await sessions.load({ projectKey: `${start}-sdk`, sessionId: "one" })).toEqual([{ uuid: "a" }]);
  await sessions.append({ projectKey: `${start}-sdk`, sessionId: "two" }, [{ uuid: "b" } as never]);
  expect(readdirSync(join(home, "projects"))).toEqual([`${start}-claude`]);
  // Another project's name can start the same.
  mkdirSync(join(home, "projects", `${start}-another`));
  expect(await sessions.load({ projectKey: `${start}-sdk`, sessionId: "one" })).toEqual([{ uuid: "a" }]);
});

it("doesn't leave the account's folder", async () => {
  const home = tempDir();
  writeFileSync(join(home, "secret.jsonl"), "{}\n");
  symlinkSync(home, join(home, "projects"));
  const sessions = homeSessions(home);
  for (const key of [{ projectKey: "..", sessionId: "secret" }, { projectKey: "p", sessionId: "../../secret" }]) await expect(sessions.load(key)).rejects.toThrow("Invalid session.");
  expect(await sessions.load({ projectKey: "p", sessionId: "nothing" })).toBeNull();
});
