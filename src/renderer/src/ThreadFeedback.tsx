import { useContext, useMemo, useState } from "react";
import { useDecisionOwner } from "./decisionOwner";
import { showError } from "./errors";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import type { Thread } from "@shared/types";
import { workDecision, type PrAssignment } from "@shared/workDecision";

import { ThreadNavContext } from "./ThreadRefs";

type Draft = {
  threadId: string;
  editing: NonNullable<ReturnType<typeof workDecision>["feedback"]>;
  text: string;
  busy?: boolean;
};
export function useFeedbackDrafts(scope = "local") {
  const [state, setState] = useState(() => ({ scope, items: new Map<string, Draft>() }));
  // Drop the previous pairing before rendering any conversation under a new trust ID.
  if (state.scope !== scope) setState({ scope, items: new Map() });
  return useMemo(
    () => ({
      items: state.items,
      set(id: string, value?: Draft) {
        setState((prev) => {
          if (prev.scope !== scope) return prev;
          const next = new Map(prev.items);
          if (value) next.set(id, value);
          else next.delete(id);
          return { scope, items: next };
        });
      },
    }),
    [state, scope],
  );
}

export type FeedbackDrafts = ReturnType<typeof useFeedbackDrafts>;

export function ThreadFeedback({
  thread,
  threads: paired,
  drafts,
  items,
  error,
}: {
  thread: Thread;
  threads?: Thread[];
  drafts: FeedbackDrafts;
  items: PrAssignment[];
  error: string;
}) {
  const local = useContext(ThreadNavContext);
  const threads = paired ?? local.threads;
  const related = useMemo(
    () =>
      items
        .filter(
          (item) =>
            typeof item?.pr === "string" &&
            typeof item.ownerId === "string" &&
            Array.isArray(item.threadIds) &&
            (item.ownerId === thread.id || item.threadIds.includes(thread.id)),
        )
        .map((item) => ({
          item,
          work: workDecision(item, threads),
          owner: threads.find((t) => t.id === item.ownerId),
        })),
    [items, threads, thread.id],
  );
  const withdrawn = [...drafts.items].filter(
    ([id, draft]) => draft.threadId === thread.id && !related.some((row) => row.item.id === id),
  );
  if (!related.length && !withdrawn.length && !error) return null;
  return (
    <div className="max-h-[30dvh] overflow-auto text-sm wrap-anywhere">
      {error && <p role="alert">Could not refresh PR feedback. {error}</p>}
      {withdrawn.map(([id, draft]) => (
        <div key={id}>
          <p role="alert">Feedback for {draft.editing.pr} is unavailable. Copy or discard your draft.</p>
          <Textarea readOnly aria-label="Unsent feedback" value={draft.text} />
          <Button disabled={draft.busy} onClick={() => drafts.set(id)}>
            Discard draft
          </Button>
        </div>
      ))}
      {related.map(({ item, work, owner }) => (
        <Feedback
          key={item.id}
          id={item.id}
          drafts={drafts}
          thread={thread}
          work={work}
          owner={owner}
          stale={!!error}
        />
      ))}
    </div>
  );
}

function Feedback({
  id,
  drafts,
  thread,
  work,
  owner,
  stale,
}: {
  id: string;
  drafts: FeedbackDrafts;
  thread: Thread;
  work: ReturnType<typeof workDecision>;
  owner?: Thread;
  stale: boolean;
}) {
  const api = useDecisionOwner();
  const draft = drafts.items.get(id);
  const editing = draft?.editing;
  const busy = !!draft?.busy;
  const update = (value?: Draft) => drafts.set(id, value);
  const { pr, worker, feedback } = work;

  const relevant = work.open && (thread.id === owner?.id || worker?.id === thread.id);
  const unavailable = !relevant || !owner || owner.settledAt != null || owner.snoozedUntil != null || stale;
  const changed = unavailable || JSON.stringify(editing) !== JSON.stringify(feedback);

  async function respond() {
    if (!draft || busy || !feedback || changed) return;
    update({ ...draft, busy: true });
    try {
      await api.respondDecision({ kind: "changes", target: feedback, text: draft.text });
      update();
    } catch (error) {
      update(draft);
      showError(error);
    }
  }

  if (!pr || (!relevant && !draft)) return null;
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
      {draft && editing ? (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p className="font-semibold">Request changes · {editing.pr}</p>
          {stale ? (
            <p role="alert">Draft retained. Waiting for an updated connection before sending.</p>
          ) : changed ? (
            <p role="alert">The assignment changed. Copy your draft and review the thread before trying again.</p>
          ) : (
            <p>To {worker?.title}</p>
          )}
          <p>This starts a private turn in the implementing thread. Nothing is posted to GitHub.</p>
          <Textarea
            aria-label="Private feedback"
            disabled={busy}
            value={draft.text}
            placeholder="What should change?"
            onChange={(e) => update({ ...draft, text: e.target.value })}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                update();
              }}
            >
              Cancel
            </Button>
            <Button size="sm" disabled={changed || busy || !draft.text.trim()} onClick={() => respond()}>
              Send privately
            </Button>
          </div>
        </div>
      ) : (
        <>
          {work.feedbackSent && <p>Private feedback sent for this revision.</p>}
          {pr && !work.feedbackSent && !feedback && (
            <p className="text-xs text-muted-foreground">
              Private feedback needs one idle implementing thread linked to an open revision.
            </p>
          )}
          {feedback && (
            <Button
              size="sm"
              variant="outline"
              disabled={unavailable || busy}
              onClick={() => update({ threadId: thread.id, editing: feedback, text: "" })}
            >
              Request changes
            </Button>
          )}
        </>
      )}
    </details>
  );
}
