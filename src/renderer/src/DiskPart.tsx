import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

/** One part of Settings' disk usage card: what it holds and how much, an action beside that, and the list, which opens under it. */
export function DiskPart({ title, summary, action, onOpen, children }: {
  title: string;
  summary: ReactNode;
  action?: ReactNode;
  onOpen?: () => void;
  children: ReactNode;
}) {
  return (
    <Collapsible className="@container border-t" onOpenChange={(open) => open && onOpen?.()}>
      <div className="flex items-center gap-3 px-4.5 py-3">
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-start gap-2 rounded-sm text-left">
          <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
          <span className="min-w-0 flex-1">
            <span className="block font-medium">{title}</span>
            <span className="block text-xs text-muted-foreground wrap-anywhere">{summary}</span>
          </span>
        </CollapsibleTrigger>
        {action}
      </div>
      <CollapsibleContent className="flex flex-col gap-3 px-4.5 pb-4">{children}</CollapsibleContent>
    </Collapsible>
  );
}
