import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { musicScript, ReadAloudMusic } from "./readAloudMusic";

describe("read aloud music", () => {
  it.each([
    ["0", undefined],
    ["1", undefined],
    ["1", "0"],
    ["1", -1],
  ])("never contacts a player with app count %s and PID %s", (count, processIdentifier) => {
    const Application = vi.fn();
    const apps = {
      count,
      get firstObject() {
        if (count === "0") throw new Error("Looked up a process in an empty collection");
        return { processIdentifier };
      },
    };
    expect(runInNewContext(musicScript + "\nrun(args)", {
      args: ["music", ""],
      ObjC: { import() {} },
      $: { NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => apps } },
      Application,
    })).toBe("");
    expect(Application).not.toHaveBeenCalled();
  });

  it("only pauses playing apps and only resumes the same, still paused process", () => {
    const play = vi.fn();
    const pause = vi.fn();
    function run(state: string, resume = "", pid = 42) {
      return runInNewContext(musicScript + "\nrun(args)", {
        args: ["music", resume],
        ObjC: { import() {} },
        $: { NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => ({ count: pid ? 1 : 0, firstObject: { processIdentifier: pid } }) } },
        Application: () => ({ playerState: () => state, play, pause }),
      });
    }
    expect(run("paused")).toBe("");
    expect(run("stopped")).toBe("");
    expect(run("playing", "", 0)).toBe("");
    const pid = run("playing");
    expect(pid).toBe("42");
    expect(pause).toHaveBeenCalledTimes(1);
    run("paused", pid, 43);
    run("playing", pid);
    run("stopped", pid);
    expect(play).not.toHaveBeenCalled();
    run("paused", pid);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("waits for an in-flight pause and retries a failed resume only for the player it paused", async () => {
    let finish!: (pid: string) => void;
    const pending = new Promise<string>((resolve) => (finish = resolve));
    const command = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce("").mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce("");
    const music = new ReadAloudMusic(command);
    void music.setActive(true);
    await Promise.resolve();
    const stopped = music.setActive(false);
    finish("42");
    await stopped;
    expect(command.mock.calls).toEqual([
      ["com.apple.Music", ""], ["com.spotify.client", ""],
      ["com.apple.Music", "42"], ["com.apple.Music", "42"],
    ]);
  });

  it("skips a pending restore superseded by another reading", async () => {
    const command = vi.fn(async (_id: string, pid: string) => pid ? "" : "42");
    const music = new ReadAloudMusic(command);
    await music.setActive(true);
    void music.setActive(false);
    await music.setActive(true);
    expect(command).toHaveBeenCalledTimes(2);
    await music.setActive(false);
    expect(command).toHaveBeenCalledTimes(4);
  });
});
