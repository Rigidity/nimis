import { useState } from "react";
import { useDecisionOwner } from "./decisionOwner";
import { showError } from "./errors";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import type { Thread } from "@shared/types";
import { workDecision, type PrAssignment } from "@shared/workDecision";

export function ThreadFeedback({
  thread,
  threads,
  items,
  error,
}: {
  thread: Thread;
  threads: Thread[];
  items: PrAssignment[];
  error: string;
}) {
  const related = items.filter(
    (item) =>
      typeof item?.pr === "string" &&
      typeof item.ownerId === "string" &&
      Array.isArray(item.threadIds) &&
      (item.ownerId === thread.id || item.threadIds.includes(thread.id)),
  );
  if (!related.length && !error) return null;
  return (
    <div className="max-h-[30dvh] overflow-auto text-sm wrap-anywhere">
      {error && <p role="alert">Could not refresh PR feedback. {error}</p>}
      {related.map((item) => (
        <Feedback
          key={item.id}
          work={workDecision(item, threads)}
          owner={threads.find((t) => t.id === item.ownerId)}
          stale={!!error}
        />
      ))}
    </div>
  );
}

function Feedback({ work, owner, stale }: { work: ReturnType<typeof workDecision>; owner?: Thread; stale: boolean }) {
  const api = useDecisionOwner();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<typeof work.feedback>(null);
  const [text, setText] = useState("");
  const { pr, worker, feedback } = work;

  const unavailable = !owner || owner.settledAt != null || owner.snoozedUntil != null || stale;
  const changed = unavailable || JSON.stringify(editing) !== JSON.stringify(feedback);

  async function respond() {
    if (busy || !feedback || changed) return;
    setBusy(true);
    try {
      await api.respondDecision({ kind: "changes", target: feedback, text });
      setEditing(null);
      setText("");
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  if (!pr) return null;
  return (
    <details className="py-1">
      <summary className="cursor-pointer">Review {pr.ref} · Private feedback</summary>
      <a href={pr.url} target="_blank" rel="noreferrer" className="underline">
        Open {pr.ref} on GitHub
      </a>
      <p>
        {owner?.title} → {worker?.title}
      </p>
      {feedback && <p>Revision · {feedback.head}</p>}
      {editing ? (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p className="font-semibold">Request changes · {editing.pr}</p>
          {changed ? (
            <p role="alert">The assignment changed. Copy your draft and review the thread before trying again.</p>
          ) : (
            <p>To {worker?.title}</p>
          )}
          <p>This starts a private turn in the implementing thread. Nothing is posted to GitHub.</p>
          <Textarea
            aria-label="Private feedback"
            value={text}
            placeholder="What should change?"
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setText("");
                setEditing(null);
              }}
            >
              Cancel
            </Button>
            <Button size="sm" disabled={changed || busy || !text.trim()} onClick={() => respond()}>
              Send privately
            </Button>
          </div>
        </div>
      ) : (
        <>
          {work.feedbackSent && <p>Private feedback sent for this revision.</p>}
          {pr && !work.feedbackSent && !feedback && (
            <p className="text-xs text-muted-foreground">
              Private feedback needs one idle implementing thread linked to this open revision.
            </p>
          )}
          {feedback && (
            <Button size="sm" variant="outline" disabled={unavailable || busy} onClick={() => setEditing(feedback)}>
              Request changes
            </Button>
          )}
        </>
      )}
    </details>
  );
}
