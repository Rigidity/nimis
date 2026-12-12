import { FoldVertical, Hourglass, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { StoredEvent } from "@shared/types";
import { Button } from "@/components/ui/button";
import { contextSize, formatTokens, staleContext } from "./compaction";
import { useThreadCompacting } from "./state";
import { compactThread } from "./threadActions";
import { formatDuration, useMinuteTick } from "./time";

/** The request each thread's notice was dismissed for, by thread id; it comes back once a later one goes stale too. */
const dismissed = new Map<string, number>();

/**
 * Above the composer of a thread whose context is large and whose prompt cache has expired:
 * suggests compacting before the next message, which would otherwise re-read all of it at full
 * price. Sending without compacting stays as it was.
 */
export function CompactNotice({ threadId, events, show }: { threadId: string; events: StoredEvent[]; show: boolean }) {
  // Its own tick, so the notice turns up once the cache expires while the thread is on screen.
  useMinuteTick();
  const size = useMemo(() => contextSize(events), [events]);
  const [, setDismissals] = useState(0);
  const [sending, setSending] = useState(false);
  // Claude Code may be compacting by itself already: it does so for a long conversation once the cache expires.
  const compacting = useThreadCompacting(threadId);
  const stale = staleContext(size, Date.now(), dismissed.get(threadId));
  if (!show || compacting || !stale) return null;

  const compact = async () => {
    setSending(true);
    await compactThread(threadId);
    setSending(false);
  };
  const dismiss = () => {
    dismissed.set(threadId, size.lastRequestAt!);
    setDismissals((n) => n + 1);
  };

  return (
    <div role="status" className="mb-2 flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 py-1.5 pr-1.5 pl-3 text-xs">
      <Hourglass className="size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">
        Idle for {formatDuration(stale.idleMs)}, so the prompt cache has expired: the next message re-reads all {formatTokens(stale.tokens)} tokens of context at full
        price. Compacting first summarizes them.
      </span>
      <Button size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={sending} onClick={() => void compact()}>
        <FoldVertical /> Compact
      </Button>
      <Button size="icon" variant="ghost" className="size-6" aria-label="Dismiss" title="Send without compacting" onClick={dismiss}>
        <X />
      </Button>
    </div>
  );
}
