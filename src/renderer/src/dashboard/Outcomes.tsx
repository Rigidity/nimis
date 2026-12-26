import { Reply } from "./Reply";
import { FileText } from "lucide-react";
import type { Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { timeAgoPhrase } from "../time";
import type { Outcome } from "./notes";
import { Row } from "./parts";
import { putAway } from "./ReadyNote";
import { ReportText, type ReportContext } from "./Report";

/** A result an agent put here to be read, listed after the finished threads. It stays until it's put away. */
export function OutcomeRow({ item, project, thread, open, onToggle, context }: { item: Outcome; project: string; thread: Thread | undefined; open: boolean; onToggle: () => void; context: ReportContext }) {
  const { title, text } = item.body;
  return (
    <Row
      icon={<FileText className="text-muted-foreground" />}
      title={title}
      // An assistant's own project is its home, which means nothing to the user.
      detail={`${thread?.assistant ? "" : `${project} · `}from ${item.threadTitle} ${timeAgoPhrase(item.updatedAt)}`}
      open={open}
      onToggle={onToggle}
      onOpen={thread && (() => context.onOpen(thread.id))}
    >
      <div className="flex flex-col gap-3 px-3.5 py-3">
        <ReportText text={text} at={item.updatedAt} projectId={item.projectId} threadId={thread?.id ?? null} links={thread?.links} context={context} />
        {!thread && <p className="text-sm text-muted-foreground">The original thread is gone.</p>}
        <div className="flex flex-wrap items-center gap-2">
          {thread && <Reply key={thread.id} thread={thread} target={{ outcome: item.id, revision: item.revision }} choices={item.body.choices} placeholder="Ask, or say what’s next…" />}
          <div className="ml-auto flex flex-wrap items-center gap-1 self-end">
            <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => void putAway(item.id, "Result put away.")}>Put away</Button>
          </div>
        </div>
      </div>
    </Row>
  );
}
