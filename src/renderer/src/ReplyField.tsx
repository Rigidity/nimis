import { ArrowUp } from "lucide-react";
import type { RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { touchScreen } from "./narrow";
import { shouldSubmitOnEnter } from "./promptEnter";

/** The one field for saying anything to an agent about an item: Enter or the arrow sends it, at once. `ready`: whether there's something to send, which can be a choice above it. */
export function ReplyField({ label, placeholder, value, onChange, onSend, ready, busy, invalid, className, field }: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  ready: boolean;
  busy: boolean;
  invalid?: boolean;
  className?: string;
  field?: RefObject<HTMLTextAreaElement | null>;
}) {
  return (
    <div className="relative">
      <Textarea ref={field} aria-label={label} aria-invalid={invalid} placeholder={placeholder} rows={1} readOnly={busy} value={value}
        className={cn("max-h-60 min-h-9 resize-none py-1.5 pr-10 pointer-coarse:min-h-11 pointer-coarse:py-2.5 pointer-coarse:pr-12", className)}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !shouldSubmitOnEnter(e.nativeEvent, touchScreen(), false)) return;
          e.preventDefault();
          if (ready && !busy) onSend();
        }} />
      {/* Not `disabled` while it's sent, which would drop the focus from it. */}
      <Button type="button" size="icon-sm" variant="ghost" className="absolute right-0.5 bottom-0.5 pointer-coarse:size-10 aria-disabled:opacity-50"
        aria-label="Send" disabled={!ready} aria-disabled={busy || undefined} onClick={() => { if (!busy) onSend(); }}><ArrowUp /></Button>
    </div>
  );
}
