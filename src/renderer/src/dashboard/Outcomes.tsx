import { toast } from "sonner";
import { copyText } from "../copyText";
import { showError } from "../errors";
import { FileText } from "lucide-react";
import type { Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { timeAgoPhrase } from "../time";
import { FollowUp } from "./FollowUp";
import { cannotReply, type NameOf } from "./model";
import type { Outcome } from "./notes";
import { Card, Row } from "./parts";
import { putAway } from "./ReadyNote";
import { ReportText, type ReportContext } from "./Report";

/** Results agents put here to be read, under the finished threads. Each stays until it's put away. */
export function Outcomes({ items, threads, nameOf, reading, setReading, context }: {
  items: readonly Outcome[];
  threads: readonly Thread[];
  nameOf: NameOf;
  reading: string | null;
  setReading: (id: string | null) => void;
  context: ReportContext;
}) {
  if (!items.length) return null;
  return (
    <Card>
      {items.map((item) => {
        const id = `outcome:${item.id}`;
        return (
          <OutcomeRow key={id} item={item} project={item.projectId ? nameOf(item.projectId) : item.projectName} thread={threads.find((t) => t.id === item.threadId)} open={reading === id} onToggle={() => setReading(reading === id ? null : id)} context={context} />
        );
      })}
    </Card>
  );
}

function OutcomeRow({ item, project, thread, open, onToggle, context }: { item: Outcome; project: string; thread: Thread | undefined; open: boolean; onToggle: () => void; context: ReportContext }) {
  const { title, text } = item.body;
  const copy = !thread || cannotReply(thread);
  return (
    <Row
      icon={<FileText className="text-muted-foreground" />}
      title={title}
      // An assistant's own project is its home, which means nothing to the user.
      detail={`${thread?.assistant ? "" : `${project} · `}from ${item.threadTitle} ${timeAgoPhrase(item.updatedAt)}`}
      open={open}
      onToggle={onToggle}
      toggleLabel={open ? "Close" : copy ? "Copy…" : item.body.choices ? "Next steps" : "Reply"}
    >
      <div className="flex flex-col gap-3 border-t px-3.5 py-3">
        <ReportText text={text} at={item.updatedAt} projectId={item.projectId} threadId={thread?.id ?? null} links={thread?.links} context={context} />
        {thread ? <FollowUp thread={thread} outcome={item} /> :
          <p className="text-sm text-muted-foreground">The original thread is gone. You can still copy this result.</p>}
        <div className="flex flex-wrap items-center gap-2">
          {copy && <Button size="sm" onClick={() => void copyText(text).then(() => toast.success("Result copied."), showError)}>Copy result</Button>}
          <Button size="sm" variant="outline" onClick={() => void putAway(item.id, "Result put away.")}>Put away</Button>
          {thread && <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => context.onOpen(thread.id)}>Open thread</Button>}
        </div>
      </div>
    </Row>
  );
}
