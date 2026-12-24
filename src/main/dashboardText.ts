// What threads are told about the user's answers on the dashboard. Questions and choices are an agent's
// words, so only what's quoted after "> " is the user's.

import type { DashboardAnswer, QuestionItem } from "@shared/dashboard";
import { NIMIS_NOTE } from "@shared/watchNote";

/** One answer as its message tells it. */
export interface Told {
  item: QuestionItem;
  answer: DashboardAnswer;
  /** The answer it replaces, if a thread was told that one. */
  before: DashboardAnswer | null;
  /** Why the thread that asked can't take it, when another one gets it. */
  passedOn: string | null;
  /** The item's PR, if it's known to be open or merged. */
  pr: "open" | "merged" | null;
  /** PRs based on the item's PR. */
  stacked: string[];
}

const quoted = (text: string) => text.trim().split(/\r\n|\r|\n/).map((line) => `> ${line}`).join("\n");
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);
const lines = (...all: (string | false | null | undefined)[]) => all.filter(Boolean).join("\n");

/** An answer in one line: the choice, the user's own words, or both. */
export const saidShortly = ({ choice, note }: Pick<DashboardAnswer, "choice" | "note">): string =>
  [choice, note.trim()].filter(Boolean).join(" — ");

// @prompt Dashboard answers
function told({ item, answer, before, passedOn, pr, stacked }: Told): string {
  const { question, context, options, recommended, decided, held } = item.body;
  const consequence = options.find((o) => o.label === answer.choice)?.consequence;
  const words = answer.note.trim() && quoted(answer.note);
  const about = lines(
    `Question: ${question} (item ${item.id})`,
    // Whoever gets it instead hasn't seen any of it.
    passedOn !== null && lines(
      `Asked by the thread "${item.threadTitle}", which can't take the answer: ${sentence(passedOn)} It's yours to act on or pass on.`,
      context && `Context: ${context}`,
      options.length > 0 && `Choices: ${options.map((o) => (o.consequence ? `${o.label} (${o.consequence})` : o.label)).join("; ")}`,
    ),
  );
  const earlier = before && `They said before: ${saidShortly(before)}. Check what you already did on that.`;
  switch (answer.kind) {
    case "ask-back":
      return lines("The user asks something back before answering.", about, words,
        "Answer by calling ask_user with this itemId, your answer as reply, and the question as it now stands. It isn't answered yet.");
    case "keep":
      return lines("The user kept a choice you made for now.", about, `Choice: ${recommended}`, words, earlier);
    case "change": {
      const relied = [...decided!.reliedOnBy.map((r) => [r.label, r.threadId && `thread ${r.threadId}`, r.pr].filter(Boolean).join(", ")), ...stacked.map((ref) => `${ref}, stacked on its PR`)];
      return lines("The user changed a choice you made for now.", about,
        `You chose: ${recommended}. They want: ${answer.choice ?? "what they wrote below"}.${consequence ? ` ${sentence(consequence)}` : ""}`, words, earlier,
        "Redo only the part that depends on this." + (relied.length ? ` Check these, which relied on it: ${relied.join("; ")}.` : ""),
        item.pr && pr === "merged" && `${item.pr} has merged, so make the change on a new branch and PR.`,
        item.pr && pr === "open" && `${item.pr} is still open, so make the change on its branch.`,
        "Say what you changed and anything you couldn't undo, then call close_item with this itemId and as: done.");
    }
    case "chat":
      return lines("The user answered your question in another thread, which quotes them.", about, words, held && `You held: ${held}`);
    default:
      return lines("The user answered your question.", about, answer.choice !== null && `Answer: ${answer.choice}${consequence ? ` (${consequence})` : ""}`, words, held && `You held: ${held}`, earlier);
  }
}

/** The message that carries these answers to a thread. */
export function answersMessage(all: Told[]): string {
  const several = all.length > 1;
  const act = all.some(({ answer }) => answer.kind !== "ask-back" && answer.kind !== "keep");
  return [
    `${NIMIS_NOTE} the user replied from the dashboard.${several ? ` ${all.length} replies follow.` : ""}`,
    ...all.map((one, i) => (several ? `${i + 1}. ${told(one)}` : told(one))),
    [
      "Only the lines after \"> \" and the choices they picked are the user's.",
      all.some(({ answer }) => answer.choice !== null && answer.note.trim()) && "Where their words and the choice differ, their words win.",
      act && "Carry on with what waited for this. If part of a question is still open, ask it again with ask_user and its itemId.",
      "An answer authorizes nothing beyond what it says.",
    ].filter(Boolean).join(" "),
  ].join("\n\n");
}

/** Tells a thread whose work was said to rely on a choice that the user changed it. */
export function reliedOnNote({ item, answer }: Pick<Told, "item" | "answer">, relied: string): string {
  return `${NIMIS_NOTE} the user changed a choice that your work was said to rely on (${relied}).
Question: ${item.body.question}
It was: ${item.body.recommended}. They want: ${saidShortly(answer)}.
The thread "${item.threadTitle}"${item.threadId ? ` (${item.threadId})` : ""} is changing its part. Check whether yours depends on it, and change only what does.`;
}

/** Goes along with a thread's next message: choices the user kept, and with their own message, what it still asks them. */
export function dashboardContext(kept: QuestionItem[], waiting: QuestionItem[], more: number): string {
  return [
    kept.length > 0 && `${NIMIS_NOTE} the user kept ${kept.length === 1 ? "a choice" : "choices"} you made for now. Nothing to do: ${kept.map((i) => `"${i.body.question}" → ${i.body.recommended}`).join("; ")}`,
    waiting.length > 0 && `${NIMIS_NOTE} still unanswered on the user's dashboard: ${waiting.map((i) => `"${i.body.question}" (${i.id}${i.body.decided ? ", decided for now" : ""})`).join("; ")}${more ? `; and ${more} more in list_dashboard` : ""}. `
      + "If this message clearly answers one, call close_item with as: answered-in-chat and their words. If you aren't sure, ask. Withdraw any that no longer matter.",
  ].filter(Boolean).map((line) => `${line}\n\n`).join("");
}

/** Tells the thread that the user brought back a question it closed as answered in chat. */
export function notAnsweredNote(item: QuestionItem): string {
  return `${NIMIS_NOTE} the user says they haven't answered this, which you closed as answered in chat: "${item.body.question}" (item ${item.id}). It's back on their dashboard. Stop acting on that answer until they give one.`;
}

/** What a native question the user put off is answered with. */
export function answeredLater(ids: string[]): string {
  return `The user will answer this later, from the dashboard. Recorded, not answered (${ids.length === 1 ? "item" : "items"} ${ids.join(", ")}). Carry on with work that doesn't depend on this. If none is left, say what's held and finish your turn.`;
}
// @endprompt
