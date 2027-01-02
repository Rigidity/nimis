import { dashboardAction, type DashboardAction, type ReplyInput } from "@shared/dashboardReview";
import type { DesktopState } from "@shared/desktop";
import { pairedRef } from "../pairedId";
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

export const submissionOwner = (a: Submission) =>
  pairedRef(isReply(a) ? a.threadId : "card" in a ? a.card.id : a.start);

/** A local dashboard read cannot confirm a delivery on another computer. */
export function reconcilePeers(before: Submission[], previous?: DesktopState, current?: DesktopState) {
  reconciled(before.filter(a => {
    const owner = submissionOwner(a);
    if (!owner) return false;
    const peer = current?.peers?.find(p => p.trustId === owner.trustId);
    if (!peer) return !!current;
    if (!peer.online || !peer.directory?.dashboard) return false;
    const old = previous?.peers?.find(p => p.trustId === owner.trustId);
    if (old?.directoryKey !== peer.directoryKey) return true;
    // Two post-delivery reads can confirm that a lost request changed nothing.
    if (old?.dashboardRead !== undefined && peer.dashboardRead !== undefined && peer.dashboardRead > old.dashboardRead) return true;
    const snapshot = peer.directory.dashboard.snapshot;
    if (isReply(a)) return snapshot.actions?.some(r => r.threadId === owner.id && r.ship === a.ship &&
      r.reviews.length === a.reviews.length && r.reviews.every((p, i) => p.ref === a.reviews[i].ref && p.revision === a.reviews[i].revision));
    return !snapshot.items.some(i => i.id === owner.part);
  }));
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
