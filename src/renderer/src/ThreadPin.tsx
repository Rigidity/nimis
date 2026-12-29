import { Pin } from "lucide-react";
import { cn } from "@/lib/utils";

export function ThreadPin({ pinned, toggle, className }: { pinned: boolean; toggle: () => void; className?: string }) {
  const label = pinned ? "Unpin thread" : "Pin thread";
  return (
    <button type="button" aria-label={label} title={label} onClick={toggle}
      className={cn("flex size-6 shrink-0 items-center justify-center rounded hover:bg-sidebar-accent hover:text-sidebar-foreground",
        pinned ? "text-info" : "text-muted-foreground opacity-0 max-md:opacity-100 pointer-coarse:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100", className)}>
      <Pin className={cn("size-3.5", pinned && "fill-current")} />
    </button>
  );
}
