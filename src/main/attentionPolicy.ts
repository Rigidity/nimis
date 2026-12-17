// Ordinary assistant updates only. Wake alarms stay on their explicit approval path.
type Mode = "normal" | "focus";
type Kind = "routine" | "decision";
type Delivery = "silent" | "inbox" | "digest" | "immediate";

export type AttentionRules = Record<Mode, Record<Kind, Delivery>>;

export const defaultAttentionRules: AttentionRules = {
  normal: { routine: "immediate", decision: "immediate" },
  focus: { routine: "digest", decision: "immediate" },
};

export interface UpdateRef {
  assistantId: string;
  threadId: string;
  kind: Kind;
  // Exact pending request ID or result sequence, never a title or message.
  eventId: string;
}

// Resolve from trusted live state for this exact destination (including recipient
// generation) and event. Return null for missing/inaccessible assistants, threads,
// events or destinations. Never substitute the current default assistant.
export interface AttentionState {
  assistantId: string;
  ordinary: boolean;
  visible: boolean;
  current: boolean;
  rules: AttentionRules;
  preview: boolean;
  readAloud: boolean;
  summary: string;
}

function content(state: AttentionState) {
  return {
    preview: state.preview ? state.summary : "Open Nimis for an update.",
    speech: state.readAloud ? state.summary : null,
  };
}

type Alert = ReturnType<typeof content>;
type Outcome = { delivery: "silent" | "inbox" | "digest" } | { delivery: "immediate"; alert: Alert };

/**
 * One queue per mode interval and stable destination. Discard it on replacement. References are
 * process-local and lost on restart. Integration must rebuild from authorized
 * pending events if recovery is required. Consume outputs synchronously at the
 * delivery boundary. A drain is one handoff, with no transport retries here.
 */
export class AttentionQueue {
  private pending = new Map<string, UpdateRef>();

  private ended = false;

  constructor(private mode: Mode, private resolve: (ref: Readonly<UpdateRef>) => AttentionState | null) {}

  private lookup(ref: UpdateRef) {
    const state = this.resolve(ref);
    return state?.ordinary && state.visible && state.current && ref.assistantId && state.assistantId === ref.assistantId
      ? state : null;
  }

  route({ assistantId, threadId, kind, eventId }: UpdateRef): Outcome {
    if (this.ended) return { delivery: "silent" };
    const ref = { assistantId, threadId, kind, eventId };
    const key = JSON.stringify([assistantId, threadId, kind, eventId]);
    const state = this.lookup(ref);
    this.pending.delete(key);
    if (!state) return { delivery: "silent" };
    const delivery = state.rules[this.mode][kind];
    if (delivery === "digest") this.pending.set(key, ref);
    if (delivery === "immediate") return { delivery, alert: content(state) };
    return { delivery };
  }

  // Called at the end of a mode. Recheck the held rule and any restrictions
  // in the new mode before including an event in this destination's one recap.
  end(next: Mode): Alert | null {
    if (this.ended) return null;
    const alerts: Alert[] = [];
    for (const ref of this.pending.values()) {
      const state = this.lookup(ref);
      if (!state) continue;
      const held = state.rules[this.mode][ref.kind];
      const now = state.rules[next][ref.kind];
      if (held === "silent" || held === "inbox" || now === "silent" || now === "inbox") continue;
      alerts.push(content(state));
    }
    this.ended = true;
    this.pending.clear();
    if (!alerts.length) return null;
    return {
      preview: alerts.map(a => a.preview).join("\n"),
      speech: alerts.flatMap(a => a.speech === null ? [] : [a.speech]).join("\n") || null,
    };
  }
}
