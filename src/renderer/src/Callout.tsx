import { Info, Lightbulb, type LucideIcon, MessageSquareWarning, OctagonAlert, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { CALLOUT_LABELS, type CalloutKind } from "@shared/callouts";
import { cn } from "@/lib/utils";

// GitHub's icons and colors, in the app's status colors, which every theme keeps readable on their own tints.
const LOOK: Record<CalloutKind, { icon: LucideIcon; box: string; title: string }> = {
  note: { icon: Info, box: "border-info/30 border-s-info bg-info/10", title: "text-info" },
  tip: { icon: Lightbulb, box: "border-success/30 border-s-success bg-success/10", title: "text-success" },
  important: { icon: MessageSquareWarning, box: "border-merged/30 border-s-merged bg-merged/10", title: "text-merged" },
  warning: { icon: TriangleAlert, box: "border-warning/30 border-s-warning bg-warning/10", title: "text-warning" },
  caution: { icon: OctagonAlert, box: "border-destructive/30 border-s-destructive bg-destructive/10", title: "text-destructive" },
};

/** A callout in a reply (see src/shared/callouts.ts). */
export function Callout({ kind = "note", children }: { kind?: CalloutKind; children?: ReactNode }) {
  const { icon: Icon, box, title } = LOOK[kind];
  return (
    <div role="note" data-callout={kind} className={cn("my-4 flex flex-col gap-2 rounded-md border border-s-4 px-3 py-2.5 *:my-0", box)}>
      <p className={cn("flex items-center gap-1.5 font-medium", title)}>
        <Icon className="size-4 shrink-0" aria-hidden />
        {CALLOUT_LABELS[kind]}
      </p>
      {children}
    </div>
  );
}
