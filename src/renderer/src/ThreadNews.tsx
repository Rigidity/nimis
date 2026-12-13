import { Bell, ChevronRight } from "lucide-react";
import { useContext } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { TextWithLinks } from "./Links";
import { ThreadNavContext } from "./ThreadRefs";
import type { ThreadUpdate } from "./parseThreadNews";

function UpdateRow({ update }: { update: ThreadUpdate }) {
  const { threads, projects, open } = useContext(ThreadNavContext);
  const thread = threads.find((t) => t.id === update.id);
  const project = projects.find((p) => p.id === thread?.projectId)?.name ?? update.project;
  const name = [project, thread?.title || update.title].filter(Boolean).join(" / ");
  const ref = update.pr;
  const link = thread?.links.find((l) => l.ref === ref);
  const pr = link?.url ?? ref?.replace(/\[[^\]]+\]\((https:\/\/github\.com\/[^)]+)\)/g, "$1");
  const problem = update.status === "Failed" || update.status === "Conflicts";

  return (
    <li className="min-w-0 [overflow-wrap:anywhere]">
      <div className="flex items-baseline gap-2">
        <span className={cn("shrink-0 font-medium", update.request ? "text-amber-800 dark:text-warning" : problem ? "text-red-700 dark:text-destructive" : "text-foreground/75")}>
          {update.status}
        </span>
        {thread ? (
          <button
            type="button"
            className="min-h-7 min-w-0 rounded-sm text-left font-medium underline decoration-border underline-offset-2 hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => open(thread.id)}
            aria-label={`Open thread ${name}`}
          >
            {name}
          </button>
        ) : (
          <span className="py-1">{name} (deleted)</span>
        )}
      </div>
      {update.request && <div className="pb-1 text-sm">{update.request}</div>}
      {pr && (
        <div className="text-foreground/75">
          <TextWithLinks text={`PR · ${link?.title ? link.title + " · " : ""}${pr}`} />
        </div>
      )}
    </li>
  );
}

export function ThreadNews({ seq, updates, text }: { seq: string; updates: ThreadUpdate[]; text: string }) {
  const urgent = updates.filter((u) => u.request);
  const routine = updates.filter((u) => !u.request);
  const visible = [...urgent, ...routine.slice(0, 3)];
  const rest = routine.slice(3);
  return (
    <div data-seq={seq} className="w-full min-w-0">
      <Collapsible className={cn("rounded-lg border border-l-3 bg-muted/30 px-3 pb-2 text-xs", urgent.length ? "border-l-warning" : "border-l-info")}>
        <CollapsibleTrigger className="group flex min-h-9 w-full items-center gap-2 rounded-sm font-medium text-foreground/75 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <Bell className="size-3.5" />
          {updates.length} thread {updates.length === 1 ? "update" : "updates"}
          <span className="ml-auto group-data-[state=open]:hidden">{rest.length ? `+${rest.length} more` : "Details"}</span>
          <span className="ml-auto group-data-[state=closed]:hidden">Hide details</span>
          <ChevronRight className="size-4 group-data-[state=open]:rotate-90" />
        </CollapsibleTrigger>
        <ul>{visible.map((update, i) => <UpdateRow key={i} update={update} />)}</ul>
        <CollapsibleContent>
          {rest.length > 0 && <ul>{rest.map((update, i) => <UpdateRow key={i} update={update} />)}</ul>}
          <div className="mt-2 border-t pt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
