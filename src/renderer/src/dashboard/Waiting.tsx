import { useState } from "react";
import { ChevronRight, CircleAlert, CircleHelp, ShieldAlert } from "lucide-react";
import { taskCount } from "../activity";
import { agentName } from "@shared/providers";
import { toolSummary } from "@shared/tools";
import { Button } from "@/components/ui/button";
import { askedBy } from "../askedBy";
import { type CardItem, isBeingChanged } from "../cardAnswer";
import type { CardActions } from "../QuestionCard";
import { QuestionForm } from "../Question";
import { PendingApproval } from "../Timeline";
import { settleThread } from "../threadActions";
import { FollowUp } from "./FollowUp";
import { timeAgoPhrase } from "../time";
import { cannotReply, fixConflict, type DashboardInput, type NameOf, permissionText, retry, type WaitingItem } from "./model";
import { Card, Groups, JustOpened, Row, Section } from "./parts";
import { isOpen, SavedQuestion, useOpenItem } from "./Questions";

/**
 * Waiting for you: threads stopped until the user acts, the longest wait first, then questions whose
 * threads carry on with other work. A question opens as a card, one at a time, and is answered as it
 * would be in its thread. Permissions only open by request, never automatically.
 */
export function Waiting({ items, tasks, asked, actions, nameOf, onOpen }: {
  items: readonly WaitingItem[];
  tasks: DashboardInput["tasks"];
  /** From dashboardCards, in the order to list them. */
  asked: readonly CardItem[];
  actions: CardActions;
  nameOf: NameOf;
  onOpen: (threadId: string) => void;
}) {
  const { listed, groups, open, setOpen } = useOpenItem<WaitingItem | CardItem>("waiting", [...items, ...asked], nameOf,
    (i) => ("kind" in i ? i.kind === "question" : isOpen(i)), (i) => !("kind" in i) && isBeingChanged(i));
  const [reviewing, review] = useState<string>();
  const count = items.length + asked.length;
  if (!count) return null;
  const show = (item: WaitingItem | CardItem) =>
    !("kind" in item) ? <SavedQuestion key={item.id} item={item} actions={actions} open={item.id === open} onOpen={setOpen} />
      : item.kind === "question"
      ? <QuestionRow key={item.id} item={item} project={nameOf(item.thread.projectId)} open={item.id === open} onToggle={() => setOpen(item.id === open ? "" : item.id)} onOpen={onOpen} />
      : <StoppedRow key={item.id} working={taskCount(tasks[item.thread.id]) > 0} reviewing={reviewing} review={review} item={item} project={nameOf(item.thread.projectId)} onOpen={onOpen} />;
  return (
    <Section title="Waiting for you" count={count}>
      <Card>{listed.map(show)}</Card>
      <Groups id="waiting" groups={groups} open={open} more>{show}</Groups>
    </Section>
  );
}

export function StoppedRow({ item, project, onOpen, reviewing, review, working }: { working?: boolean; reviewing?: string; review: (id?: string) => void; item: Exclude<WaitingItem, { kind: "question" }>; project: string; onOpen: (threadId: string) => void }) {
  const { thread, since } = item;
  // Only expose the first decision. A replacement must be deliberately opened, even on a double tap.
  const key = item.kind === "permission" ? item.requests[0].id : item.kind === "conflict" ? item.link.id : item.id;
  const open = reviewing === key;
  const step = item.kind === "failed" ? retry : item.kind === "conflict" ? fixConflict(item.link.ref) : null;
  const command = item.kind === "permission" && toolSummary(item.requests[0].input);
  const [what, note] = item.kind === "failed" ? ["failed", thread.error]
    : item.kind === "conflict" ? ["couldn't resolve a conflict", `${item.link.ref} still conflicts after three attempts.`]
    : [permissionText(item.requests), command && <span className="font-mono">{command}</span>];
  return (
    <Row
      icon={item.kind === "permission" ? <ShieldAlert className="text-warning" /> : <CircleAlert className="text-destructive" />}
      title={`${thread.title} ${what}`}
      detail={`${project} · ${item.kind === "failed" ? "failed" : "stopped"} ${timeAgoPhrase(since)}`}
      note={!open && note}
      open={open}
      onToggle={() => review(open ? undefined : key)}
      toggleLabel={open ? "Close" : step && (working || cannotReply(thread)) ? "Details" : step?.label ?? "Review"}
    >
      <JustOpened key={key}>
        {item.kind === "permission"
          ? <PendingApproval request={item.requests[0]} who={agentName(thread.provider)} />
          : <div className="flex flex-col gap-3 border-t px-3.5 pt-3">
            <p className="text-sm whitespace-pre-wrap wrap-anywhere">{note}</p>
            {working ? <p className="text-sm">Background work is still running. You can retry when it finishes.</p> : <FollowUp thread={thread} step={step!} />}
          </div>}
        <div className="flex flex-wrap gap-2 px-3.5 py-2">
          <Button size="sm" variant="ghost" onClick={() => onOpen(thread.id)}>Open thread</Button>
          {step && !working && !thread.assistant && <Button size="sm" variant="ghost" onClick={() => void settleThread(thread.id)}>Settle thread</Button>}
        </div>
      </JustOpened>
    </Row>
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
      <JustOpened>
        <QuestionForm request={request} questions={questions} who={askedBy(request, agentName(thread.provider))} />
      </JustOpened>
    </Row>
  );
}
