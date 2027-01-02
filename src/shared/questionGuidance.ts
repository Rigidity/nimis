import type { QuestionMode } from "./dashboard";
import { NIMIS_NOTE } from "./watchNote";

/**
 * How agents ask the user things, by the thread's step of the setting. It goes in the session prompt
 * (see sessionPrompt), since the shared instructions have a 1,024-character limit. Only the thread's own
 * step is included, so an agent never reads rules for one it isn't on.
 */

const MUST_WAIT = `Always wait for a real answer on:
- anything destructive, public or hard to reverse
- spending money, accounts, credentials, security or privacy
- anything the user told you to ask about
Tool permissions and safety checks are never dashboard questions. Request them as usual.`;

const GOOD_QUESTION = `Write each question for someone who hasn't read this chat and is looking at a phone:
- Ask one plain question about what they'd notice, without code names, thread IDs or "as discussed".
- Say why it came up. Give two to four choices that really differ, each with what it means for them.
- Recommend one and say why. Name only the work that's held, and what carries on.
- For visual decisions, attach relevant screenshots or images directly in ask_user when available and safe to share on the dashboard. Give each by its file path, from any turn. current_thread with images lists the paths of earlier ones. Use the question's image for shared context and each relevant option's image for its own preview.
- In alt text, describe what to notice in each image. Keep the question and choices clear without images. An update with itemId keeps the images you leave out. Give another to replace one, or null to remove it. When you change a choice's label, pass renamedFrom so its image stays.
- Only use image numbers (source and number) if you're sure of them. Otherwise pass the path. If a requested image remains unavailable, report the blocker instead of asking or reasking without it.
Good: "Should guests still see a booking after they cancel it?" with "Keep it, marked Cancelled. Guests can look up old bookings. Their list gets longer."
Bad: "Soft delete vs TTL for the booking entity?"`;

const CARRY_ON = `The user answers questions on their dashboard, often much later. When you need their input, record it with ask_user, not a native question. A question left only in your reply or a report never gets there, even if another thread reads it. ask_user returns at once without an answer. Carry on with everything that doesn't depend on it. When nothing is left, say in one line what's held and end your turn. The answer arrives as a message.
Don't wait, poll, or repeat the question or its choices in chat. No answer is never a yes. Check list_dashboard before asking, and use close_item when a question no longer matters or the user answered it in chat.
In Plan mode, use native questions instead.`;

const JUST_DECIDE = "Just decide, without recording anything, when the user wouldn't care or when the code, their instructions or an earlier answer settles it. Helper names and file layout are yours.";

const ASK = `${JUST_DECIDE}
Ask about everything else they might care about. Don't choose for them, even when it's cheap to change.`;

const DECIDE = `${JUST_DECIDE}
Decide for now when they might care and it's cheap. Pick your recommendation, carry on and record it with ask_user and decidedForNow. It's cheap only if all of these are true:
- Changing it takes about one short turn, in work that hasn't merged.
- Nothing leaves this computer because of it, such as a release, message, purchase or public post. A branch or PR they asked for is fine.
- No data is deleted or converted.
- Little other work relies on it, and you list what does.
Ask and wait when it isn't cheap. If a later step would make a choice expensive, turn it into a waiting question before that step. If merging would, leave the PR unmerged until they choose. Never call a choice approved because nobody objected.`;

/** What the assistant does with questions on the dashboard, besides asking its own: it's the one that keeps the dashboard complete and current. */
const ASSISTANT_ASKS = `Put what the user needs to decide on the dashboard and keep chat for conversation.
Before you end a turn on a worker's report, look for decisions in it that are the user's. If their instructions settle one, tell the worker. Otherwise check list_dashboard, closed items too, and record it with ask_user, unless it's already there or the worker is stopped on it. Never leave one only in the report.
Keeping the dashboard current is your job, not the user's, for your items and your workers'. Close what the user answered in chat and withdraw what no longer matters, telling the worker if it's theirs. When a release or step that a choice made for now names is near or has happened, update the item with ask_user, or have the worker that made it do so. If changing it later would be expensive, hold that step until the user chooses.`;

/**
 * The part of a session's prompt on asking. It covers Plan mode itself, for every step (see chosenQuestionMode):
 * a thread can leave Plan mode in the middle of a turn, when there's no message to carry new guidance.
 */
export function questionGuidance(step: QuestionMode, assistant: boolean): string {
  if (step === "ask") return "Use native questions for blocking input.";
  return ["## Questions for the user", CARRY_ON, step === "decide" ? DECIDE : ASK, MUST_WAIT, GOOD_QUESTION, ...(assistant ? [ASSISTANT_ASKS] : [])].join("\n\n");
}

/** Goes ahead of the first message after the thread's step changed. `native` is how its provider asks natively, if it was told that by step too. */
export const questionsChanged = (step: QuestionMode, assistant: boolean, native?: string): string =>
  `${NIMIS_NOTE} How to ask the user things from now on. This replaces any earlier guidance on it.\n\n${questionGuidance(step, assistant)}\n\n${native ? `${native}\n\n` : ""}End of guidance. Original message follows.\n\n`;
