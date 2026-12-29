import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ReactElement, ReactNode } from "react";
import { cn } from "@/lib/utils";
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
  options: { value: T; label: string; description?: string; disabled?: boolean }[];
  value: T;
  onChange: (value: T) => void;
  onOpenChange?: (open: boolean) => void;
  pill?: boolean;
  /** Shows each description under its option. */
  explain?: boolean;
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
          <SelectValue>{props.pending?.label ?? (props.explain ? props.options.find((m) => m.value === props.value)?.label : undefined)}</SelectValue>
        </SelectTrigger>
      </PendingTooltip>
      <SelectContent>
        {props.pending && <p className="hidden max-w-64 p-2 text-xs text-warning pointer-coarse:block">{props.pending.hint}</p>}
        {props.options.map((m) => (
          <SelectItem key={m.value} value={m.value} title={props.explain ? undefined : m.description} disabled={m.disabled}>
            {props.explain ? (
              <span className="flex max-w-64 flex-col whitespace-normal">
                {m.label}
                {m.description && <span className="text-xs text-muted-foreground">{m.description}</span>}
              </span>
            ) : m.label}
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
