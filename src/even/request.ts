import { pcm16 } from "../shared/pcm";
import type { Ask, Result } from "./conversation";

declare const HUB_ORIGIN: string;

export async function post(key: string, pcm: Float32Array, stopOnly: boolean, signal: AbortSignal): Promise<Result | { ready: true }> {
  const request = new AbortController();
  const cancel = () => request.abort();
  signal.addEventListener("abort", cancel);
  const timeout = setTimeout(cancel, pcm.length ? 95_000 : 10_000);
  try {
    const response = await fetch(HUB_ORIGIN + "/even/audio" + (stopOnly ? "/stop" : ""), {
      method: "POST", signal: request.signal, credentials: "omit", redirect: "error", cache: "no-store",
      headers: { authorization: "Bearer " + key, "content-type": "application/octet-stream" },
      body: pcm16(pcm).buffer as ArrayBuffer,
    });
    const data: unknown = await response.json();
    if (data && typeof data === "object") {
      if (!response.ok && "error" in data && typeof data.error === "string") return { error: data.error };
      if (response.ok && !pcm.length && "ready" in data && data.ready === true) return { ready: true };
      if (response.ok && pcm.length) {
        if ("stop" in data && data.stop === true) return { stop: true };
        if ("ignored" in data && data.ignored === true) return { ignored: true };
        if (!stopOnly && "reply" in data && typeof data.reply === "string") return { reply: data.reply };
      }
    }
    return { error: "Unexpected response. Check Nimis." };
  } catch {
    return { error: pcm.length ? "No reply. Check Nimis before repeating." : "Can't reach Nimis. Check Tailscale and Remote access." };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}

export function questions(key: string): Ask {
  return async (pcm, stopOnly, signal) => {
    const result = await post(key, pcm, stopOnly, signal);
    return "ready" in result ? { error: "Please repeat" } : result;
  };
}
