import type { ChangeTotals } from "@shared/types";
import { cn } from "@/lib/utils";

/** Lines added and removed, as "+12 −3" in the theme's colours. */
export function ChangeCounts({ totals, className }: { totals: Pick<ChangeTotals, "added" | "removed">; className?: string }) {
  return (
    <span className={cn("flex shrink-0 items-center gap-1 font-mono tabular-nums", className)}>
      <span className="text-success">+{totals.added}</span>
      <span className="text-destructive">−{totals.removed}</span>
    </span>
  );
}
