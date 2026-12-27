import type { EvenAppBridge } from "@evenrealities/even_hub_sdk";
import type { Phrase } from "./phrase";

export type Templates = { wake: Phrase; stop: Phrase };
type Storage = Pick<EvenAppBridge, "getLocalStorage" | "setLocalStorage">;
const connection = "nimis.connection";
const patterns = "nimis.patterns";

// Never automatically hand a credential to a different computer after a rebuild.
export async function savedKey(host: Storage, origin: string) {
  const saved = await host.getLocalStorage(connection);
  // An unusable record still needs a Forget button. Only undefined means absent.
  if (!saved) return undefined;
  const { address, key } = JSON.parse(saved);
  return address === origin && typeof key === "string" && /^[\w-]{43}$/.test(key) ? key : "";
}

export function saveKey(host: Storage, origin: string, key: string) {
  return host.setLocalStorage(connection, JSON.stringify({ address: origin, key }));
}

// Quantize the normalized bands to one byte each. No PCM or transcript.
export function savePatterns(host: Storage, { wake, stop }: Templates) {
  const encode = (p: Phrase) => btoa(p.map(frame => String.fromCharCode(...frame.map(x => 128 + Math.round(127 * x)))).join(""));
  return host.setLocalStorage(patterns, JSON.stringify([encode(wake), encode(stop)]));
}

export async function loadPatterns(host: Storage): Promise<Templates | undefined> {
  const raw = await host.getLocalStorage(patterns);
  if (!raw) return;
  const decode = (value: string) => {
    const data = atob(value);
    if (data.length % 20 || data.length < 340 || data.length > 1900) throw new Error("Teach again");
    return Array.from({ length: data.length / 20 }, (_, i) =>
      Float32Array.from({ length: 20 }, (_, k) => (data.charCodeAt(20 * i + k) - 128) / 127));
  };
  const [wake, stop] = JSON.parse(raw);
  return { wake: decode(wake), stop: decode(stop) };
}

export async function forget(host: Storage, keepToken = false) {
  const keys = keepToken ? [patterns] : [connection, patterns];
  const cleared = await Promise.all(keys.map(key => host.setLocalStorage(key, "")));
  return cleared.every(Boolean);
}
