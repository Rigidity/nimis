import { type DashboardItem, isQuestion } from "@shared/dashboard";
import { questionsIn } from "@shared/questions";
import type { ApprovalRequest } from "@shared/types";

const line = (n: number, one: string, after: string) => (n ? `${n} ${one}${n === 1 ? "" : "s"} ${after}` : "");

/** What waits on the dashboard, and choices made for now that soon can't be changed cheaply, for the morning recap, or null when there's nothing. `approvals` are the open threads' own questions and permission requests. */
export function recapLine(items: readonly DashboardItem[], approvals: readonly ApprovalRequest[]): string | null {
  const open = items.filter(isQuestion).filter((i) => i.state === "open" && !i.held);
  const asked = approvals.filter((a) => questionsIn(a.toolName, a.input));
  // As the page lists them: a thread's permission requests are one row.
  const permissions = new Set(approvals.filter((a) => !asked.includes(a)).map((a) => a.threadId));
  return [
    line(open.filter((i) => !i.body.decided).length + asked.length, "question", "waiting"),
    line(permissions.size, "thread", "waiting for permission"),
    line(open.filter((i) => i.body.decided && i.stage === "soon").length, "choice", "about to get harder to change"),
  ].filter(Boolean).join(", ") || null;
}
