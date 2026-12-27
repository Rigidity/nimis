import { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardLive } from "@shared/dashboardPage";
import { useWindowFocused } from "../alerts";
import { reconciled, submissions, subscribe } from "./submissions";
import { errorText } from "../errors";

/** How often the page reads again, for what no event tells it (a thread no longer coordinated), and says whether the user used it meanwhile. */
const REFRESH_MS = 60_000;

/** The last answer, so coming back to the page shows it at once while a new one loads. */
let last: DashboardLive | null = null;

/**
 * What the page needs from the backend, read again when `key` changes. While the user is at the page, and
 * it's `showing` what it lists, this also records that they looked. A page left open on an unattended
 * screen doesn't count.
 */
export function useDashboardLive(key: string, showing: boolean): { live: DashboardLive | null; failed: string | null; retry: () => void } {
  const [live, setLive] = useState(last);
  const [failed, setFailed] = useState<string | null>(null);
  const looking = useWindowFocused() && showing;
  const request = useRef(0);
  const load = useCallback(async (looking: boolean) => {
    const id = ++request.current;
    const before = submissions();
    try {
      const next = await window.nimis.dashboardLive(looking);
      if (id !== request.current) return;
      last = next;
      setLive(next);
      reconciled(before);
      setFailed(null);
    } catch (err) {
      if (id === request.current) setFailed(errorText(err));
    }
  }, []);

  useEffect(() => () => void request.current++, []);

  useEffect(() => {
    if (!looking) return;
    void load(true);
    let used = false;
    const use = () => (used = true);
    const signs = ["pointermove", "pointerdown", "keydown", "wheel", "touchmove"] as const;
    for (const sign of signs) window.addEventListener(sign, use, { passive: true });
    const timer = setInterval(() => {
      void load(used);
      used = false;
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
      for (const sign of signs) window.removeEventListener(sign, use);
    };
  }, [looking, load]);

  useEffect(() => {
    // Threads often finish together.
    const timer = setTimeout(() => void load(false), 300);
    return () => clearTimeout(timer);
  }, [key, load]);

  useEffect(() => window.nimis.onEvent((e) => {
    if (e.type === "resync" || e.type === "dashboard-changed" || e.type === "queue-updated"
      || (e.type === "tasks-changed" || e.type === "thread-updated") && last?.actions?.some(a =>
        a.threadId === (e.type === "thread-updated" ? e.thread.id : e.threadId))) void load(false);
  }), [load]);

  useEffect(() => subscribe(() => {
    if (submissions().some(a => a.status !== "sending")) void load(false);
  }), [load]);

  return { live, failed, retry: () => void load(false) };
}
