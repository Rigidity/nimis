// What agents asked or decided without stopping (saved questions), as the cards shown in their threads too.

import { CircleHelp, MessageCircleQuestion, PencilLine, Undo2 } from "lucide-react";
import { useState } from "react";
import { beingChanged, type CardItem, changedSinceRead, isBeingChanged, shownAnswer, unfinished } from "../cardAnswer";
import type { DashboardCards } from "../dashboardItems";
import { type DraftStore, itemDraftKey, useDraft } from "../drafts";
import { type CardActions, ItemCard, QuestionCard, outcome, useOpenCard } from "../QuestionCard";
import { timeAgoPhrase } from "../time";
import { useKept } from "./keep";
import { Card, dotted, Fold, JustOpened, Problem, Row, Section } from "./parts";

/** The line under a saved question in a list: where it's from, then what stands or became of it, less what its card says once it's `open`. `pending`: what an answer still waits for. */
function line(item: CardItem, open: boolean) {
  const { state, body, stage, projectName, threadTitle, createdAt } = item;
  const { decided, held, recommended } = body;
  if (state.is !== "open") {
    const { icon: Icon, tone, title, warning, status } = outcome(state);
    return { icon: <Icon className={tone} />, detail: <span className="line-clamp-2">{dotted(projectName, threadTitle, title)}</span>, warning, pending: unfinished(item) && status };
  }
  const cost = stage && { cheap: "cheap to change", soon: <Problem>gets harder to change soon</Problem>, hard: "harder to change now" }[stage];
  const details = decided && !open ? [`for now: ${recommended}`, cost]
    : [!open && held && `waiting on this: ${held.replace(/^(The|An?) /, (article) => article.toLowerCase())}`, `${decided ? "decided" : "asked"} ${timeAgoPhrase(createdAt)}`];
  return {
    icon: decided ? <Undo2 className="text-muted-foreground" /> : <CircleHelp className="text-warning" />,
    detail: dotted(projectName, threadTitle, ...details),
  };
}

/** A saved question in a list where one is open at a time. */
export function SavedQuestion({ item, actions, open, onToggle, store }: {
  item: CardItem; open: boolean; onToggle: () => void;
} & ({ store?: undefined; actions: CardActions } | { store: DraftStore; actions: Pick<CardActions, "answer" | "openThread"> })) {
  const { state, body } = item;
  const threadId = item.answer?.queuedOn ?? item.threadId;
  const { openThread } = actions;
  const [answer, setAnswer] = useDraft(item.id, beingChanged);
  const [raw] = useDraft(itemDraftKey(item.id), store);
  const changing = state.is !== "open" && answer === shownAnswer(state);
  const shown = open || changing;
  const { icon, detail, warning, pending } = line(item, shown);
  const note = [warning && <span key="warning" className="block"><Problem>{warning}</Problem></span>,
    pending && <span key="pending" className="block">{pending}</span>,
    raw && state.is === "open" && <span key="draft" className="flex items-center gap-1 text-info"><PencilLine aria-hidden className="size-3" /> Not sent yet</span>,
    changedSinceRead(item) && state.is === "open" && <span key="changed" className="block text-info">Changed since you read it</span>].filter(Boolean);
  return (
    <Row
      icon={icon}
      title={body.question}
      detail={detail}
      note={!shown && note.length > 0 && note}
      open={shown}
      onToggle={() => {
        if (changing) setAnswer("");
        if (open || !changing) onToggle();
      }}
      onOpen={threadId && openThread ? () => openThread(threadId) : undefined}
    >
      {shown && <JustOpened>{store
        ? <QuestionCard item={item} store={store} actions={actions} />
        : <ItemCard item={item} actions={actions} />}</JustOpened>}
    </Row>
  );
}

/**
 * Which of a part's items is open. `canOpen` leaves out those without a card. `other` is one of those, whose details are open instead.
 */
export function useOpenItem<T extends { id: string }>(part: string, items: readonly T[], canOpen: (item: T) => boolean) {
  const kept = useKept<string | null>(`${part}:open`, null);
  const [other, setOther] = useState<string>();
  const open = useOpenCard(items.filter(canOpen).map((i) => i.id), kept);
  return {
    open, other,
    setOpen: (id: string | null) => { setOther(undefined); kept[1](id); },
    setOther: (id: string | undefined) => { setOther(id); if (id) kept[1](""); },
  };
}

export const isOpen = ({ state }: CardItem) => state.is === "open";

/** Whether an item is open in a list that useOpenItem keeps, and what its line does. */
export const toggled = (item: CardItem, open: string | null, setOpen: (id: string) => void, other: string | undefined, setOther: (id?: string) => void) => isOpen(item)
  ? { open: open === item.id, onToggle: () => setOpen(open === item.id ? "" : item.id) }
  : { open: other === item.id, onToggle: () => setOther(other === item.id ? undefined : item.id) };

/** Choices agents made so that they could carry on. The user keeps or changes them, or leaves them. */
export function DecidedForNow({ items, actions }: { items: readonly CardItem[]; actions: CardActions }) {
  const { open, setOpen, other, setOther } = useOpenItem("decided", items, isOpen);
  if (!items.length) return null;
  return (
    <Section title="Decided for now" count={items.length}>
      <Card>{items.map((item) => <SavedQuestion key={item.id} item={item} actions={actions} {...toggled(item, open, setOpen, other, setOther)} />)}</Card>
    </Section>
  );
}

/**
 * What the user answered since they last looked (`since`, or null while that isn't known), or an agent closed
 * without an answer. First, however old, those an agent still has something to do about.
 */
export const answeredCards = ({ withAgent, closed }: Pick<DashboardCards, "withAgent" | "closed">, since: number | null): CardItem[] =>
  [...withAgent, ...(since === null ? [] : closed.filter((i) => isBeingChanged(i) || (i.closed?.at ?? 0) >= since))];

export function Answered({ items, actions }: { items: readonly CardItem[]; actions: CardActions }) {
  const [open, setOpen] = useState<string>();
  if (!items.length) return null;
  const pending = items.filter(unfinished).length;
  return (
    <Fold id="answered" icon={<MessageCircleQuestion className="text-muted-foreground" />} heading="h2" title="Answered questions" count={items.length} summary={pending > 0 && `${pending} waiting for the agent`}>
      {items.map((item) => <SavedQuestion key={item.id} item={item} actions={actions} open={open === item.id} onToggle={() => setOpen(open === item.id ? undefined : item.id)} />)}
    </Fold>
  );
}
