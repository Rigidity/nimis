import { useEffect, useState } from "react";
import { type ComputerStats, type DesktopState, STATS_FEATURE } from "@shared/desktop";

export type Reading = { stats?: ComputerStats; status?: string };

export function statsStatus(peer?: DesktopState) {
  if (!peer) return;
  if (!peer.online) return "Offline";
  if (peer.peerSharing === "off") return "Not shared";
  if (!peer.features?.includes(STATS_FEATURE)) return "Update Nimis for stats";
  if (!peer.device || !peer.trustId || !peer.peerSharing || peer.error) return "Unavailable";
}

/** Each computer polls independently. A hung call expires, and a late answer can't replace a newer one. */
export function pollStats(fetch: () => Promise<ComputerStats | undefined>, show: (reading: Reading) => void) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout>;
  function poll() {
    clearTimeout(timer);
    const request = ++generation;
    if (document.hidden) {
      show({ status: "Paused" });
      return;
    }
    timer = setTimeout(() => {
      show({ status: "Stale" });
      poll();
    }, 12_000);
    void fetch().catch(() => undefined).then(stats => {
      if (request !== generation) return;
      clearTimeout(timer);
      show(stats ? { stats } : { status: "Unavailable" });
      timer = setTimeout(poll, 5000);
    });
  }
  poll();
  document.addEventListener("visibilitychange", poll);
  return () => {
    generation++;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", poll);
  };
}

export function useComputerStats(peer?: DesktopState, details = false, failed = false): Reading {
  const status = failed ? "Stale" : statsStatus(peer);
  const device = peer?.device, trustId = peer?.trustId;
  const key = JSON.stringify([device, trustId, peer?.peerSharing, peer?.directory?.grant, status]);
  const [sample, set] = useState<Reading & { key: string }>();
  useEffect(() => {
    if (status) {
      set(undefined);
      return;
    }
    // Keep the row steady when toggling, but never reopen an old thread list.
    set(old => old?.stats && old.key === key ? { key, stats: { ...old.stats, details: undefined } } : undefined);
    return pollStats(async () => (await window.nimis.desktop({
      op: "stats", details, peer: device && trustId ? { device, trustId } : undefined,
    })).stats, value => set({ ...value, key }));
  }, [key, status, device, trustId, details]);
  return status ? { status } : sample?.key === key ? sample : { status: "Loading…" };
}

export function percent(n: number | null) {
  return n === null ? "—" : n > 0 && n < 1 ? "<1%" : Math.round(n) + "%";
}

/** Short enough for a native option. Text gives the load without relying on color. */
export function loadHint({ stats, status }: Reading) {
  if (!stats) return status ?? "Unavailable";
  const { cpu, ram } = stats;
  return [cpu !== null && "CPU " + percent(cpu), ram && "RAM " + percent(100 * ram.used / ram.total)].filter(Boolean).join(" · ") || "Load unavailable";
}
