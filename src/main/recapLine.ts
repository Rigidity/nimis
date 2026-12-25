import { type DashboardItem, isQuestion } from "@shared/dashboard";
import { questionsIn } from "@shared/questions";
import type { ApprovalRequest } from "@shared/types";

const line = (n: number, one: string, after: string) => (n ? `${n} ${one}${n === 1 ? "" : "s"} ${after}` : "");

/** What waits on the dashboard, for the morning recap, or null when nothing does. `approvals` are the open threads' own questions and permission requests. */
export function recapLine(items: readonly DashboardItem[], approvals: readonly ApprovalRequest[]): string | null {
  const asked = approvals.filter((a) => questionsIn(a.toolName, a.input));
  // As the page lists them: a thread's permission requests are one row.
  const permissions = new Set(approvals.filter((a) => !asked.includes(a)).map((a) => a.threadId));
  return [
    line(items.filter((i) => isQuestion(i) && i.state === "open" && !i.held && !i.body.decided).length + asked.length, "question", "waiting"),
    line(permissions.size, "thread", "waiting for permission"),
  ].filter(Boolean).join(", ") || null;
}
