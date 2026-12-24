import { useCallback, useEffect, useState } from "react";
import { errorText } from "./errors";

/** Why something isn't there, and a way to try again: undefined while that runs. */
export interface Missing {
  reason: string;
  retry?: () => void;
}

/** Follows a first load that can fail, for a LoadFailure where its result would be. The caller sets `load`, which `retry` runs. */
export function useFirstLoad() {
  const [state, setState] = useState<{ reason: string | null; retrying: boolean }>({ reason: null, retrying: false });
  const [first] = useState(() => ({
    load: () => {},
    failed: (err: unknown) => setState({ reason: errorText(err), retrying: false }),
    /** It loaded, or something else is loading now. */
    clear: () => setState((s) => (s.reason === null && !s.retrying ? s : { reason: null, retrying: false })),
  }));
  const retry = useCallback(() => {
    setState((s) => ({ ...s, retrying: true }));
    first.load();
  }, [first]);
  const missing: Missing | null = state.reason === null ? null : { reason: state.reason, retry: state.retrying ? undefined : retry };
  return { missing, first };
}

/** Runs `load` once, as its component shows. `load` keeps what it gets. */
export function useLoadOnce(load: () => Promise<void>): Missing | null {
  const { missing, first } = useFirstLoad();
  useEffect(() => {
    let current = true;
    first.load = () => void load().then(() => current && first.clear(), (err) => current && first.failed(err));
    first.load();
    return () => {
      current = false;
    };
  }, []);
  return missing;
}
