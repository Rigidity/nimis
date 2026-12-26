// A question lives only on the computer running its thread. The computer that started
// the work gets a live projection for people, never another item or a delivery queue.
import { z } from "zod";
import { DASHBOARD_LIMITS, isQuestion } from "@shared/dashboard";
import type { LinkedQuestion } from "@shared/desktop";
import type { Thread } from "@shared/types";
import type { Backend } from "./backend";
import type { Store } from "./db";
import { digest } from "./deviceGroup";

export const questionSource = (id: string) => "questionSource:" + id;

export function linkedQuestions(store: Store, backend: Backend, threads: Thread[], trust: string, grant: string) {
  const visible = new Set(threads.filter(t => t.snoozedUntil === null && t.settledAt === null).map(t => t.id));
  const rows: { id: string; row: LinkedQuestion }[] = [];
  for (const item of store.dashboard.open()) {
    if (!isQuestion(item) || item.state !== "open" || item.held || !item.threadId || !visible.has(item.threadId)
      || store.getValue(questionSource(item.threadId)) !== trust) continue;
    const { body, threadTitle, projectName, createdAt, revision, stage, outdated, pr } = item;
    // Keep references to other threads and the history of earlier answers on the owner.
    if (backend.desktopView.mentions(body)) continue;
    const decided = body.decided && { ...body.decided, reliedOnBy: body.decided.reliedOnBy.map(({ label }) => ({ label })) };
    const row = {
      id: digest([grant, item.id]), revision, body: { ...body, decided }, threadTitle, projectName,
      createdAt, stage, outdated, pr,
      receipt: digest([grant, item.id, revision, item.answer?.id, stage, outdated]),
    };
    if (!backend.desktopView.mentions(row)) rows.push({ id: item.id, row });
  }
  return rows;
}

export const linkedAnswer = z.strictObject({
  receipt: z.string().length(64),
  response: z.union([
    z.strictObject({ choice: z.string().nullable(), note: z.string().max(DASHBOARD_LIMITS.answer) }),
    z.strictObject({ askBack: z.string().max(DASHBOARD_LIMITS.answer) }),
  ]),
});

export const changedQuestion = "This question changed, was answered or is no longer shared. Check the owning computer.";
