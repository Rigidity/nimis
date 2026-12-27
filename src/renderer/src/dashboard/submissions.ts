import { dashboardAction, type DashboardAction, type ReplyInput } from "@shared/dashboardReview";
import { errorText, UNREACHABLE } from "../errors";

// Keep a submission across navigation until a read *started after* delivery succeeds.
let local: DashboardAction[] = [];
const changes = new EventTarget();
export const submissions = () => local;
export function subscribe(refresh: () => void) {
  changes.addEventListener("change", refresh);
  return () => changes.removeEventListener("change", refresh);
}

function show(next: DashboardAction[]) {
  local = next;
  changes.dispatchEvent(new Event("change"));
}

export function reconciled(before: DashboardAction[]) {
  const rest = local.filter(a => a.status === "sending" || !before.includes(a));
  if (rest.length !== local.length) show(rest);
}

export async function submit(threadId: string, input: ReplyInput) {
  const action = dashboardAction(threadId, input);
  const same = (a: DashboardAction) => action.reviews.length
    ? a.reviews.some(p => action.reviews.some(r => r.ref === p.ref))
    : a.threadId === threadId && a.item === action.item && !a.reviews.length;
  if (local.some(a => same(a) && a.status === "sending")) return;
  show([...local.filter(a => !same(a)), action]);
  try {
    const status = await window.nimis.dashboardReply(threadId, input);
    show(local.map(a => a === action ? { ...action, status } : a));
    return status;
  } catch (error) {
    const remaining = local.filter(a => a !== action);
    if (errorText(error) === UNREACHABLE) remaining.push({ ...action, status: "unknown" });
    show(remaining);
    throw error;
  }
}
