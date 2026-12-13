import { useEffect, useState } from "react";
import type { BackendEvent } from "@shared/types";

/**
 * Where a speech model on the Mac is (voice input's, Read aloud's), kept up to date: read once, then
 * followed through the events `fromEvent` picks out. Both functions must be stable (module-level).
 */
export function useModelState<S>(read: () => Promise<S>, fromEvent: (event: BackendEvent) => S | undefined, initial: S): S {
  const [state, setState] = useState<S>(initial);
  useEffect(() => {
    // Bumped by each read and each event: an event is newer than whatever an earlier read returns.
    let version = 0;
    const load = () => {
      const mine = ++version;
      void read().then((s) => mine === version && setState(s), () => {});
    };
    const off = window.nimis.onEvent((e) => {
      const next = fromEvent(e);
      if (next !== undefined) {
        version++;
        setState(next);
      }
      // Events may have been missed while a paired device was disconnected.
      if (e.type === "resync") load();
    });
    load();
    return off;
  }, [read, fromEvent]);
  return state;
}
