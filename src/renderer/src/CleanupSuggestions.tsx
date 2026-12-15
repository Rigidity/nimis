import { Archive, EyeOff, RefreshCw, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { type CleanupSuggestions, type Project, snoozeLabel } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { showError } from "./errors";
import { TONE } from "./status";

/**
 * Settings' cleanup suggestions: active threads that look finished (their PRs are merged or closed, or
 * they've had no activity for `inactiveAfterHours`) with nothing at risk, to settle one by one or never
 * suggest again. Settling is checked again first, and nothing here deletes anything.
 */
export function CleanupSuggestionsCard({
  projects,
  inactiveAfterHours,
  onOpenThread,
}: {
  projects: Project[];
  /** The saved "Suggest settling inactive threads after" setting; the list is loaded again when it changes. */
  inactiveAfterHours: number;
  onOpenThread: (threadId: string) => void;
}) {
  const [list, setList] = useState<CleanupSuggestions | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  /** Bumped by each load, so an older one finishing late (or after the page closes) is dropped. */
  const loadId = useRef(0);
  useEffect(() => () => void loadId.current++, []);

  const load = async () => {
    const id = ++loadId.current;
    setLoading(true);
    try {
      const found = await window.nimis.cleanupSuggestions();
      if (id === loadId.current) setList(found);
    } catch (err) {
      showError(err);
    } finally {
      if (id === loadId.current) setLoading(false);
    }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load again when the saved threshold changes
  useEffect(() => void load(), [inactiveAfterHours]);

  const act = async (action: () => Promise<void>, done?: string) => {
    setWorking(true);
    try {
      await action();
      if (done) toast.success(done);
    } catch (err) {
      showError(err);
    }
    setWorking(false);
    void load();
  };

  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? "Removed project";
  const busy = loading || working;

  return (
    <Card id="cleanup-suggestions" className="gap-0 py-0">
      <div className="flex items-start gap-6 px-4.5 py-4">
        <div className="min-w-0 flex-1">
          <div className="font-medium">Cleanup suggestions</div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Active threads whose PRs are merged or closed, or that have had no activity for {snoozeLabel(inactiveAfterHours * 60)}, with nothing uncommitted or unpushed. Settling one is
            checked again first, and you can take it back from its project's settled threads.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={busy}>
          <RefreshCw className={cn(loading && "animate-spin")} /> Refresh
        </Button>
      </div>
      {list &&
        (list.suggestions.length === 0 ? (
          <p className="border-t px-4.5 py-4 text-sm text-muted-foreground">Nothing to suggest.</p>
        ) : (
          <ul className="flex flex-col divide-y border-t">
            {list.suggestions.map((s) => (
              <li key={s.threadId} className="flex items-start gap-3 px-4.5 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <button type="button" className="truncate text-left text-sm hover:underline" onClick={() => onOpenThread(s.threadId)}>
                      {s.title}
                    </button>
                    <Badge className={cn("shrink-0 rounded px-1.5 py-px text-[10px]", s.reason === "pr-done" ? TONE.success.badge : "bg-muted text-muted-foreground")}>
                      {s.reason === "pr-done" ? "PR done" : "Idle"}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">
                    {projectName(s.projectId)} · {s.detail}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void act(() => window.nimis.settleSuggestion(s.threadId), `Settled ${s.title}.`)}
                  >
                    <Archive /> Settle
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    aria-label={`Don't suggest ${s.title} again`}
                    onClick={() => void act(() => window.nimis.setCleanupExcluded(s.threadId, true))}
                  >
                    <EyeOff /> Don't suggest
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ))}
      {list && list.excluded.length > 0 && (
        <div className="border-t px-4.5 py-3">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">Never suggested</div>
          <ul className="flex flex-col gap-1">
            {list.excluded.map((e) => (
              <li key={e.threadId} className="flex items-center gap-3 text-sm">
                <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpenThread(e.threadId)}>
                  {e.title} <span className="text-xs text-muted-foreground">· {projectName(e.projectId)}</span>
                </button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={`Suggest ${e.title} again`}
                  onClick={() => void act(() => window.nimis.setCleanupExcluded(e.threadId, false))}
                >
                  <Undo2 /> Suggest again
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
