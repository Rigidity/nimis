import { cn } from "@/lib/utils";
import { Separator } from "@/components/ui/separator";
import { dayLabel, fullDateTime, sentLabel, timeOfDay, useMinuteTick } from "./time";

/**
 * When a chat row happened, compactly ("3:42 PM"), with the full date and time on hover. Day
 * separators carry the date, so the time alone is enough here. Nothing when `at` isn't known. A
 * message that waited (in the queue, or for a restart) a minute or more says when it was sent too.
 */
export function Timestamp({ at, sentAt, className }: { at: number | undefined; sentAt?: number; className?: string }) {
  if (at === undefined) return null;
  const sent = sentLabel(at, sentAt);
  const title = sent ? `Sent ${fullDateTime(sentAt!)}\nDelivered ${fullDateTime(at)}` : fullDateTime(at);
  return (
    <time dateTime={new Date(at).toISOString()} title={title} className={cn("shrink-0 text-[11px] font-normal whitespace-nowrap text-muted-foreground tabular-nums", className)}>
      {sent && `${sent} · delivered `}
      {timeOfDay(at)}
    </time>
  );
}

/** Starts a day in a chat: "Today", "Yesterday", "Wednesday, December 16". */
export function DaySeparator({ at }: { at: number }) {
  // "Today" becomes "Yesterday" at midnight, with the thread still open.
  useMinuteTick();
  return (
    <div role="separator" aria-label={dayLabel(at)} className="flex items-center gap-2.5 text-[11px] font-medium text-muted-foreground/80">
      <Separator className="flex-1" />
      <time dateTime={new Date(at).toISOString()} title={fullDateTime(at)}>{dayLabel(at)}</time>
      <Separator className="flex-1" />
    </div>
  );
}
