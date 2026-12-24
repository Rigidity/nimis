import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ReactElement, ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export type PendingOption = { label: string; hint: string };

export function PendingTooltip({ option, children }: { option?: PendingOption; children: ReactElement }) {
  if (!option) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-xs wrap-anywhere">{option.hint}</TooltipContent>
    </Tooltip>
  );
}

/** A composer toolbar pill's trigger. In a narrow composer it does without its arrow, leaving room for the label. */
export const pillTrigger = "h-7! min-w-0 rounded-full px-2.5 text-xs gap-1.5 shadow-none @max-md/composer:[&>svg:last-child]:hidden";

/** A select over a fixed list. As a `pill` it shows `icon` and sits in a composer's toolbar. */
export function OptionSelect<T extends string>(props: {
  label: string;
  icon?: ReactNode;
  /** A `description` is the option's tooltip, which screen readers also read. */
  options: { value: T; label: string; description?: string }[];
  value: T;
  onChange: (value: T) => void;
  onOpenChange?: (open: boolean) => void;
  pill?: boolean;
  pending?: PendingOption;
  id?: string;
  disabled?: boolean;
}) {
  return (
    // Belongs to no form: sending from the composer resets its form, which would put this back to what it was when it mounted.
    <Select form="none" onOpenChange={props.onOpenChange} value={props.value} onValueChange={(v) => props.onChange(v as T)} disabled={props.disabled}>
      <PendingTooltip option={props.pending}>
        <SelectTrigger id={props.id} size="sm" className={props.pending ? pillTrigger + " text-warning" : props.pill ? pillTrigger : "w-full"}
          aria-label={props.pending ? `${props.label}. ${props.pending.hint}` : props.label}>
          {props.pill && props.icon}
          <SelectValue>{props.pending?.label}</SelectValue>
        </SelectTrigger>
      </PendingTooltip>
      <SelectContent>
        {props.pending && <p className="hidden max-w-64 p-2 text-xs text-warning pointer-coarse:block">{props.pending.hint}</p>}
        {props.options.map((m) => (
          <SelectItem key={m.value} value={m.value} title={m.description}>
            {m.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Preset numbers for a select, with `current` added in order when it's set to something else (through the API). */
export function withCurrent(presets: readonly number[], current: number | null): number[] {
  return current === null || presets.includes(current) ? [...presets] : [...presets, current].sort((a, b) => a - b);
}
