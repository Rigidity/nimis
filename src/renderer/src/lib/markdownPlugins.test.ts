import { defaultRehypePlugins } from "streamdown";
import { describe, expect, it } from "vitest";
import { bindOptions, REHYPE_PLUGINS, REMARK_PLUGINS } from "./markdownPlugins";

describe("bindOptions", () => {
  it("calls the plugin with its options and the processor as this", () => {
    const calls: unknown[][] = [];
    const transformer = () => undefined;
    const plugin = function (this: unknown, ...args: unknown[]) {
      calls.push([this, ...args]);
      return transformer;
    };
    const bound = bindOptions([plugin, { a: 1 }]) as (this: unknown) => unknown;
    const processor = {};
    expect(bound.call(processor)).toBe(transformer);
    expect(calls).toEqual([[processor, { a: 1 }]]);
  });

  it("leaves bare plugins as they are", () => {
    const plugin = () => undefined;
    expect(bindOptions(plugin)).toBe(plugin);
  });

  it("leaves no options for Streamdown to serialize", () => {
    for (const p of [...REHYPE_PLUGINS, ...REMARK_PLUGINS]) expect(typeof p).toBe("function");
  });

  it("keeps Streamdown's bare default plugins by identity", () => {
    const bare = Object.values(defaultRehypePlugins).filter((p) => !Array.isArray(p));
    for (const p of bare) expect(REHYPE_PLUGINS).toContain(p);
  });
});
