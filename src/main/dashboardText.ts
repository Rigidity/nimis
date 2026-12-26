// What threads are told about the user's answers on the dashboard. Questions and choices are an agent's
// words, so only what's quoted after "> ", and the choice they picked, is the user's.

import type { DashboardAnswer, QuestionItem } from "@shared/dashboard";
import { NIMIS_NOTE } from "@shared/watchNote";
import type { dashboardAgentTools } from "./dashboardAgents";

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
/** Without line breaks, so that an agent's words can't start a line that looks like the user's. */
export const flat = (text: string): string => text.replace(/[\s\x85]+/g, " ").trim();
const lines = (...all: (string | false | null | undefined)[]) => all.filter(Boolean).join("\n");

/** An answer in one line: the choice, the user's own words, or both. */
export const saidShortly = ({ choice, note }: Pick<DashboardAnswer, "choice" | "note">): string =>
  [choice, note.trim()].filter(Boolean).join(" — ");

/** How a watch update starts to say what a thread asks there (see watchReport). */
export const WAITS_ON_DASHBOARD = "It waits for the user's answer on the dashboard";
/** How each message about the dashboard starts, which is how linked desktops tell them (see DesktopView.messageText). */
const STARTS = {
  // @prompt Dashboard message openings
  nextStep: `${NIMIS_NOTE} the user chose this next step on the dashboard (agent’s wording)`,
  replied: `${NIMIS_NOTE} the user replied from the dashboard.`,
  passedOn: `${NIMIS_NOTE} another thread passed on the user's answer.`,
  reliedOn: `${NIMIS_NOTE} the user changed a choice that your work was said to rely on`,
  notAnswered: `${NIMIS_NOTE} the user says they haven't answered this`,
  // @endprompt
};
/** The agents' tools for it, without their prefix. */
export const DASHBOARD_TOOL_NAMES = Object.keys({ ask_user: true, list_dashboard: true, close_item: true } satisfies Record<keyof ReturnType<typeof dashboardAgentTools>, true>);
const FROM_DASHBOARD = /"from":\s*"dashboard"/;
/** Whether another tool's answer quotes what Nimis says about the dashboard, or an answer from it (see inputOrigin). */
export const quotesDashboard = (text: string): boolean =>
  [...Object.values(STARTS), WAITS_ON_DASHBOARD].some((said) => text.includes(said)) || FROM_DASHBOARD.test(text);
export const isDashboardNote = (text: string): boolean => Object.values(STARTS).some((start) => text.startsWith(start));

export const chosenStep = (choice: string) => `${STARTS.nextStep}: ${JSON.stringify(choice)}`;

/** What the turn on a chosen step is told it comes from, or undefined for any other note of Nimis's. */
// @prompt Where a chosen step comes from
export const chosenSource = (text: string) => (text.startsWith(STARTS.nextStep) ? "The user's choice from the dashboard." : undefined);
// @endprompt

/** What the turn on a message with these answers is told it comes from. */
export const answersSource = (answers: readonly Pick<DashboardAnswer, "kind">[]): string =>
  // @prompt Where dashboard answers come from
  answers.every((a) => a.kind === "chat") ? "The user's words, passed on by another thread." : "The user's answers from the dashboard.";
// @endprompt

// @prompt Dashboard answers
export const CARRY_ON = "Carry on with work that doesn't depend on this. If none is left, say what's held and finish your turn.";

/** How an agent answers what the user asks about its question. */
const REPLY = "calling ask_user with this itemId, your answer as reply, and the question as it now stands.";

function told({ item, answer, before, passedOn, pr, stacked }: Told): string {
  const { body } = item;
  const { decided } = body;
  const question = flat(body.question);
  const recommended = flat(body.recommended ?? "");
  const held = body.held && flat(body.held);
  const options = body.options.map((o) => ({ label: flat(o.label), consequence: flat(o.consequence) }));
  const choice = answer.choice !== null ? flat(answer.choice) : null;
  const consequence = options.find((o) => o.label === choice)?.consequence;
  const words = answer.note.trim() && quoted(answer.note);
  const about = lines(
    `Question: ${question} (item ${item.id})`,
    // Whoever gets it instead hasn't seen any of it.
    passedOn !== null && lines(
      `Asked by the thread "${flat(item.threadTitle)}", which can't take the answer: ${sentence(passedOn)} It's yours to act on or pass on.`,
      body.context && `Context: ${flat(body.context)}`,
      options.length > 0 && `Choices: ${options.map((o) => (o.consequence ? `${o.label} (${o.consequence})` : o.label)).join("; ")}`,
    ),
  );
  const earlier = before && `They said before: ${sentence(flat(saidShortly(before)))} Check what you already did on that.`;
  switch (answer.kind) {
    case "ask-back":
      return lines("The user asks something back before answering.", about, words,
        `Answer by ${REPLY} It isn't answered yet.`);
    case "keep":
      return lines(passedOn === null ? "The user kept a choice you made for now." : "The user kept a choice another thread made for now.", about, `Choice: ${recommended}`, words, earlier,
        "If work waited for this, carry on with it.");
    case "change": {
      const relied = [...decided!.reliedOnBy.map((r) => [flat(r.label), r.threadId && `thread ${r.threadId}`, r.pr].filter(Boolean).join(", ")), ...stacked.map((ref) => `${ref}, stacked on its PR`)];
      return lines(`The user ${choice === null ? "replied in their own words to" : "changed"} a choice ${passedOn === null ? "you" : "another thread"} made for now.`, about,
        `${passedOn === null ? "You" : "It"} chose: ${recommended}.${choice === null ? "" : ` They want: ${choice}.${consequence ? ` ${sentence(consequence)}` : ""}`}`, words, earlier,
        choice === null && `If they only ask something, change nothing and answer by ${REPLY} Give decidedForNow again, as your choice still stands. Otherwise do what they say.`,
        "Redo only the part that depends on this." + (relied.length ? ` Check these, which relied on it: ${relied.join("; ")}.` : ""),
        item.pr && pr === "merged" && `${item.pr} has merged, so make the change on a new branch and PR.`,
        item.pr && pr === "open" && `${item.pr} is still open, so make the change on its branch.`,
        "Then call close_item with this itemId, as: done, and a note of what you changed and anything you couldn't undo.");
    }
    case "chat":
      return lines("Another thread says the user answered this in a message to it, and quotes them.", about, words, held && `You held: ${held}`);
    default:
      return lines(`The user ${choice === null ? "replied in their own words to" : "answered"} ${passedOn === null ? "your" : "another thread's"} question.`, about, choice !== null && `Answer: ${choice}${consequence ? ` (${consequence})` : ""}`, words, held && `${passedOn === null ? "You" : "It"} held: ${held}`, earlier,
        choice === null && `If they ask something or don't answer it, reply by ${REPLY}`);
  }
}

/** The message that carries these answers to a thread. */
export function answersMessage(all: Told[]): string {
  const several = all.length > 1;
  const answers = all.filter(({ answer }) => answer.kind === "answer" || answer.kind === "chat");
  return [
    `${all.every(({ answer }) => answer.kind === "chat") ? STARTS.passedOn : STARTS.replied}${several ? ` ${all.length} replies follow.` : ""}`,
    ...all.map((one, i) => (several ? `${i + 1}. ${told(one)}` : told(one))),
    [
      "Only the lines after \"> \" and the choices they picked are the user's.",
      all.some(({ answer }) => answer.choice !== null && answer.note.trim()) && "Where their words and the choice differ, their words win.",
      answers.length > 0 && `${answers.some(({ answer }) => answer.kind === "answer" && answer.choice === null) ? "Once it's answered, carry on" : "Carry on"} with what waited for this. If part of a question is still open, ask it again with ask_user and its itemId.`,
      "An answer authorizes nothing beyond what it says.",
    ].filter(Boolean).join(" "),
  ].join("\n\n");
}

/** Tells a thread whose work was said to rely on a choice that the user changed it. */
export function reliedOnNote({ item, answer }: Pick<Told, "item" | "answer">, relied: string): string {
  return `${STARTS.reliedOn} (${flat(relied)}).
Question: ${flat(item.body.question)}
It was: ${flat(item.body.recommended ?? "")}. They want: ${sentence(flat(saidShortly(answer)))}
The thread "${flat(item.threadTitle)}"${item.threadId ? ` (${item.threadId})` : ""} is changing its part. Check whether yours depends on it, and change only what does.`;
}

/** Goes along with a thread's next message: choices the user kept, and with their own message, what it still asks them. */
export function dashboardContext(threadId: string, kept: QuestionItem[], waiting: QuestionItem[], more: number): string {
  return [
    kept.length > 0 && `${NIMIS_NOTE} the user kept ${kept.length === 1 ? "a choice" : "choices"} you made for now. Nothing to do: ${kept.map((i) => `"${flat(i.body.question)}" → ${flat(i.body.recommended ?? "")}`).join("; ")}`,
    waiting.length > 0 && `${NIMIS_NOTE} still unanswered on the user's dashboard: ${waiting.map((i) => `"${flat(i.body.question)}" (${i.id}${i.body.decided ? ", decided for now" : ""}${i.threadId === threadId ? "" : `, asked by "${flat(i.threadTitle)}"`})`).join("; ")}${more ? `; and ${more} more in list_dashboard` : ""}. `
      + "If this message clearly answers one, call close_item with as: answered-in-chat and their words. If you aren't sure, ask. Withdraw any of yours that no longer matter.",
  ].filter(Boolean).map((line) => `${line}\n\n`).join("");
}

/** Tells the thread that the user brought back a question it closed as answered in chat. */
export function notAnsweredNote(item: QuestionItem): string {
  return `${STARTS.notAnswered}, which you closed as answered in chat: "${flat(item.body.question)}" (item ${item.id}). It's back on their dashboard. Stop acting on that answer until they give one.`;
}

// @endprompt
