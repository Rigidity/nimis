import { useEffect, useState } from "react";
import { mergeRevision, pairRevision } from "@shared/readyMerges";
import type { ThreadLink } from "@shared/types";

/** The ready PRs each of `links` has a Git conflict with, as far as that's been checked. Loaded apart from
 * the dashboard. Going by both revisions also protects the render before the effect reruns. */
export function useConflicts(links: ThreadLink[]): (link: ThreadLink) => ThreadLink[] {
  const [found, setFound] = useState<readonly string[]>([]);
  const revisions = links.map(mergeRevision).sort().join("\n");
  useEffect(() => {
    if (!revisions) return;
    let current = true;
    const load = () => {
      if (document.hidden) return;
      void window.nimis.readyConflicts().then(results => {
        if (current) setFound(results);
      }, () => { if (current) setFound([]); });
    };
    const start = setTimeout(load, 300);
    const timer = setInterval(load, 60_000);
    document.addEventListener("visibilitychange", load);
    return () => {
      current = false;
      clearTimeout(start);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [revisions]);
  return link => links.filter(other => other !== link && found.includes(pairRevision(link, other)));
}
