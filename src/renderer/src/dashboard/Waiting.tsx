import { Owner } from "../decisionOwner";
import { decisionOwner } from "../pairedApi";
import { CircleAlert, CircleHelp, ShieldAlert } from "lucide-react";
import { taskCount } from "../activity";
import { agentName } from "@shared/providers";
import { questionsTitle } from "@shared/questions";
import { toolSummary } from "@shared/tools";
import type { CardItem } from "../cardAnswer";
import type { CardActions } from "../QuestionCard";
import { PendingApproval } from "../Timeline";
import { visible } from "../ToolDetails";
import { reviewTarget } from "@shared/dashboardReview";
import { followUpVersion } from "@shared/dashboardPage";
import { explained, Failure } from "./Failure";
import { Reply } from "./Reply";
import { timeAgoPhrase } from "../time";
import { type DashboardInput, type NameOf, permissionTitle, type WaitingItem } from "./model";
import { Card, JustOpened, Row, Section } from "./parts";
import { isOpen, SavedQuestion, toggled, useOpenItem } from "./Questions";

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
  const all = [...items, ...asked];
  const { open, setOpen, other, setOther } = useOpenItem<WaitingItem | CardItem>("waiting", all, (i) => ("kind" in i ? i.kind === "question" : isOpen(i)));
  if (!all.length) return null;
  const show = (item: WaitingItem | CardItem) =>
    !("kind" in item) ? <SavedQuestion key={item.id} item={item} actions={actions} {...toggled(item, open, setOpen, other, setOther)} />
      : item.kind === "question"
      ? <QuestionRow key={item.id} item={item} project={nameOf(item.thread.projectId)} open={item.id === open} onToggle={() => setOpen(item.id === open ? "" : item.id)} onOpen={onOpen} />
      : <StoppedRow key={item.id} working={taskCount(tasks[item.thread.id]) > 0} reviewing={other} review={setOther} item={item} project={nameOf(item.thread.projectId)} onOpen={onOpen} />;
  return (
    <Section title="Waiting for you" count={all.length}>
      <Card>{all.map(show)}</Card>
    </Section>
  );
}

export function StoppedRow({ item, project, onOpen, reviewing, review, working }: { working?: boolean; reviewing?: string; review: (id?: string) => void; item: Exclude<WaitingItem, { kind: "question" }>; project: string; onOpen: (threadId: string) => void }) {
  const { thread, since } = item;
  // Only expose the first decision. A replacement must be deliberately opened, even on a double tap.
  const key = item.kind === "permission" ? item.requests[0].id : item.kind === "conflict" ? item.link.id : item.id;
  const open = reviewing === key;
  const command = item.kind === "permission" && toolSummary(item.requests[0].input);
  const [title, note] = item.kind === "failed" ? [thread.title, thread.error && (explained(thread.error) ?? thread.error)]
    : item.kind === "conflict" ? [item.link.title?.trim() || thread.title, `${item.link.ref} still conflicts after three attempts.`]
    : [visible(permissionTitle(item.requests[0])), command && <span className="font-mono">{visible(command)}</span>];
  return (
    <Row
      icon={item.kind === "permission" ? <ShieldAlert className="text-warning" /> : <CircleAlert className="text-destructive" />}
      title={title}
      detail={[project, (item.kind === "permission" || title !== thread.title) && thread.title, item.kind === "permission" && item.requests.length > 1 && `${item.requests.length} requests`,
        `${item.kind === "permission" ? "asked" : item.kind === "failed" ? "stopped by an error" : "couldn't resolve a conflict"} ${timeAgoPhrase(since)}`].filter(Boolean).join(" · ")}
      note={!open && note}
      open={open}
      onToggle={() => review(open ? undefined : key)}
      onOpen={() => onOpen(thread.id)}
    >
      <JustOpened key={key}>
        {item.kind === "permission"
          ? <Owner.Provider value={decisionOwner(thread.id)}><PendingApproval request={item.requests[0]} who={agentName(thread.provider)} listed /></Owner.Provider>
          : <div className="flex flex-col gap-3 px-3.5 py-3">
            {item.kind === "failed" ? thread.error && <Failure error={thread.error} /> : <p className="text-sm wrap-anywhere">{note}</p>}
            {working ? <p className="text-sm">Background work is still running. You can reply when it finishes.</p>
              : <div className="flex"><Reply thread={thread} target={{ version: followUpVersion(thread), ...(item.kind === "conflict" && { conflict: reviewTarget(thread.id, item.link) }) }} placeholder="Say “retry”, or what to do instead…" /></div>}
          </div>}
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
  return (
    <Row
      icon={<CircleHelp className="text-warning" />}
      title={questionsTitle(questions)}
      detail={[project, thread.title, questions.length > 1 && `${questions.length} questions`, `asked ${timeAgoPhrase(since)}`].filter(Boolean).join(" · ")}
      open={open}
      onToggle={onToggle}
      onOpen={() => onOpen(thread.id)}
    >
      <JustOpened>
        <Owner.Provider value={decisionOwner(thread.id)}><PendingApproval request={request} who={agentName(thread.provider)} listed /></Owner.Provider>
      </JustOpened>
    </Row>
  );
}
