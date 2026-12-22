import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type BusCall, controlPlayers } from "./mpris";
import { ReadAloudMusic } from "./readAloudMusic";

interface Player {
  names: string[];
  status: string;
  pid?: number;
  /** What Pause and Play do, if not that at once. */
  pause?: (player: Player) => void;
  play?: (player: Player) => void;
}

/** A session bus with these players, by connection name. */
function session(players: Record<string, Player>) {
  const asked: string[] = [];
  const call: BusCall = async (service, object, iface, method, _types, ...args) => {
    if (service === "org.freedesktop.DBus") {
      expect([object, iface]).toEqual(["/org/freedesktop/DBus", "org.freedesktop.DBus"]);
      const of = Object.entries(players).find(([owner, p]) => owner === args[0] || p.names.includes(args[0]!));
      if (method === "ListNames") return ["org.freedesktop.DBus", "org.freedesktop.Notifications", ...Object.entries(players).flatMap(([owner, p]) => [owner, ...p.names])];
      if (method === "NameHasOwner") return !!of;
      if (!of) throw new Error("NameHasNoOwner");
      return method === "GetNameOwner" ? of[0] : of[1].pid ?? 1;
    }
    const player = players[service!];
    if (!player) throw new Error("NameHasNoOwner");
    expect([object, iface]).toEqual(["/org/mpris/MediaPlayer2", method === "Get" ? "org.freedesktop.DBus.Properties" : "org.mpris.MediaPlayer2.Player"]);
    if (method === "Get") return { type: "s", data: player.status };
    asked.push(`${method} ${service}`);
    if (method === "Play") player.play ? player.play(player) : (player.status = "Playing");
    else if (player.pause) player.pause(player);
    else player.status = "Paused";
    return undefined;
  };
  return { asked, music: new ReadAloudMusic((_id, resume) => controlPlayers(resume, call), ["mpris"]), call };
}
const name = (n: string) => [`org.mpris.MediaPlayer2.${n}`];

describe("media players on Linux", () => {
  it("pauses those that play and resumes only those", async () => {
    const players = { ":1.1": { names: name("spotify"), status: "Playing" }, ":1.2": { names: name("rhythmbox"), status: "Paused" }, ":1.3": { names: name("mpv"), status: "Stopped" }, ":1.4": { names: [...name("vlc"), ...name("vlc.instance9")], status: "Playing" } };
    const t = session(players);
    await t.music.setActive(true);
    expect(t.asked.splice(0).sort()).toEqual(["Pause :1.1", "Pause :1.4"]);
    await t.music.setActive(false);
    expect(t.asked.sort()).toEqual(["Play :1.1", "Play :1.4"]);
    expect(players[":1.2"].status).toBe("Paused");
  });

  it("leaves a player the user started, stopped or restarted meanwhile", async () => {
    const players: Record<string, Player> = { ":1.1": { names: name("spotify"), status: "Playing" }, ":1.2": { names: name("vlc"), status: "Playing" }, ":1.3": { names: name("mpv"), status: "Playing" } };
    const t = session(players);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.music.setActive(true);
    t.asked.splice(0);
    players[":1.1"]!.status = "Playing";
    players[":1.2"]!.status = "Stopped";
    delete players[":1.3"];
    players[":1.9"] = { names: name("mpv"), status: "Paused" };
    await t.music.setActive(false);
    expect(t.asked).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("never touches Nimis's own playback or playerctld's stand-in", async () => {
    const t = session({ ":1.1": { names: name("chromium.instance1"), status: "Playing", pid: process.pid }, ":1.2": { names: name("playerctld"), status: "Playing" } });
    await t.music.setActive(true);
    await t.music.setActive(false);
    expect(t.asked).toEqual([]);
  });

  it("waits for a slow player to pause, and doesn't resume one that ignored it", async () => {
    const slow: Player = { names: name("chromium.instance2"), status: "Playing", pause: (p) => void setTimeout(() => (p.status = "Paused"), 150) };
    const live: Player = { names: name("radio"), status: "Playing", pause: () => {} };
    const lost: Player = { names: name("lost"), status: "Playing", pause: (p) => { p.status = "Paused"; throw new Error("timed out"); } };
    const t = session({ ":1.1": slow, ":1.2": live, ":1.3": lost });
    await t.music.setActive(true);
    live.status = "Paused"; // By the user, since.
    t.asked.splice(0);
    await t.music.setActive(false);
    expect(t.asked.sort()).toEqual(["Play :1.1", "Play :1.3"]);
  });

  it("pauses a player again when a reading starts before it has resumed", async () => {
    const t = session({ ":1.1": { names: name("chromium.instance2"), status: "Playing", play: (p) => void setTimeout(() => (p.status = "Playing"), 150) } });
    await t.music.setActive(true);
    const resumed = t.music.setActive(false);
    await vi.waitFor(() => expect(t.asked).toContain("Play :1.1"));
    await Promise.all([resumed, t.music.setActive(true)]);
    expect(t.asked).toEqual(["Pause :1.1", "Play :1.1", "Pause :1.1"]);
  });

  it("asks through busctl and reads its answers", async () => {
    // Prints what busctl 255 does for a player that pauses and resumes, and nothing for a call without an answer.
    const dir = mkdtempSync(join(tmpdir(), "nimis-busctl-"));
    const log = join(dir, "log"), status = join(dir, "status");
    writeFileSync(join(dir, "busctl"), `#!/bin/sh
echo "$*" >> ${log}
case "$*" in
  *ListNames) echo '{"type":"as","data":[["org.freedesktop.DBus","org.mpris.MediaPlayer2.spotify"]]}' ;;
  *GetNameOwner*) echo '{"type":"s","data":[":1.42"]}' ;;
  *GetConnectionUnixProcessID*) echo '{"type":"u","data":[1]}' ;;
  *NameHasOwner*) echo '{"type":"b","data":[true]}' ;;
  *PlaybackStatus) read -r s < ${status}; echo "{\\"type\\":\\"v\\",\\"data\\":[{\\"type\\":\\"s\\",\\"data\\":\\"$s\\"}]}" ;;
  *Pause) echo Paused > ${status} ;;
  *Play) echo Playing > ${status} ;;
esac
`, { mode: 0o755 });
    writeFileSync(status, "Playing\n");
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    const paused = await controlPlayers("");
    expect(paused).toBe(":1.42");
    expect(readFileSync(status, "utf8")).toBe("Paused\n");
    expect(await controlPlayers(paused)).toBe("");
    expect(readFileSync(status, "utf8")).toBe("Playing\n");
    vi.unstubAllEnvs();
    const calls = readFileSync(log, "utf8").split("\n");
    expect(calls[0]).toBe("--user --json=short --timeout=2 call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus ListNames");
    expect(calls).toContain("--user --json=short --timeout=2 call :1.42 /org/mpris/MediaPlayer2 org.mpris.MediaPlayer2.Player Pause");
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the others when one player fails, and tries a failed resume again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const players = { ":1.1": { names: name("spotify"), status: "Playing" }, ":1.2": { names: name("broken"), status: "Playing" } };
    const { call, asked } = session(players);
    let resumes = 0;
    const music = new ReadAloudMusic((_id, resume) => controlPlayers(resume, async (...args) => {
      if (args[0] === ":1.2") throw new Error("broken");
      if (args[3] === "Play" && !resumes++) throw new Error("busy");
      return call(...args);
    }), ["mpris"]);
    await music.setActive(true);
    await music.setActive(false);
    expect(asked).toEqual(["Pause :1.1", "Play :1.1"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("resumes a player that stopped answering once asked to pause", async () => {
    const players = { ":1.1": { names: name("spotify"), status: "Playing" } };
    const { call, asked } = session(players);
    let hung = false;
    const music = new ReadAloudMusic((_id, resume) => controlPlayers(resume, async (...args) => {
      if (hung) throw new Error("timed out");
      const answer = await call(...args);
      if (args[3] === "Pause") hung = true;
      return answer;
    }), ["mpris"]);
    await music.setActive(true);
    hung = false;
    await music.setActive(false);
    expect(asked).toEqual(["Pause :1.1", "Play :1.1"]);
  });

  it("waits for the others to resume when one can't", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const slow: Player = { names: name("chromium.instance2"), status: "Playing", play: (p) => void setTimeout(() => (p.status = "Playing"), 150) };
    const { call, asked } = session({ ":1.1": slow, ":1.2": { names: name("broken"), status: "Playing" } });
    const music = new ReadAloudMusic((_id, resume) => controlPlayers(resume, async (...args) => {
      if (args[0] === ":1.2" && args[3] === "Play") throw new Error("broken");
      return call(...args);
    }), ["mpris"]);
    await music.setActive(true);
    await music.setActive(false);
    expect(slow.status).toBe("Playing");
    expect(asked.filter((a) => a === "Play :1.1")).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("does nothing, quietly, without D-Bus or a player", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bus = vi.fn<BusCall>(async () => { throw Object.assign(new Error("spawn busctl ENOENT"), { code: "ENOENT" }); });
    const music = new ReadAloudMusic((_id, resume) => controlPlayers(resume, bus), ["mpris"]);
    await music.setActive(true);
    await music.setActive(false);
    expect(bus).toHaveBeenCalledOnce();
    const empty = session({});
    await empty.music.setActive(true);
    await empty.music.setActive(false);
    expect(empty.asked).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
