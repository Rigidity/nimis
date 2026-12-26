import { X } from "lucide-react";
import { useRef } from "react";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { IconButton } from "./FormParts";
import type { FoundSetting } from "./settingsIndex";

/** Settings' search field, and under it what it found, chosen with the arrow keys and Enter or a click. */
export function SettingsSearch({ query, onQuery, found, onPick, autoFocus, className }: {
  query: string;
  onQuery: (query: string) => void;
  found: FoundSetting[];
  onPick: (setting: FoundSetting) => void;
  autoFocus: boolean;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const searching = !!query.trim();
  return (
    <Command
      label="Search settings"
      shouldFilter={false}
      vimBindings={false}
      loop
      className={cn("h-auto overflow-visible rounded-none bg-transparent **:data-[slot=command-input-wrapper]:rounded-md **:data-[slot=command-input-wrapper]:border **:data-[slot=command-input-wrapper]:border-input **:data-[slot=command-input-wrapper]:focus-within:border-ring **:data-[slot=command-input-wrapper]:focus-within:ring-1 **:data-[slot=command-input-wrapper]:focus-within:ring-ring **:data-[slot=command-input-wrapper]:pr-1 **:data-[slot=command-input-wrapper]:pl-2.5", className)}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !query) return;
        e.preventDefault();
        e.stopPropagation();
        onQuery("");
      }}
    >
      <div className="relative">
        <CommandInput ref={input} value={query} onValueChange={onQuery} placeholder="Search settings" autoFocus={autoFocus} className="pr-7" />
        {query && (
          <span className="absolute inset-y-0 right-1 flex items-center">
            <IconButton label="Clear search" className="size-7" onClick={() => { onQuery(""); input.current?.focus(); }}><X /></IconButton>
          </span>
        )}
      </div>
      <p role="status" className={cn("px-2.5 pt-3 text-xs text-muted-foreground", (!searching || found.length > 0) && "sr-only")}>
        {!searching ? "" : found.length ? `${found.length} found` : "No settings match. Try another word."}
      </p>
      {searching && (
        <CommandList label="Settings found" className="mt-2 max-h-none overflow-visible">
          {found.map((setting) => (
            <CommandItem key={setting.id} value={setting.id} onSelect={() => onPick(setting)} className="items-start gap-2.5 px-2.5 max-md:py-2.5">
              <setting.icon className="mt-0.5" />
              <span className="min-w-0">
                <span className="block wrap-anywhere">{setting.label}</span>
                <span className="block text-xs text-muted-foreground">{setting.hint}</span>
              </span>
            </CommandItem>
          ))}
        </CommandList>
      )}
    </Command>
  );
}
