import { z } from "zod";
import { ROUTINE_UPDATES, routineUpdates, type RoutineUpdates } from "@shared/attention";
import { isOrdinary } from "@shared/privacy";
import { needsAttention, type ApprovalRequest, type AttentionReason, type BackendEvent, type Settings, type Thread } from "@shared/types";
import type { Desktops } from "./desktops";
import type { Store } from "./db";
import { quietNow } from "./quietHours";

const schema = z.record(z.string(), z.enum(ROUTINE_UPDATES.map(o => o.value)));

export function checkRoutineUpdates(input: unknown, store: Store, saving = false): Record<string, RoutineUpdates> {
  const choices = schema.parse(input);
  for (const id of Object.keys(choices)) {
    if (id && store.getAssistantThreadId(id) && !store.isPrivateHome(id)) continue;
    if (saving) throw new Error("Assistant unavailable.");
    delete choices[id];
  }
  return choices;
}

export function eligible(store: Store, t: Thread) {
  return isOrdinary(t) && !t.assistantDisabled && t.settledAt === null &&
    (!t.assistant || (!!t.assistantId && store.getAssistantThreadId(t.assistantId) === t.id));
}

export function attentionStamp(t: Thread, approvals: ApprovalRequest[]) {
  return t.status === "awaiting-approval" ? "approval:" + approvals.find(a => a.threadId === t.id)?.id : String(t.attentionAt);
}

// Only opaque references survive restart. Keep the disposition of each outstanding
// alert so polling Macs cannot turn a highlighted result back into an interruption.
interface Held {
  assistantId: string | null;
  // Exact pending request ID or result timestamp, never a title or message.
  eventId: string;
  reason: AttentionReason;
  // A conflict can temporarily share the stamp of a result already offered to
  // other Macs. Resolution must not take the result's alert back from them.
  prior?: "immediate";
  // An older version held the alert back as "quiet". It takes the rule in force once Nimis is up and quiet hours are over.
  disposition: "muted" | "immediate" | "quiet";
}

function hasConflict(t: Thread) {
  return t.links.some(link =>
    link.kind === "github-pr" && link.role === "implementing" &&
    (link.state === "open" || link.state === "draft") && link.pr?.conflicts);
}

function stillPending(t: Thread, entry: Held) {
  return entry.reason !== "pr-conflict" || hasConflict(t);
}

const key = "desktopAttention";
const RELEASE_MS = 30_000;

export class DesktopAttention {
  private entries: Record<string, Held>;
  private heldTimer?: NodeJS.Timeout;

  constructor(
    private store: Store,
    private settings: () => Settings,
    private approvals: () => ApprovalRequest[],
    private desktops: Pick<Desktops, "dismissed">,
    private emit: (event: BackendEvent) => void,
    private now: () => number,
  ) {
    this.entries = store.getValue(key) ?? {};
    this.watchHeld();
  }

  close() {
    clearTimeout(this.heldTimer);
  }

  private watchHeld() {
    if (Object.values(this.entries).some(e => e.disposition === "quiet")) {
      this.heldTimer = setTimeout(() => this.releaseHeld(), RELEASE_MS).unref();
    }
  }

  /** Alerts for what an older version held back, if it still needs the user, once quiet hours are over and its thread is awake. */
  private releaseHeld() {
    if (quietNow(this.settings().phoneQuietHours, this.now())) return this.watchHeld();
    for (const [id, entry] of Object.entries(this.entries)) {
      if (entry.disposition !== "quiet") continue;
      const t = this.store.getThread(id);
      if (t && eligible(this.store, t) && needsAttention({ ...t, snoozedUntil: null }) && stillPending(t, entry)
          && attentionStamp(t, this.approvals()) === entry.eventId && !this.desktops.dismissed(id, entry.eventId)) {
        if (t.snoozedUntil === null) this.route(id, entry.reason);
      } else this.clear(id);
    }
    this.watchHeld();
  }

  private save() {
    this.store.setSetting(key, this.entries);
  }

  clear(id: string) {
    if (this.entries[id]) {
      delete this.entries[id];
      this.save();
    }
  }

  // A new conflict can share a result's timestamp, never an earlier conflict's.
  hasUnreadResult(thread: Thread) {
    const entry = this.entries[thread.id];
    return thread.attentionAt !== null && !(entry?.reason === "pr-conflict" &&
      entry.eventId === String(thread.attentionAt) && !entry.prior);
  }

  route(id: string, reason: AttentionReason, announce = true, alreadyUnread = false) {
    const t = this.store.getThread(id);
    if (!t || !eligible(this.store, t) || t.snoozedUntil !== null) return;
    const alerts = reason === "approval" || routineUpdates(this.settings(), t) === "alert";
    if (alerts) {
      if (announce) this.emit({ type: "thread-attention", threadId: id, reason });
      if (reason !== "pr-conflict") return this.clear(id);
      // A Mac that was offline can still announce it later. Remember a conflict
      // on its own, but preserve any unread reply that already owns this stamp.
      if (alreadyUnread) return;
    }
    const eventId = attentionStamp(t, this.approvals());
    const previous = this.entries[id];
    let prior: Held["prior"];
    if (reason === "pr-conflict" && alreadyUnread) {
      if (previous?.eventId !== eventId) prior = "immediate";
      else if (previous.reason === "pr-conflict") prior = previous.prior;
    }
    this.entries[id] = {
      reason, prior, assistantId: t.assistantId ?? null, eventId,
      disposition: alerts ? "immediate" : "muted",
    };
    this.save();
  }

  nextDecision(id: string, resolved: string) {
    const entry = this.entries[id];
    if (entry?.eventId !== "approval:" + resolved) return;
    const next = this.approvals().find(a => a.threadId === id);
    if (!next) return;
    entry.eventId = "approval:" + next.id;
    this.save();
  }

  // The sender decides which alerts the directory may announce.
  paired(t: Thread, stamp: string, settings: Settings) {
    if (!eligible(this.store, t)) return false;
    const entry = this.entries[t.id];
    const alerts = t.status === "awaiting-approval" || routineUpdates(settings, t) === "alert";
    if (entry?.eventId !== stamp) return alerts;
    if (entry.assistantId !== (t.assistantId ?? null)) return false;
    const disposition = stillPending(t, entry) ? entry.disposition : entry.prior;
    return disposition === "immediate" && alerts;
  }

  // Snoozing an already unread result postpones its existing disposition.
  // A new result or a renewed approval instead takes the rule in force.
  postponed(thread: Thread) {
    const entry = this.entries[thread.id];
    return entry?.eventId === String(thread.attentionAt) && entry.disposition === "muted";
  }
}
