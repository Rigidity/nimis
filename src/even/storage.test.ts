import { expect, it } from "vitest";
import { forget, loadPatterns, savedKey, saveKey, savePatterns } from "./storage";

it("remembers a connection only for the packaged computer, restores both phrases and clears them together", async () => {
  const values = new Map<string, string>();
  const host = {
    async getLocalStorage(key: string) { return values.get(key) ?? ""; },
    async setLocalStorage(key: string, value: string) { values.set(key, value); return true; },
  };
  const origin = "https://one.example";
  const key = "a".repeat(43);
  const wake = Array.from({ length: 42 }, () => new Float32Array(20).fill(0.35));
  const stop = Array.from({ length: 61 }, () => new Float32Array(20).fill(-0.2));
  expect(await saveKey(host, origin, key)).toBe(true);
  expect(await savePatterns(host, { wake, stop })).toBe(true);
  expect(await savedKey(host, origin)).toBe(key);
  expect(await savedKey(host, "https://two.example")).toBe("");
  const saved = await loadPatterns(host);
  expect(saved?.wake).toHaveLength(42);
  expect(saved?.wake[0][0]).toBeCloseTo(0.35);
  expect(saved?.stop[0][0]).toBeCloseTo(-0.2);
  expect(await forget(host, true)).toBe(true);
  expect(await savedKey(host, origin)).toBe(key);
  expect(await loadPatterns(host)).toBeUndefined();
  await savePatterns(host, { wake, stop });
  expect(await forget(host)).toBe(true);
  expect(await savedKey(host, origin)).toBeUndefined();
  expect(await loadPatterns(host)).toBeUndefined();
});
