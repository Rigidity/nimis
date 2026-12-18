import { cn } from "@/lib/utils";
import { Separator } from "@/components/ui/separator";
import { dayLabel, fullDateTime, sameDay, timeOfDay } from "./time";

/**
 * When a chat row happened, compactly ("3:42 PM"), with the full date and time on hover. Day
 * separators carry the date, so the time alone is enough here. Nothing when `at` isn't known. A
 * message that waited in the queue says when it was queued too.
 */
export function Timestamp({ at, queuedAt, className }: { at: number | undefined; queuedAt?: number; className?: string }) {
  if (at === undefined) return null;
  const title = queuedAt === undefined ? fullDateTime(at) : `Queued ${fullDateTime(queuedAt)}\nDelivered ${fullDateTime(at)}`;
  return (
    <time dateTime={new Date(at).toISOString()} title={title} className={cn("shrink-0 text-[11px] font-normal whitespace-nowrap text-muted-foreground/70 tabular-nums", className)}>
      {queuedAt !== undefined && `Queued ${sameDay(queuedAt, at) ? timeOfDay(queuedAt) : clockDay(queuedAt)} · delivered `}
      {timeOfDay(at)}
    </time>
  );
}

/** A time on another day: "Dec 16, 3:42 PM". */
function clockDay(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Starts a day in a chat: "Today", "Yesterday", "Wednesday, December 16". */
export function DaySeparator({ at }: { at: number }) {
  return (
    <div role="separator" aria-label={dayLabel(at)} className="flex items-center gap-2.5 text-[11px] font-medium text-muted-foreground/80">
      <Separator className="flex-1" />
      <time dateTime={new Date(at).toISOString()} title={fullDateTime(at)}>{dayLabel(at)}</time>
      <Separator className="flex-1" />
    </div>
  );
}
