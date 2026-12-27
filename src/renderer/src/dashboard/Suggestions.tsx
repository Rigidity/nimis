import { Lightbulb } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { showError } from "../errors";
import type { Thread } from "@shared/types";
import { timeAgoPhrase } from "../time";
import type { NameOf } from "./model";
import type { Suggestion } from "./notes";
import { Card, Row, Section } from "./parts";
import { putAway } from "./ReadyNote";
import { Reply } from "./Reply";

// Creating a thread can wait for the repository. It has no thread to open yet.
const starting = new Set<string>();
const listeners = new Set<() => void>();
function subscribe(change: () => void) {
  listeners.add(change);
  return () => { listeners.delete(change); };
}
const version = () => [...starting].join();
export function useStarting(items: readonly Suggestion[]) {
  useSyncExternalStore(subscribe, version, version);
  return items.filter(item => starting.has(item.id));
}

/** Suggested next: work agents came across and think is worth doing. None of it starts until the user says so. */
export function Suggestions({ items, threads, nameOf, onOpen }: { items: readonly Suggestion[]; threads: readonly Thread[]; nameOf: NameOf; onOpen: (threadId: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!items.length) return null;
  return (
    <Section title="Suggested next" count={items.length}>
      <Card>
        {items.map((item) => (
          <SuggestionRow key={item.id} item={item} thread={threads.find((t) => t.id === item.threadId)} project={item.projectId ? nameOf(item.projectId) : item.projectName} open={open === item.id} onToggle={() => setOpen(open === item.id ? null : item.id)} onOpen={onOpen} />
        ))}
      </Card>
    </Section>
  );
}

/** `thread` suggested it, which is where a reply goes and what `onOpen` opens. */
export function SuggestionRow({ item, thread, project, open, onToggle, onOpen }: { item: Suggestion; thread: Thread | undefined; project: string; open: boolean; onToggle: () => void; onOpen: (threadId: string) => void }) {
  const { title, why, prompt } = item.body;
  const start = async () => {
    if (starting.has(item.id)) return;
    starting.add(item.id);
    listeners.forEach(change => change());
    try {
      const thread = await window.nimis.startDashboardItem(item.id);
      toast.success(`Started ${thread.title}`, { action: { label: "Open", onClick: () => onOpen(thread.id) } });
    } catch (err) {
      showError(err);
    }
    starting.delete(item.id);
    listeners.forEach(change => change());
  };
  return (
    <Row
      icon={<Lightbulb className="text-muted-foreground" />}
      title={title}
      detail={`${project} · from ${item.threadTitle} ${timeAgoPhrase(item.updatedAt)}`}
      note={why}
      open={open}
      onToggle={onToggle}
      onOpen={thread && (() => onOpen(thread.id))}
    >
      <div className="flex flex-col gap-3 px-3.5 py-3">
        {/* The message the new thread gets. */}
        <p className="rounded-md bg-muted px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere select-text">{prompt}</p>
        <div className="flex flex-wrap items-start justify-end gap-x-1 gap-y-2">
          {thread && <Reply key={thread.id} thread={thread} target={{ suggestion: item.id, revision: item.revision }} placeholder="Ask, or say what to change…" />}
          <Button variant="ghost" aria-label={`Put away ${title}`} className="text-muted-foreground" onClick={() => void putAway(item.id, "Suggestion put away.")}>Put away</Button>
          <Button variant="outline" aria-label={`Start thread: ${title}`} onClick={() => void start()}>
            Start thread
          </Button>
        </div>
      </div>
    </Row>
  );
}
