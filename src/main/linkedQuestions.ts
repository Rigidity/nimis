// A question lives only on the computer running its thread. The computer that started
// the work gets a live projection for people, never another item or a delivery queue.
import { z } from "zod";
import { DASHBOARD_LIMITS, isQuestion } from "@shared/dashboard";
import type { LinkedQuestion } from "@shared/desktop";
import type { Thread } from "@shared/types";
import type { Store } from "./db";
import { digest } from "./deviceGroup";

// A linked answer keeps its source through queue pauses and restarts. Pages use random client IDs.
export const LINKED_CLIENT = "linked-desktop";
export const questionSource = (id: string) => "questionSource:" + id;

export function linkedQuestions(store: Store, threads: Thread[], trust: string, grant: string, now: number) {
  // Apply the same review deadline even when nobody has opened the owner's dashboard.
  store.dashboard.fold(now);
  // Both directory reads and incoming answers use the owner's current DesktopView.
  // Prose can mention private work. Structured references stay on the owner.
  const visible = new Set(threads.map(t => t.id));
  const rows: { id: string; row: LinkedQuestion }[] = [];
  for (const item of store.dashboard.open()) {
    // A lead can take over a deleted worker's question. Its original author is no longer known.
    if (!isQuestion(item) || item.state !== "open" || !item.threadId || item.threadId === item.leadId
      || !visible.has(item.threadId)
      || store.getValue(questionSource(item.threadId)) !== trust) continue;
    const { body, threadTitle, projectName, createdAt, revision, stage, outdated, pr } = item;
    // Keep references to other threads and the history of earlier answers on the owner.
    const unanswered = item.answer?.kind === "ask-back" && item.answer.revision === revision;
    const reply = item.answer?.choice === null && item.answer.revision !== revision ? body.reply : undefined;
    const decided = body.decided && { ...body.decided, reliedOnBy: body.decided.reliedOnBy.map(({ label }) => ({ label })) };
    const row = {
      // A draft belongs to the pairing across owner restarts. Only a current grant may submit it.
      id: digest([trust, item.id]), revision, body: { ...body, decided, reply }, unanswered, threadTitle, projectName,
      createdAt, stage, outdated, pr,
      receipt: digest([grant, item.id, revision, item.answer?.id, stage, outdated]),
    };
    rows.push({ id: item.id, row });
  }
  return rows;
}

const answerSchema = z.strictObject({
  receipt: z.string().length(64),
  response: z.strictObject({ choice: z.string().nullable(), note: z.string().trim() }),
});

export function linkedAnswer(value: unknown) {
  const answer = answerSchema.parse(value);
  if (answer.response.note.length > DASHBOARD_LIMITS.answer) throw new Error(`Your answer can be up to ${DASHBOARD_LIMITS.answer} characters.`);
  return answer;
}

export const changedQuestion = "This question changed, was answered or is no longer shared. Check the owning computer.";
