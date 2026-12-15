import { Button } from "@/components/ui/button";
import { Autosave, useEdits } from "./settingsDraft";

export function AutosaveStatus<T extends object>({ queue }: { queue: Autosave<T> }) {
  const { errors, pending } = useEdits(queue);
  return (
    <div role="status" className="text-xs text-muted-foreground">
      {errors.length ? (
        <div className="flex items-center gap-2 rounded-md border bg-card p-3 text-destructive">
          <span className="flex-1 wrap-anywhere">Couldn't save. {errors.join(" ")}</span>
          <Button size="sm" variant="outline" onClick={queue.retry}>Retry</Button>
        </div>
      ) : pending ? "Saving…" : "Changes save automatically"}
    </div>
  );
}
