import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "../test/helpers";
import { lowBelow, readSpace, SpaceWatch } from "./diskSpace";

const GB = 1024 ** 3;

function watch(total = 1000 * GB) {
  const state = { free: 200 * GB, saved: null as "shown" | "dismissed" | null, broken: false };
  const changed = vi.fn();
  const make = () =>
    new SpaceWatch({
      load: () => state.saved,
      save: (saved) => (state.saved = saved),
      read: async () => {
        if (state.broken) throw new Error("gone");
        return { free: state.free, total };
      },
      changed,
    });
  return { state, changed, make, space: make() };
}

describe("low disk space", () => {
  it("is 60 GB on a large disk and a tenth of a small one", () => {
    expect(lowBelow(2000 * GB)).toBe(60 * GB);
    expect(lowBelow(250 * GB)).toBe(25 * GB);
  });

  it("warns once, across restarts, until space has recovered", async () => {
    const t = watch();
    expect(await t.space.check()).toMatchObject({ low: false, warn: false });
    t.state.free = 59 * GB;
    expect(await t.space.check()).toMatchObject({ low: true, warn: true });
    await t.space.check();
    expect(t.changed).toHaveBeenCalledTimes(1);
    t.space.dismiss();
    expect(await t.make().check()).toMatchObject({ low: true, warn: false });
    // Just over the threshold isn't recovered, so dropping again says nothing.
    t.state.free = 61 * GB;
    expect(await t.space.check()).toMatchObject({ low: false, warn: false });
    t.state.free = 58 * GB;
    expect(await t.space.check()).toMatchObject({ low: true, warn: false });
    t.state.free = 80 * GB;
    await t.space.check();
    t.state.free = 58 * GB;
    expect(await t.space.check()).toMatchObject({ warn: true });
  });

  it("takes the warning away by itself once space has recovered", async () => {
    const t = watch();
    t.state.free = 10 * GB;
    await t.space.check();
    t.state.free = 100 * GB;
    expect(await t.space.check()).toMatchObject({ warn: false });
    expect(t.changed).toHaveBeenCalledTimes(2);
  });

  it("says nothing when the space can't be read, and reads it for a folder that isn't there yet", async () => {
    const t = watch();
    t.state.broken = true;
    expect(await t.space.check()).toBeNull();
    expect(t.state.saved).toBeNull();
    const { free, total } = await readSpace(join(tempDir(), "not", "yet"));
    expect(free).toBeGreaterThan(0);
    expect(total).toBeGreaterThanOrEqual(free);
  });
});
