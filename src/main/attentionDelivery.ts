import { z } from "zod";
import { allowsAlert, attentionMode, hiddenPreview, ROUTINE_UPDATES, rulesFor, type Mode, type RoutineUpdates } from "@shared/attention";
import { isOrdinary } from "@shared/privacy";
import { needsAttention, type AlertMembers, type ApprovalRequest, type AttentionReason, type BackendEvent, type Settings, type Thread } from "@shared/types";
import { AttentionQueue, type UpdateRef } from "./attentionPolicy";
import type { Desktops } from "./desktops";
import type { Store } from "./db";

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

const labels: Record<AttentionReason, string> = {
  approval: "waiting for input", finished: "ready for review", failed: "failed",
  "snooze-ended": "back from snooze", "pr-conflict": "PR conflict",
};

// Only opaque references survive restart. Keep the disposition of each outstanding
// alert so polling Macs cannot turn an inbox item back into an interruption.
interface Held extends UpdateRef {
  reason: AttentionReason;
  mode: Mode;
  // A conflict can temporarily share the stamp of a result already offered to
  // other Macs. Resolution must not invalidate their independent held copies.
  prior?: "immediate" | "released";
  // "quiet" waits for quiet hours to end, then takes the rule in force.
  disposition: "held" | "muted" | "released" | "immediate" | "quiet";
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
const QUIET_CHECK_MS = 30_000;

export class DesktopAttention {
  private entries: Record<string, Held>;
  private quietTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private store: Store,
    private settings: () => Settings,
    private approvals: () => ApprovalRequest[],
    private desktops: Pick<Desktops, "dismissed" | "alertStamp">,
    private emit: (event: BackendEvent) => void,
    /** Whether quiet hours hold what the thread's turn came to. */
    private quiet: (threadId: string, reason: AttentionReason) => boolean,
  ) {
    this.entries = store.getValue(key) ?? {};
    this.watchQuiet();
  }

  close() {
    this.closed = true;
    clearTimeout(this.quietTimer);
  }

  /** Rechecks local wall time while alerts wait, so sleep and clock changes don't matter. */
  private watchQuiet() {
    clearTimeout(this.quietTimer);
    if (this.closed || !Object.values(this.entries).some(e => e.disposition === "quiet")) return;
    this.quietTimer = setTimeout(() => this.releaseQuiet(), QUIET_CHECK_MS).unref();
  }

  /** Alerts now for what waited out quiet hours, if it still needs the user. */
  releaseQuiet() {
    for (const [id, entry] of Object.entries(this.entries)) {
      if (entry.disposition !== "quiet") continue;
      const t = this.store.getThread(id);
      if (t && eligible(this.store, t) && needsAttention({ ...t, snoozedUntil: null }) && stillPending(t, entry)
          && attentionStamp(t, this.approvals()) === entry.eventId && !this.desktops.dismissed(id, entry.eventId)) {
        if (t.snoozedUntil !== null || this.quiet(id, entry.reason)) continue;
        this.route(id, entry.reason);
      } else this.clear(id);
    }
    this.watchQuiet();
  }

  private save(current?: Map<string, Thread | undefined>) {
    if (current) for (const [id, thread] of current) {
      if (!thread || thread.settledAt !== null || (thread.snoozedUntil === null && !needsAttention(thread))) delete this.entries[id];
    }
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
    const settings = this.settings();
    const mode = attentionMode(settings);
    const kind = reason === "approval" ? "decision" : "routine";
    const delivery = rulesFor(settings, t)[mode][kind];
    const quiet = allowsAlert(delivery) && this.quiet(id, reason);
    if (delivery === "immediate" && !quiet) {
      if (announce) this.emit({ type: "thread-attention", threadId: id, reason });
      if (reason !== "pr-conflict") return this.clear(id);
      // A receiving Mac can still hold an immediate alert. Remember a conflict
      // on its own, but preserve any unread reply that already owns this stamp.
      if (alreadyUnread) return;
    }
    const eventId = attentionStamp(t, this.approvals());
    const previous = this.entries[id];
    // A transient conflict is extra context for a held result. The result
    // remains due even if the conflict clears before the user leaves Focus.
    let prior: Held["prior"];
    if (reason === "pr-conflict" && alreadyUnread) {
      if (previous?.eventId !== eventId) prior = "immediate";
      else if (previous.reason === "pr-conflict") prior = previous.prior;
      else if (previous.disposition === "held" || previous.disposition === "quiet") return;
      else if (previous.disposition === "released") prior = "released";
    }
    this.entries[id] = {
      mode, kind, reason, prior, threadId: id, assistantId: t.assistantId ?? null, eventId,
      disposition: quiet ? "quiet" : delivery === "digest" ? "held" : delivery === "immediate" ? "immediate" : "muted",
    };
    this.save();
    if (quiet) this.watchQuiet();
  }

  nextDecision(id: string, resolved: string) {
    const entry = this.entries[id];
    if (entry?.eventId !== "approval:" + resolved || entry.disposition === "released") return;
    const next = this.approvals().find(a => a.threadId === id);
    if (!next) return;
    entry.eventId = "approval:" + next.id;
    this.save();
  }

  // The sender decides which alerts the directory may announce. An older
  // receiving Mac understands dismissed stamps even without recap metadata.
  paired(t: Thread, stamp: string, settings: Settings) {
    if (!eligible(this.store, t)) return false;
    const entry = this.entries[t.id];
    const kind = t.status === "awaiting-approval" ? "decision" : "routine";
    const rules = rulesFor(settings, t);
    const now = rules[attentionMode(settings)][kind];
    if (entry?.eventId !== stamp) return now === "immediate";
    if (entry.assistantId !== (t.assistantId ?? null)) return false;
    const disposition = stillPending(t, entry) ? entry.disposition : entry.prior;
    if (disposition === "immediate") return now === "immediate";
    return disposition === "released" && allowsAlert(now) && "recap";
  }

  /** Whether Focus or sleep mode holds what the thread last finished. */
  holdsResult(id: string) {
    const entry = this.entries[id];
    return entry?.disposition === "held" && entry.kind === "routine";
  }

  // Snoozing an already unread result postpones its existing disposition.
  // A new result or a renewed approval instead takes the current mode's rule.
  // Quiet hours keep the result they hold, but not the reminder of a snooze that's over.
  postponed(thread: Thread, timeUp = false) {
    const entry = this.entries[thread.id];
    if (!entry || entry.kind !== "routine" || entry.eventId !== String(thread.attentionAt)) return false;
    return entry.disposition === "held" || entry.disposition === "muted" || (entry.disposition === "quiet" && !timeUp);
  }

  resume(waking: Set<string>) {
    for (const id of waking) {
      const entry = this.entries[id];
      if (entry?.disposition === "held") this.end(entry.mode);
    }
  }

  end(mode: Mode, paired: AlertMembers = []) {
    const settings = this.settings();
    const next = attentionMode(settings);
    if (mode === next) return;
    const approvals = this.approvals();
    const current = new Map(Object.keys(this.entries).map(id => [id, this.store.getThread(id)]));
    const queue = new AttentionQueue(mode, ref => {
      const t = current.get(ref.threadId);
      if (!t || !eligible(this.store, t) || !needsAttention(t)) return null;
      const reason = this.entries[t.id].reason;
      const conflict = (reason === "finished" || reason === "failed") && hasConflict(t);
      return {
        assistantId: t.assistantId ?? null, ordinary: isOrdinary(t),
        current: attentionStamp(t, approvals) === ref.eventId && stillPending(t, this.entries[t.id]),
        visible: !this.desktops.dismissed(t.id, ref.eventId),
        rules: rulesFor(settings, t), preview: settings.alertPreview, readAloud: false,
        summary: t.title + " — " + labels[reason] + (conflict ? " · PR conflict" : ""),
      };
    });
    const held: Held[] = [];
    for (const item of Object.values(this.entries)) {
      const t = current.get(item.threadId);
      if (item.disposition !== "held" || item.mode !== mode || t?.snoozedUntil !== null) continue;
      // Going from Focus to sleep, or back, what the next mode holds as well isn't due yet.
      if (rulesFor(settings, t)[next][item.kind] === "digest") item.mode = next;
      else {
        item.disposition = "muted";
        held.push(item);
      }
    }
    const included: UpdateRef[] = [];
    const recap = queue.end(next, held, ref => {
      const item = this.entries[ref.threadId];
      item.disposition = "released";
      included.push(ref);
    });
    this.save(current);
    if (recap) this.emit({
      type: "thread-attention", threadId: included[0].threadId,
      reason: this.entries[included[0].threadId].reason,
      members: [...included.map(ref => ({ threadId: ref.threadId, stamp: this.desktops.alertStamp(ref.threadId, ref.eventId) })), ...paired],
      recap: settings.alertPreview ? recap.preview : hiddenPreview,
    });
    else if (paired.length) this.emit({
      type: "paired-attention", threadId: paired[0].threadId, machine: "Nimis", status: "idle",
      hidden: true, recap: true, members: paired,
    });
  }
}
