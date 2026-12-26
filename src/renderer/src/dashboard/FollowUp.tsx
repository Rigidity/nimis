import { useState } from "react";
import { toast } from "sonner";
import { DASHBOARD_LIMITS } from "@shared/dashboard";
import { followUpVersion } from "@shared/dashboardPage";
import type { Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { errorText, UNREACHABLE } from "../errors";
import { useKept } from "./keep";
import type { Outcome } from "./notes";
import { JustOpened } from "./parts";

export interface NextStep {
  label: string;
  message: string;
}

export const retry = { label: "Retry", message: "Retry the task from where you left off." };
export const resume = { label: "Continue", message: "Continue the interrupted task from where you left off." };
export const fixConflict = (ref: string) => ({ label: "Retry fix", message: `Try resolving the merge conflict on ${ref} again.` });

/** Send to the same conversation as the composer. Never silently carry a draft over to changed work. */
export function FollowUp({ thread, outcome, step }: { thread: Thread; outcome?: Outcome; step?: NextStep }) {
  const version = followUpVersion(thread);
  const target = JSON.stringify([version, outcome?.revision, step?.message]);
  const [draft, write] = useKept(`reply:${outcome?.id ?? thread.id}`, { target, text: "" });
  const changed = !!draft.text && draft.target !== target;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (choice?: string) => {
    if (busy || changed) return;
    setBusy(true);
    setError("");
    try {
      const result = await window.nimis.dashboardFollowUp(thread.id, {
        version, text: choice ? "" : draft.text.trim() || step?.message || "",
        outcome: outcome && { id: outcome.id, revision: outcome.revision, choice },
      });
      write({ target, text: "" });
      toast.success(result === "sent" ? "Sent to the thread." : "Queued in the thread.");
    } catch (err) {
      const reason = errorText(err);
      const message = reason === UNREACHABLE ? "Delivery unknown. Check the thread before retrying." : reason;
      setError(message);
      toast.error(message);
      setBusy(false);
    }
  };
  if (thread.assistantDisabled || (thread.workspace === "worktree" && !thread.worktreePath)) {
    return <p className="text-sm">{thread.assistantDisabled ? "Turn on the assistant in Settings to reply." : "No worktree to run in. Start a new thread in this project."}</p>;
  }
  const choices = outcome?.body.choices;
  return (
    <JustOpened key={target}>
      <div className="flex flex-col gap-2">
        <p className="text-xs text-muted-foreground">
          {thread.settledAt || thread.snoozedUntil ? "Reopens this thread. " : ""}
          {outcome ? "Sends to this thread and puts the result away." : "Sends to this thread."} May start a paid turn.
        </p>
        {choices && <div className="flex flex-wrap gap-2">
          {choices.map((choice, i) => <Button key={choice} size="sm" variant={i ? "outline" : "default"}
            className="h-auto min-h-9 max-w-full py-2 text-left whitespace-normal wrap-anywhere" disabled={busy || !!draft.text}
            onClick={() => void send(choice)}>{choice}</Button>)}
        </div>}
        <Textarea aria-label={step ? "Custom instructions instead (optional)" : "Reply to thread"} placeholder={step?.message ?? (choices ? "Or write your own reply" : "Reply to thread")}
          className="min-h-16" maxLength={DASHBOARD_LIMITS.answer} value={draft.text} disabled={busy}
          onChange={e => write({ target: changed ? draft.target : target, text: e.target.value })} />
        {changed ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          This changed while you were writing.
          <Button size="sm" variant="outline" onClick={() => write({ target, text: draft.text })}>Use draft here</Button>
        </div> : <Button size="sm" className="self-start" variant={choices && !draft.text ? "outline" : "default"}
          disabled={busy || (!step && !draft.text.trim())} onClick={() => void send()}>
          {busy ? "Sending…" : !draft.text.trim() && step ? step.label : "Send reply"}
        </Button>}
        {error && <p role="alert" className="text-sm text-destructive wrap-anywhere">{error}</p>}
      </div>
    </JustOpened>
  );
}
