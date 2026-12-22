import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Run separately for each player so a missing permission or a slow response from one can't
// keep the other paused. Never launch a player, send a toggle, or resume a new instance.
export const musicScript = `
ObjC.import("AppKit");
function run(args) {
  const id = args[0];
  const resume = Number(args[1]);
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(id);
  // JXA can bridge an empty collection's count as the string "0".
  if (!(Number(apps.count) > 0)) return "";
  const pid = Number(apps.firstObject.processIdentifier);
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  if (resume && resume !== pid) return "";
  const player = Application(id);
  if (resume) {
    if (player.playerState() === "paused") player.play();
  } else if (player.playerState() === "playing") {
    player.pause();
    return String(pid);
  }
  return "";
}
`;

async function control(id: string, resume: string): Promise<string> {
  const { stdout } = await execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", musicScript, id, resume], { timeout: 4000 });
  return stdout.trim();
}

/** One desktop window, one player. A stop can arrive while macOS is still asking for permission.
 * Serialize changes per app and recheck the latest request before acting on a queued stop. */
export class ReadAloudMusic {
  private active = false;
  private readonly players;

  /** `command` pauses the player and returns what it paused, or resumes that. Linux's covers every player (see controlPlayers). */
  constructor(private readonly command = control, ids = ["com.apple.Music", "com.spotify.client"]) {
    this.players = ids.map((id) => ({ id, paused: "", pending: Promise.resolve() }));
  }

  async setActive(active: boolean): Promise<void> {
    if (active !== this.active) {
      this.active = active;
      for (const player of this.players) {
        player.pending = player.pending.then(async () => {
          if (active !== this.active || active === Boolean(player.paused)) return;
          // A failed resume is safe to retry because the script checks state and process again.
          for (let attempt = 0; ; attempt++) {
            try {
              player.paused = await this.command(player.id, player.paused);
              return;
            } catch (error) {
              if (!active && !this.active && attempt === 0) continue;
              console.warn(`[nimis] Couldn't control ${player.id} for read aloud`, error);
              player.paused = "";
              return;
            }
          }
        });
      }
    }
    await Promise.all(this.players.map((p) => p.pending));
  }
}
