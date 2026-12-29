import { type ReactNode, useRef } from "react";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { touchScreen } from "./narrow";
import { cn } from "@/lib/utils";

/**
 * A button in the top bar that shows a card on hover, focus or click, so the card can be reached
 * even when hover doesn't arrive. `open` is controlled, so the card's contents can close it.
 */
export function TopBarHoverCard(props: {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
  contentClassName?: string;
  triggerClassName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const touch = touchScreen();
  const button = (
    <button
      ref={trigger}
      className={cn("no-drag flex h-6 items-center gap-1 rounded-md px-1 text-xs text-muted-foreground tabular-nums max-md:tracking-tight max-[390px]:text-[11px] hover:bg-accent hover:text-foreground md:gap-2 md:px-2", props.triggerClassName)}
      aria-label={props.label}
      onClick={touch ? undefined : () => props.onOpenChange(true)}
    >
      {props.trigger}
    </button>
  );
  // On touch these are tap-open menus. Keep desktop hover previews nonmodal.
  if (touch) {
    return (
      <Popover open={props.open} onOpenChange={props.onOpenChange}>
        <PopoverTrigger asChild>{button}</PopoverTrigger>
        <PopoverContent align="end" className={cn("max-h-(--radix-popover-content-available-height) overflow-y-auto", props.contentClassName)}>
          {props.children}
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <HoverCard openDelay={150} closeDelay={100} open={props.open} onOpenChange={props.onOpenChange}>
      <HoverCardTrigger asChild>{button}</HoverCardTrigger>
      <HoverCardContent
        align="end"
        className={cn("max-h-(--radix-hover-card-content-available-height) overflow-y-auto", props.contentClassName)}
        // A click on the trigger isn't a click outside the card, which would close it only to open it again.
        onPointerDownOutside={(e) => {
          if (trigger.current?.contains(e.target as Node)) e.preventDefault();
        }}
      >
        {props.children}
      </HoverCardContent>
    </HoverCard>
  );
}
