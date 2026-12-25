import { Lightbulb, LoaderCircle, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { showError } from "../errors";
import type { NameOf } from "./model";
import type { Suggestion } from "./notes";
import { Card, Row, Section } from "./parts";
import { putAway } from "./ReadyNote";

/** Suggested next: work agents came across and think is worth doing. None of it starts until the user says so. */
export function Suggestions({ items, nameOf, onOpen }: { items: readonly Suggestion[]; nameOf: NameOf; onOpen: (threadId: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!items.length) return null;
  return (
    <Section title="Suggested next" count={items.length}>
      <Card>
        {items.map((item) => (
          <SuggestionRow key={item.id} item={item} project={item.projectId ? nameOf(item.projectId) : item.projectName} open={open === item.id} onToggle={() => setOpen(open === item.id ? null : item.id)} onOpen={onOpen} />
        ))}
      </Card>
    </Section>
  );
}

function SuggestionRow({ item, project, open, onToggle, onOpen }: { item: Suggestion; project: string; open: boolean; onToggle: () => void; onOpen: (threadId: string) => void }) {
  const [starting, setStarting] = useState(false);
  const { title, why, prompt } = item.body;
  const start = async () => {
    // Not `disabled`, which would drop the focus from the button just pressed.
    if (starting) return;
    setStarting(true);
    try {
      const thread = await window.nimis.startDashboardItem(item.id);
      toast.success(`Started ${thread.title}`, { action: { label: "Open", onClick: () => onOpen(thread.id) } });
    } catch (err) {
      showError(err);
    }
    setStarting(false);
  };
  return (
    <Row
      icon={<Lightbulb className="text-muted-foreground" />}
      title={title}
      detail={`${project} · ${why}`}
      open={open}
      onToggle={onToggle}
      actions={
        <>
          <Button size="sm" variant="outline" aria-label={`Start ${title}`} aria-disabled={starting || undefined} className="aria-disabled:opacity-50" onClick={() => void start()}>
            {starting && <LoaderCircle aria-hidden className="animate-spin motion-reduce:animate-none" />} Start
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label={`Put away ${title}`} title="Put away" aria-disabled={starting || undefined} className="text-muted-foreground aria-disabled:opacity-50 pointer-coarse:size-11"
            onClick={() => { if (!starting) void putAway(item.id, "Suggestion put away."); }}>
            <X />
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 border-t px-3.5 py-3">
        <div className="text-sm">
          <p className="mb-1 text-muted-foreground">Start gives a new thread this message:</p>
          <p className="whitespace-pre-wrap wrap-anywhere select-text">{prompt}</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground wrap-anywhere">Suggested by {item.threadTitle}</p>
          {item.threadId && <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => onOpen(item.threadId!)}>Open thread</Button>}
        </div>
      </div>
    </Row>
  );
}
