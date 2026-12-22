// Pauses and resumes media players on Linux through MPRIS, the D-Bus interface Spotify, Rhythmbox, VLC and
// browsers offer. busctl comes with systemd and answers in JSON, so this needs no package or D-Bus library.

import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** Calls a D-Bus method (service, object, interface, method, then its arguments' types and values) and returns the first value of its answer. */
export type BusCall = (...call: string[]) => Promise<unknown>;

const busctl: BusCall = async (...call) => {
  const { stdout } = await execute("busctl", ["--user", "--json=short", "--timeout=2", "call", ...call], { timeout: 4000 });
  return stdout.trim() ? JSON.parse(stdout).data[0] : undefined;
};

const PREFIX = "org.mpris.MediaPlayer2.";
const OBJECT = "/org/mpris/MediaPlayer2";
const PLAYER = "org.mpris.MediaPlayer2.Player";
/** How often, 100 ms apart, to check whether a player has done as asked. */
const CHECKS = 10;

/**
 * Pauses every playing player and returns the ones it paused, or resumes those given in `resume`. Players
 * go by their connection's own name (":1.42"), which D-Bus never reuses: one that quit and started again
 * is another player. Without D-Bus, busctl or a player it does nothing.
 */
export async function controlPlayers(resume: string, call: BusCall = busctl): Promise<string> {
  const bus = (method: string, ...args: string[]) => call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", method, ...args);
  const status = async (player: string) =>
    (await call(player, OBJECT, "org.freedesktop.DBus.Properties", "Get", "ss", PLAYER, "PlaybackStatus") as { data: string }).data;

  /** Whether the player gets to `wanted`. It can answer before its status changes, or change without answering in time. */
  const reaches = async (player: string, wanted: string) => {
    for (let check = 0; check < CHECKS; check++) {
      if (check) await delay(100);
      if (await status(player) === wanted) return true;
    }
    return false;
  };

  if (resume) {
    const results = await Promise.allSettled(resume.split(" ").map(async (player) => {
      if (!await bus("NameHasOwner", "s", player) || await status(player) !== "Paused") return;
      await call(player, OBJECT, PLAYER, "Play");
      // Otherwise a reading that starts right away would find it still paused, and play over it.
      await reaches(player, "Playing");
    }));
    // Only once all are done, so trying again never overlaps this.
    for (const result of results) if (result.status === "rejected") throw result.reason;
    return "";
  }

  const names = await (bus("ListNames") as Promise<string[]>).catch(() => []);
  // playerctld passes calls on to whichever player was used last, which is listed itself.
  const players = names.filter((name) => name.startsWith(PREFIX) && name !== `${PREFIX}playerctld`);
  // One that has just quit has no owner. A player can have two names.
  const owners = new Set(await Promise.all(players.map((name) => (bus("GetNameOwner", "s", name) as Promise<string>).catch(() => ""))));
  owners.delete("");
  const paused = await Promise.all([...owners].map(async (player) => {
    try {
      // Chromium offers what Nimis itself plays, read aloud included.
      if (await bus("GetConnectionUnixProcessID", "s", player) === process.pid) return "";
      if (await status(player) !== "Playing") return "";
      // Its status decides, since some ignore Pause.
      await call(player, OBJECT, PLAYER, "Pause").catch(() => {});
      // One that stops answering may still pause, and resuming checks again.
      if (await reaches(player, "Paused").catch(() => true)) return player;
    } catch (error) {
      console.warn("[nimis] Couldn't pause a media player for read aloud", error);
    }
    return "";
  }));
  return paused.filter(Boolean).join(" ");
}
