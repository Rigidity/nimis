import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeProject, tempDir } from "../test/helpers";
import type { RunnerHooks } from "./runner";
import { buildJobsEnv, jobsPerSlot } from "./buildJobs";

afterEach(() => vi.unstubAllEnvs());

describe("the job limits a session starts with", () => {
  const all = (jobs: string) => ({ CARGO_BUILD_JOBS: jobs, RUST_TEST_THREADS: jobs, NEXTEST_TEST_THREADS: jobs });

  /** A project folder with these files in the folder that holds it, and an empty Cargo home. */
  function setup(files: Record<string, string> = {}) {
    const root = tempDir();
    const cwd = join(root, "project");
    mkdirSync(cwd);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return (limit: number | null, env: NodeJS.ProcessEnv = {}, cores = 14) => buildJobsEnv(cwd, limit, { CARGO_HOME: join(root, "home"), ...env }, cores);
  }

  it("are its share of the cores, at least one", () => {
    const env = setup();
    expect(env(4)).toEqual(all("3"));
    expect(env(2)).toEqual(all("7"));
    expect(env(8, {}, 4)).toEqual(all("1"));
    expect(jobsPerSlot(3, 14)).toBe(4);
  });

  it("are none when builds don't take turns, or one at a time has the whole computer", () => {
    const env = setup();
    expect(env(null)).toEqual({});
    expect(env(1)).toEqual({});
  });

  it("leave what the user's environment sets", () => {
    expect(setup()(2, { CARGO_BUILD_JOBS: "12" })).toEqual({ RUST_TEST_THREADS: "7", NEXTEST_TEST_THREADS: "7" });
  });

  it("leave what Cargo's settings say, for the project, a folder above or in it, or all the user's", () => {
    const { CARGO_BUILD_JOBS: _, ...tests } = all("7");
    for (const path of ["project/.cargo/config.toml", "project/.cargo/config", ".cargo/config.toml", "project/rust/.cargo/config.toml", "home/config.toml"]) {
      expect(setup({ [path]: '[build]\nrustc-wrapper = "sccache"\njobs = 2\n' })(2), path).toEqual(tests);
    }
    for (const text of ["build.jobs = 2", "build = { jobs = 2 }", '[build]\n"jobs" = 2']) expect(setup({ "home/config": text })(2), text).toEqual(tests);
    // Neither is a limit.
    expect(setup({ "home/config.toml": '[build]\nrustc-wrapper = "sccache"\n# jobs = 2\n' })(2)).toEqual(all("7"));
  });

  it("leave tests that run one at a time that way", () => {
    expect(setup({ "project/.cargo/config.toml": '[env]\nRUST_TEST_THREADS = "1"\n' })(2)).toEqual({ CARGO_BUILD_JOBS: "7", NEXTEST_TEST_THREADS: "7" });
    for (const text of ["[profile.default]\ntest-threads = 1\n", "[profile]\ndefault = { test-threads = 1 }\n"]) {
      expect(setup({ "project/.config/nextest.toml": text })(2), text).toEqual({ CARGO_BUILD_JOBS: "7", RUST_TEST_THREADS: "7" });
    }
  });

  it("leave what's in the user's own Cargo folder when CARGO_HOME isn't set", () => {
    const home = tempDir();
    mkdirSync(join(home, ".cargo"));
    writeFileSync(join(home, ".cargo", "config.toml"), "[build]\njobs = 2\n");
    vi.stubEnv("HOME", home);
    expect(buildJobsEnv(tempDir(), 2, {}, 14)).toEqual({ RUST_TEST_THREADS: "7", NEXTEST_TEST_THREADS: "7" });
  });

  it("reach a thread's session, from the setting", async () => {
    // The tests may run in a session, or on a computer, with limits of its own.
    for (const name of Object.keys(all(""))) vi.stubEnv(name, undefined);
    vi.stubEnv("CARGO_HOME", tempDir());
    const t = await makeProject();
    const env = async () => {
      await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
      return (t.runners.at(-1) as unknown as { hooks: RunnerHooks }).hooks.env;
    };
    expect(await env()).toEqual({});
    await t.backend.updateSettings({ buildSlots: 2 });
    expect(await env()).toEqual(all(String(jobsPerSlot(2))));
  });
});
