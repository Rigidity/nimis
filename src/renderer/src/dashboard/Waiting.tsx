import { ChevronRight, CircleAlert, CircleHelp, ShieldAlert } from "lucide-react";
import { providerLabel } from "@shared/providers";
import { toolSummary } from "@shared/tools";
import { Button } from "@/components/ui/button";
import { askedBy } from "../askedBy";
import { QuestionForm } from "../Question";
import { timeAgoPhrase } from "../time";
import { useKept } from "./keep";
import { arrange, GROUP_ABOVE, type NameOf, permissionText, type WaitingItem } from "./model";
import { Card, Groups, Row, Section } from "./parts";

/**
 * Waiting for you: threads stopped until the user acts, the longest wait first. A question opens as a
 * card, one at a time, and is answered as it would be in its thread. Permissions and safety checks
 * can't be answered here, so a stray tap never allows anything: they open their thread.
 */
export function Waiting({ items, nameOf, onOpen }: {
  items: readonly WaitingItem[];
  nameOf: NameOf;
  onOpen: (threadId: string) => void;
}) {
  const [picked, setPicked] = useKept<string | null>("waiting:open", null);
  if (!items.length) return null;
  const questions = items.filter((i) => i.kind === "question");
  // The user's pick while it's still there ("" is none), else the question that has waited longest: answering one opens the next.
  const open = picked === "" || questions.some((q) => q.id === picked) ? picked : questions[0]?.id;
  const { listed, groups } = arrange(items, nameOf, GROUP_ABOVE);
  const show = (item: WaitingItem) =>
    item.kind === "question"
      ? <QuestionRow key={item.id} item={item} project={nameOf(item.thread.projectId)} open={item.id === open} onToggle={() => setPicked(item.id === open ? "" : item.id)} onOpen={onOpen} />
      : <StoppedRow key={item.id} item={item} project={nameOf(item.thread.projectId)} onOpen={onOpen} />;
  return (
    <Section title="Waiting for you" count={items.length}>
      <Card>{listed.map(show)}</Card>
      <Groups id="waiting" groups={groups} open={open} more>{show}</Groups>
    </Section>
  );
}

function StoppedRow({ item, project, onOpen }: { item: Exclude<WaitingItem, { kind: "question" }>; project: string; onOpen: (threadId: string) => void }) {
  const { thread, since } = item;
  const failed = item.kind === "failed";
  const command = failed ? null : toolSummary(item.requests[0].input);
  return (
    <Row
      icon={failed ? <CircleAlert className="text-destructive" /> : <ShieldAlert className="text-warning" />}
      title={failed ? `${thread.title} failed` : `${thread.title} ${permissionText(item.requests)}`}
      detail={`${project} · ${failed ? "failed" : "stopped"} ${timeAgoPhrase(since)}`}
      note={failed ? thread.error : command && <span className="font-mono">{command}</span>}
      actions={<Button size="sm" variant="outline" aria-label={`Open ${thread.title}`} onClick={() => onOpen(thread.id)}>Open</Button>}
    />
  );
}

function QuestionRow({ item, project, open, onToggle, onOpen }: {
  item: Extract<WaitingItem, { kind: "question" }>;
  project: string;
  open: boolean;
  onToggle: () => void;
  onOpen: (threadId: string) => void;
}) {
  const { thread, questions, request, since } = item;
  const more = questions.length > 1 ? ` and ${questions.length - 1} more` : "";
  return (
    <Row
      icon={<CircleHelp className="text-warning" />}
      title={open ? thread.title : `${questions[0].question}${more}`}
      detail={[project, !open && thread.title, `asked ${timeAgoPhrase(since)}`].filter(Boolean).join(" · ")}
      open={open}
      onToggle={onToggle}
      actions={open
        ? <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => onOpen(thread.id)}>Open thread</Button>
        : <ChevronRight aria-hidden className="size-4 text-muted-foreground" />}
    >
      {/* Answering one opens the next in its place, where the second click of a double click would answer it unread. */}
      <div onClickCapture={(e) => {
        if (e.detail > 1) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}>
        <QuestionForm request={request} questions={questions} who={askedBy(request, providerLabel(thread.provider))} />
      </div>
    </Row>
  );
}
