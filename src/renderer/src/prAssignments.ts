// The PRs coordinators follow through, for private feedback (see Backend.listPrAssignments).

import { useEffect, useMemo, useState } from "react";
import type { Thread } from "@shared/types";
import type { PrAssignment } from "@shared/workDecision";
import { errorText } from "./errors";

/**
 * Every coordinator's PR assignments, kept current: reloaded when the backend says they changed and
 * when a thread's implementing PR links change. `items` is undefined until the first load; a failed
 * load keeps the last list and says why in `error`.
 */
export function usePrAssignments(threads: readonly Thread[]): { items: PrAssignment[] | undefined; error: string } {
  const [items, setItems] = useState<PrAssignment[]>();
  const [error, setError] = useState("");
  const links = useMemo(() => threads.flatMap(t => t.links
    .filter(l => l.kind === "github-pr" && l.role === "implementing")
    .map(l => `${t.id} ${l.ref}`)).join("\n"), [threads]);
  const [revision, setRevision] = useState(0);
  useEffect(() => window.nimis.onEvent((event) => {
    if (event.type === "assignments-changed" || event.type === "thread-deleted" || event.type === "resync") setRevision(r => r + 1);
  }), []);
  useEffect(() => {
    let current = true;
    window.nimis.listPrAssignments().then(
      (list) => { if (current) { setItems(list); setError(""); } },
      (err) => { if (current) setError(errorText(err)); },
    );
    return () => { current = false; };
  }, [links, revision]);
  return useMemo(() => ({ items, error }), [items, error]);
}
