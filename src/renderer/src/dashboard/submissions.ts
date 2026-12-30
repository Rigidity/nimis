import { dashboardAction, type DashboardAction, type ReplyInput } from "@shared/dashboardReview";
import type { Suggestion } from "./notes";
import type { CardItem } from "../cardAnswer";
import { errorText, UNREACHABLE } from "../errors";

// Keep a submission across navigation until a read *started after* delivery succeeds.
type Submission = DashboardAction | { card: CardItem; status: "sending" | "sent"; detail: string } | { start: string; status: "sending" | "sent" };
let local: Submission[] = [];
const changes = new EventTarget();
export const submissions = () => local;
export const isReply = (a: Submission): a is DashboardAction => "reviews" in a;
export function subscribe(refresh: () => void) {
  changes.addEventListener("change", refresh);
  return () => changes.removeEventListener("change", refresh);
}

function show(next: Submission[]) {
  local = next;
  changes.dispatchEvent(new Event("change"));
}

export function reconciled(before: Submission[]) {
  const rest = local.filter(a => a.status === "sending" || !before.includes(a));
  if (rest.length !== local.length) show(rest);
}

export async function submit(threadId: string, input: ReplyInput) {
  const action = dashboardAction(threadId, input);
  const same = (a: Submission) => isReply(a) && (action.reviews.length
    ? a.reviews.some(p => action.reviews.some(r => r.ref === p.ref))
    : a.threadId === threadId && a.item === action.item && !a.reviews.length);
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

export async function startItem(item: Suggestion | CardItem) {
  const { id: start, revision } = item;
  const card = "reply" in item ? item : undefined;
  if (local.some(a => "start" in a ? a.start === start : "card" in a && a.card.id === start)) return;
  const action = card ? { card, detail: "Starting thread…", status: "sending" as const } : { start, status: "sending" as const };
  show([...local, action]);
  try {
    const thread = await window.nimis.startDashboardItem(start, revision);
    show(local.map(a => a === action ? { ...action, status: "sent" } : a));
    return thread;
  } catch (error) {
    show(local.filter(a => a !== action));
    throw error;
  }
}

// Answer calls return the updated card directly. Keep its draft until then.
export async function sendAnswer(card: CardItem, send: () => Promise<boolean>) {
  if (local.some(a => "card" in a && a.card.id === card.id)) return false;
  const action = { card, detail: "Sending answer…", status: "sending" as const };
  show([...local, action]);
  try {
    return await send();
  } finally {
    show(local.filter(a => a !== action));
  }
}
