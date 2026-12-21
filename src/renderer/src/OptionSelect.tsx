import type { ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export type PendingOption = { label: string; hint: string };

/** A composer toolbar pill's trigger. */
export const pillTrigger = "h-7! min-w-0 rounded-full px-2.5 text-xs gap-1.5 shadow-none";

/** A select over a fixed list. As a `pill` it shows `icon` and sits in a composer's toolbar. */
export function OptionSelect<T extends string>(props: {
  label: string;
  icon?: ReactNode;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  onOpenChange?: (open: boolean) => void;
  pill?: boolean;
  pending?: PendingOption;
  id?: string;
  disabled?: boolean;
}) {
  return (
    <Select onOpenChange={props.onOpenChange} value={props.value} onValueChange={(v) => props.onChange(v as T)} disabled={props.disabled}>
      <SelectTrigger id={props.id} size="sm" className={props.pending ? pillTrigger + " text-warning" : props.pill ? pillTrigger : "w-full"}
        title={props.pending?.hint} aria-label={props.pending ? `${props.label}. ${props.pending.hint}` : props.label}>
        {props.pill && props.icon}
        <SelectValue>{props.pending?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {props.options.map((m) => (
          <SelectItem key={m.value} value={m.value}>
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
