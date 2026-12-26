// What a question card has to work out from its item and what's typed in it. Free of React, so it can be tested alone.
import type { DashboardAnswer, DecidedForNow, QuestionBody, QuestionItem } from "@shared/dashboard";
import { DraftStore, drafts, itemDraftKey } from "./drafts";

/** `elsewhere`: where it was given, when that wasn't here: a paired device's name, or "your computer". */
export type CardAnswer = DashboardAnswer & { elsewhere?: string };

/** A saved question as its card shows it (see toCard). */
export type CardItem = Omit<QuestionItem, "state"> & {
  state: CardState;
  /** What the user asked back, now that the question is on them again. `answer` is null if the thread stopped without answering that. */
  reply: { asked: string; answer: string | null } | null;
};

export type CardState =
  | { is: "open" }
  /** `asked-back`: the user asked something back, and the agent hasn't answered yet. `put-away`: the user gave up on an answer that wasn't sent, or a change nobody confirmed. */
  | { is: "asked-back" | "answered" | "kept" | "changed" | "put-away"; answer: CardAnswer }
  /** `unconfirmed`: the thread finished without saying that it made the change. */
  | { is: "changing"; answer: CardAnswer; unconfirmed: boolean }
  /** The agent closed it, quoting what the user said in the chat. */
  | { is: "in-chat"; quote: string | null }
  | { is: "held"; note: string | null }
  | { is: "withdrawn"; reason: string | null }
  /** It left the list unanswered: its thread was settled, or the choice stood for long after its PR merged. */
  | { is: "unanswered"; reason: "settled" | "unreviewed" };

/** Who's looking: this page's own id, and whether it's a paired device rather than the computer itself. */
export interface Viewer {
  client: string;
  paired: boolean;
}

function cardAnswer(answer: DashboardAnswer, me: Viewer): CardAnswer {
  const elsewhere = answer.client === me.client ? undefined : answer.device ?? (me.paired ? "your computer" : undefined);
  return { ...answer, ...(elsewhere && { elsewhere }) };
}

/** Whether the thread hasn't got it. */
const undelivered = ({ delivery }: DashboardAnswer) => delivery === "unsent" || delivery === "saved" || delivery === "queued";

function cardState({ state, answer, closed, held, unconfirmed }: QuestionItem, me: Viewer): CardState {
  const given = answer && cardAnswer(answer, me);
  // Another thread can have recorded it, and this one not have it yet.
  if (closed?.reason === "chat") return given && undelivered(given) ? { is: "answered", answer: given } : { is: "in-chat", quote: closed.note };
  if (closed?.reason === "settled" || closed?.reason === "unreviewed") return { is: "unanswered", reason: closed.reason };
  if (closed?.reason === "withdrawn" || (closed && !given)) return { is: "withdrawn", reason: closed.note };
  if (closed?.reason === "dismissed" && given) return { is: "put-away", answer: given };
  if (held) return { is: "held", note: held.note };
  if (state === "open" || !given) return { is: "open" };
  if (state === "changing") return { is: "changing", unconfirmed, answer: given };
  if (state === "asked-back") return { is: "asked-back", answer: given };
  return { is: closed?.reason === "kept" || closed?.reason === "changed" ? closed.reason : "answered", answer: given };
}

/** The answer that's being changed in an item's card, by the item. Kept apart from the card, which moves when others arrive or its item changes. */
export const beingChanged = new DraftStore(() => undefined);

/** What a card that isn't open shows, which is what Change starts from. */
export const shownAnswer = (state: CardState): string => ("answer" in state ? state.answer.id : state.is);

export const isBeingChanged = ({ id, state }: Pick<CardItem, "id" | "state">): boolean => beingChanged.get(id) === shownAnswer(state);

/** What the agent said to the question the user asked back. It answers with a new version of its own, which it can reword again later without the reply. */
function replyTo({ state, answer, revision, body }: QuestionItem): CardItem["reply"] {
  if (state !== "open" || answer?.kind !== "ask-back") return null;
  if (revision === answer.revision) return { asked: answer.note, answer: null };
  return body.reply ? { asked: answer.note, answer: body.reply } : null;
}

export const toCard = (item: QuestionItem, me: Viewer): CardItem => ({
  ...item, state: cardState(item, me), reply: replyTo(item),
  ...(item.linkedOrigin && { projectName: (me.paired ? "Paired computer" : "This computer") + " · " + item.projectName }),
});

/** Agents often leave the full stop off. */
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** What changing a choice made for now costs, as it reads on its card. */
export function costText({ decided, stage, pr }: Pick<CardItem, "stage" | "pr"> & { decided: DecidedForNow }): string {
  const { costNow, costLater, until, step } = decided;
  const ref = pr?.slice(pr.lastIndexOf("#")) ?? "its PR";
  if (!costLater) return sentence(costNow);
  if (stage === "hard") return sentence(costLater);
  const then = until === "merge" ? `After ${ref} merges` : until === "release" ? "After it's released" : `After this step: ${step}`;
  const waits = stage === "soon" && until === "merge" ? ` GitHub shows ${ref} can merge.` : "";
  return `Now: ${sentence(costNow)} ${then}: ${sentence(costLater)}${waits}`;
}

/** What's picked and typed in a card and not sent, and the version of the question it was for. */
export interface CardDraft {
  revision: number;
  /** Labels. More than one only where the question takes several. */
  picked: string[];
  note: string;
  /** Writing a question back to the agent rather than an answer. */
  asking: boolean;
  /** The answer the item had when it was started. */
  changes?: string;
}

type Drafted = Pick<CardItem, "body" | "revision" | "answer">;

/** What it takes to tell whether the user had started something in an item (see startedBefore). */
export type Started = Drafted & Pick<QuestionItem, "id" | "closed">;

/** How several picks are sent: in the order they're listed, whatever order they were picked in. */
const joinPicks = ({ options }: QuestionBody, picked: readonly string[]) => options.map((o) => o.label).filter((label) => picked.includes(label)).join(", ") || null;

/** The picks in an answer's `choice`. Labels can have commas of their own, so it's read against the options. */
export function picksIn({ options, multiSelect }: QuestionBody, choice: string | null): string[] {
  if (choice === null || !multiSelect) return choice === null ? [] : [choice];
  const labels = options.map((o) => o.label);
  // One label can start another, so only a reading that uses the whole answer counts.
  const read = (rest: string, from: number): string[] | null => {
    for (let i = from; i < labels.length; i++) {
      const label = labels[i]!;
      if (rest === label) return [label];
      const more = rest.startsWith(`${label}, `) ? read(rest.slice(label.length + 2), i + 1) : null;
      if (more) return [label, ...more];
    }
    return null;
  };
  return read(choice, 0) ?? [];
}

/** A card before the user touches it: nothing picked while it waits, the agent's choice once made, or the answer being changed. */
export function freshDraft({ body, revision, answer }: Drafted, earlier?: CardAnswer): CardDraft {
  const choice = earlier ? earlier.choice : body.decided ? body.recommended : null;
  return { revision, picked: picksIn(body, choice), note: earlier?.note ?? "", asking: false, changes: answer?.id };
}

export function readCardDraft(raw: string, item: Drafted, earlier?: CardAnswer): CardDraft {
  const fresh = freshDraft(item, earlier);
  if (!raw) return fresh;
  try {
    const { revision, picked, note, asking, changes } = JSON.parse(raw) as Partial<CardDraft>;
    if (typeof revision !== "number" || typeof note !== "string" || !Array.isArray(picked)) return fresh;
    // A pick was for the question as it read then. What the user wrote is theirs, so it stays.
    return { revision, picked: revision === item.revision ? picked : fresh.picked, note, asking: asking === true, changes };
  } catch {
    return fresh;
  }
}

/** Saves the draft, or removes it when the card is as it was before the user touched it. */
export function saveCardDraft(item: Drafted & { id: string }, draft: CardDraft, earlier?: CardAnswer, store: DraftStore = drafts): void {
  const fresh = freshDraft(item, earlier);
  const touched = draft.note !== fresh.note || draft.asking || joinPicks(item.body, draft.picked) !== joinPicks(item.body, fresh.picked);
  store.save(itemDraftKey(item.id), { text: touched ? JSON.stringify(draft) : "" });
}

/** Whether an item left the list with nobody answering it: the agent withdrew it, its thread was settled, or it stood too long. */
export const closedUnanswered = ({ closed }: Pick<QuestionItem, "closed">): boolean => !!closed && ["withdrawn", "settled", "unreviewed"].includes(closed.reason);

/** Whether something was started in an item's card before its answer was given, or it closed without one. */
export function startedBefore(item: Started, store: DraftStore = drafts): boolean {
  const raw = store.get(itemDraftKey(item.id));
  if (!raw || closedUnanswered(item)) return !!raw;
  return !!item.answer && readCardDraft(raw, item).changes !== item.answer.id;
}

/**
 * What the card's main button sends, given what's picked and typed, named so the user can tell before
 * pressing it. It isn't `ready` while there's nothing to send, or the user hasn't read the question as it is now.
 */
export function cardAction({ body, revision }: CardItem, draft: CardDraft, earlier?: CardAnswer): { label: string; ready: boolean; answer: { choice: string | null; note: string } } {
  const answer = { choice: draft.asking ? null : joinPicks(body, draft.picked), note: draft.note.trim() };
  const ready = draft.revision === revision && (answer.choice !== null || !!answer.note);
  if (draft.asking) return { label: "Send question", answer, ready };
  if (earlier) return { label: "Change answer", answer, ready: ready && (answer.choice !== earlier.choice || answer.note !== earlier.note.trim()) };
  if (!body.decided) return { label: "Send answer", answer, ready };
  if (answer.choice === body.recommended) return { label: answer.note ? "Keep it, with this note" : "Keep it", answer, ready };
  return { label: "Change to this", answer, ready };
}

/** What was answered, in a few words: the choice, or the user's own. */
export const answerTitle = ({ choice, note }: Pick<CardAnswer, "choice" | "note">) => choice ?? note;

/** The version of each open question that the user has had in front of them. Kept apart from its card, which can move in the chat or close. */
export const versionsRead = new Map<string, number>();

/** Drops the drafts of what items were then answered with: when an answer goes through but this page never hears so, its card keeps the draft. */
export function dropSent(items: readonly (Drafted & { id: string })[], store: DraftStore = drafts): void {
  for (const item of items) {
    const raw = store.get(itemDraftKey(item.id));
    if (!raw || !item.answer) continue;
    const { picked, note, asking, changes } = readCardDraft(raw, item);
    const { id, kind, choice, note: said } = item.answer;
    if (changes === id || asking !== (kind === "ask-back") || note.trim() !== said || (!asking && joinPicks(item.body, picked) !== choice)) continue;
    store.set(itemDraftKey(item.id), "");
    versionsRead.delete(item.id);
  }
}

/** Whether the agent reworded it since the user opened it. */
export const changedSinceRead = ({ id, revision }: Pick<CardItem, "id" | "revision">) => (versionsRead.get(id) ?? revision) !== revision;

/** Items one press can keep: choices that stay cheap, that haven't changed under the user, and with nothing typed or picked in them that it would ignore. */
export function cheapToKeep(items: readonly CardItem[], store: DraftStore = drafts): CardItem[] {
  return items.filter((i) => i.body.decided && i.state.is === "open" && i.stage === "cheap" && !i.outdated && !changedSinceRead(i) && !store.get(itemDraftKey(i.id)));
}

/**
 * The card to have open in a section: the one the user opened while it's still listed, else the one
 * now in its place, so answering one opens the next.
 */
export function openCard(ids: readonly string[], before: readonly string[], open: string | null): string | null {
  if (open !== null && ids.includes(open)) return open;
  const at = open === null ? -1 : before.indexOf(open);
  if (at < 0) return ids[0] ?? null;
  return before.slice(at + 1).find((id) => ids.includes(id)) ?? before.slice(0, at).findLast((id) => ids.includes(id)) ?? ids[0] ?? null;
}

/** Whether the user, the thread or its queue still has something to do about it. */
export function unfinished({ state }: Pick<CardItem, "state">): boolean {
  if (state.is === "open" || state.is === "held" || state.is === "asked-back" || state.is === "changing") return true;
  return state.is !== "put-away" && "answer" in state && undelivered(state.answer);
}
