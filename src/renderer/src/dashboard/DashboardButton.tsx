import { BellDot, LayoutDashboard } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { TONE } from "../status";

const needText = (n: number) => `${n} ${n === 1 ? "needs" : "need"} you`;

/** The way to the dashboard from anywhere, with how many things there wait for the user. */
export function DashboardButton({ needs, current, onOpen, className }: { needs: number; current: boolean; onOpen: () => void; className?: string }) {
  return (
    <button
      type="button"
      aria-label={needs ? `Dashboard, ${needText(needs)}` : "Dashboard"}
      aria-current={current ? "page" : undefined}
      title="Open the dashboard"
      className={cn(
        "no-drag flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium tabular-nums",
        needs ? cn(TONE.info.badge, "hover:opacity-80") : "text-muted-foreground hover:bg-accent hover:text-foreground",
        className,
      )}
      onClick={onOpen}
    >
      {needs ? <BellDot className="size-3.5" /> : <LayoutDashboard className="size-3.5" />}
      {needs ? needText(needs) : "Dashboard"}
    </button>
  );
}

/** The sidebar's first row. */
export function DashboardRow({ needs, current, onOpen }: { needs: number; current: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      aria-label={needs ? `Dashboard, ${needText(needs)}` : "Dashboard"}
      aria-current={current ? "page" : undefined}
      className={cn("flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-sidebar-accent pointer-coarse:h-10", current && "bg-sidebar-accent text-sidebar-accent-foreground")}
      onClick={onOpen}
    >
      <LayoutDashboard className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-left">Dashboard</span>
      {needs > 0 && <Badge className={cn("rounded px-1.5 py-px text-[11px] tabular-nums", TONE.info.badge)}>{needs}</Badge>}
    </button>
  );
}
