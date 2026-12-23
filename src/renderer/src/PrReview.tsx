// Reviewing and merging a linked PR on GitHub from the Changes panel. What's written here is posted
// for everyone who can see the PR, unlike the panel's comments for the thread, so it always says so.

import { GitMerge, GitPullRequest, Loader2 } from "lucide-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { type MergeMethod, type MergeOutcome, type PrMergeStatus, type ReviewEvent, shortCommit } from "@shared/prActions";
import type { PrDiscussion } from "@shared/prDiscussion";
import type { FileChange } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { count } from "./activity";
import type { DiffQuote } from "./diffQuotes";
import { errorText } from "./errors";
import { lineComment, notReady, reviewDrafts } from "./reviewDraft";

/** The PR on show, and the commit its files and comments are both of; null after a push, until it's refreshed. */
export interface ShownPr {
  threadId: string;
  ref: string;
  viewed: string | null;
  files: FileChange[];
  discussion: PrDiscussion;
}

function useReviewDraft(threadId: string, ref: string) {
  const get = () => reviewDrafts.get(threadId, ref);
  return useSyncExternalStore(reviewDrafts.subscribe, get, get);
}

const openUrl = (url: string | null) => (url ? { action: { label: "Open", onClick: () => window.open(url, "_blank", "noreferrer") } } : undefined);

/** Adds the selected lines to the review, or says why GitHub wouldn't take a comment there. */
export function CommentOnGitHub({ pr, selection, onAdded }: { pr: ShownPr; selection: DiffQuote[]; onAdded: () => void }) {
  const { draft, busy } = useReviewDraft(pr.threadId, pr.ref);
  const comment = pr.viewed === null ? "New commits were pushed to this PR. Refresh first." : lineComment(selection, pr.files, pr.viewed, draft);
  const problem = typeof comment === "string" ? comment : null;
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={busy || problem !== null}
        onClick={() => {
          if (typeof comment === "string" || pr.viewed === null) return;
          reviewDrafts.add(pr.threadId, pr.ref, pr.viewed, comment);
          onAdded();
        }}
      >
        <GitPullRequest /> Comment on GitHub
      </Button>
      {problem && <p className="order-last w-full text-muted-foreground">Can’t comment on GitHub here: {problem}</p>}
    </>
  );
}

const EVENTS: { event: ReviewEvent; label: string; submit: string }[] = [
  { event: "comment", label: "Comment", submit: "Post comments on GitHub" },
  { event: "approve", label: "Approve", submit: "Approve on GitHub" },
  { event: "request-changes", label: "Request changes", submit: "Request changes on GitHub" },
];

/** The review being written: its verdict, summary and line comments, posted together. */
export function ReviewComposer({ pr, onPosted, onClose }: { pr: ShownPr; onPosted: () => void; onClose: () => void }) {
  const { threadId, ref, discussion } = pr;
  const { draft, busy, error } = useReviewDraft(threadId, ref);
  const own = discussion.own === true;
  const viewed = pr.viewed;
  const older = draft.head !== null && draft.head !== (viewed ?? discussion.head);
  // Comments already written can still go on the commit they're for.
  const problem = viewed === null && (draft.head === null || draft.event === "approve") ? "New commits were pushed to this PR. Refresh to see them first." : notReady(draft, viewed ?? discussion.head, own);
  async function submit() {
    const posted = await reviewDrafts.post(threadId, ref, viewed ?? discussion.head, (review) => window.nimis.submitPrReview(threadId, ref, review));
    if (!posted) return;
    toast.success(posted.already ? "GitHub already had this review, so it wasn’t posted again" : `Posted your review on ${ref}`, openUrl(posted.url));
    onClose();
    onPosted();
  }
  return (
    <section aria-label="Your review on GitHub" className="max-h-[50%] shrink-0 space-y-2 overflow-y-auto border-b border-l-2 border-l-info p-2">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-1.5 font-medium"><GitPullRequest className="size-3.5 shrink-0 text-info" /> Your review on GitHub</h3>
          <p className="text-muted-foreground">Posted to {ref} from your GitHub account, for everyone who can see the PR. Nothing is posted until you submit.</p>
        </div>
        <Button size="xs" variant="ghost" onClick={onClose}>Hide</Button>
      </div>
      {older && <p className="text-warning">New commits were pushed since you wrote these comments. They’ll go on {shortCommit(draft.head!)}, the commit you wrote them on, and GitHub may show them as outdated.</p>}
      {draft.comments.map((c, i) => (
        <div key={i} className="space-y-1">
          <div className="flex items-start gap-2">
            <details className="min-w-0 flex-1">
              <summary className="cursor-pointer font-mono wrap-anywhere">{c.label}</summary>
              <pre className="mt-1 max-h-40 overflow-auto rounded bg-muted p-2 font-mono">{c.code}</pre>
            </details>
            <Button size="xs" variant="ghost" disabled={busy} aria-label={`Discard the comment on ${c.label}`} onClick={() => reviewDrafts.edit(threadId, ref, { comments: draft.comments.filter((x) => x !== c) })}>
              Discard
            </Button>
          </div>
          <textarea
            aria-label={`Comment on ${c.label} for GitHub`}
            className="w-full rounded border bg-background p-2"
            rows={2}
            placeholder="Comment for GitHub"
            autoFocus={!c.body && i === draft.comments.length - 1}
            disabled={busy}
            value={c.body}
            onChange={(e) => reviewDrafts.edit(threadId, ref, { comments: draft.comments.map((x) => (x === c ? { ...c, body: e.target.value } : x)) })}
          />
        </div>
      ))}
      <textarea
        aria-label="Review summary for GitHub"
        className="w-full rounded border bg-background p-2"
        rows={2}
        placeholder={draft.event === "request-changes" ? "What should change" : "Summary (optional with line comments or an approval)"}
        disabled={busy}
        value={draft.body}
        onChange={(e) => reviewDrafts.edit(threadId, ref, { body: e.target.value })}
      />
      <fieldset disabled={busy} className="flex flex-wrap gap-x-4 gap-y-1">
        <legend className="sr-only">Verdict</legend>
        {EVENTS.map(({ event, label }) => (
          <label key={event} className="flex items-center gap-1 has-disabled:text-muted-foreground">
            <input type="radio" name={`verdict ${threadId} ${ref}`} checked={draft.event === event} disabled={own && event !== "comment"} onChange={() => reviewDrafts.edit(threadId, ref, { event })} /> {label}
          </label>
        ))}
        {own && <span className="text-muted-foreground">You opened this PR, so you can only comment.</span>}
      </fieldset>
      {error && <p role="alert" className="wrap-anywhere text-destructive">Your review is still here to try again. {error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-muted-foreground">{problem ?? (draft.comments.length > 0 ? count(draft.comments.length, "line comment") : "")}</span>
        <Button size="sm" disabled={busy || problem !== null} onClick={() => void submit()}>
          {busy && <Loader2 className="animate-spin" />}
          {busy ? "Posting…" : EVENTS.find((e) => e.event === draft.event)!.submit}
        </Button>
      </div>
    </section>
  );
}

const METHOD: Record<MergeMethod, string> = { merge: "Create a merge commit", squash: "Squash into one commit", rebase: "Rebase the commits" };
const AUTO_LABEL = { "auto-merge": "Auto-merge is on", queued: "In the merge queue" };
const OUTCOME: Record<MergeOutcome, string> = { merged: "Merged", "auto-merge": "Auto-merge is on for", queued: "Merging through the queue:" };

/** The PR's buttons for GitHub, in its summary above the files. */
export function PrActionButtons({ pr, reviewing, onReview, onChanged }: { pr: ShownPr; reviewing: boolean; onReview: () => void; onChanged: () => void }) {
  const { draft } = useReviewDraft(pr.threadId, pr.ref);
  const [merging, setMerging] = useState(false);
  const { state, auto } = pr.discussion;
  const open = state === "open" || state === "draft";
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pb-3">
      <Button size="xs" variant="outline" aria-expanded={reviewing} onClick={onReview}>
        <GitPullRequest /> Review on GitHub{draft.comments.length > 0 && ` (${draft.comments.length})`}
      </Button>
      {open && (
        <Button size="xs" variant="outline" disabled={pr.viewed === null} title={pr.viewed === null ? "New commits were pushed. Refresh to see them first." : undefined} onClick={() => setMerging(true)}>
          <GitMerge /> Merge…
        </Button>
      )}
      {open && auto && <span className="text-info">{AUTO_LABEL[auto]}</span>}
      {merging && pr.viewed !== null && <MergeDialog threadId={pr.threadId} prRef={pr.ref} viewed={pr.viewed} onChanged={onChanged} onClose={() => setMerging(false)} />}
    </div>
  );
}

/** Asks before merging, with what GitHub says about it right now. */
function MergeDialog({ threadId, prRef, viewed, onChanged, onClose }: { threadId: string; prRef: string; viewed: string; onChanged: () => void; onClose: () => void }) {
  const [status, setStatus] = useState<PrMergeStatus>();
  const [error, setError] = useState("");
  const [picked, pick] = useState<MergeMethod>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => window.nimis.prMergeStatus(threadId, prRef).then(setStatus), [threadId, prRef]);
  useEffect(() => {
    load().catch((e) => setError(errorText(e)));
  }, [load]);
  const method = picked ?? status?.method ?? "merge";
  const pushed = !!status && status.head !== viewed;
  async function run(act: () => Promise<string>) {
    setBusy(true);
    setError("");
    try {
      toast.success(await act());
      onChanged();
      onClose();
    } catch (e) {
      setError(errorText(e));
      // What held it back may have changed since the dialog opened.
      await load().catch(() => {});
      setBusy(false);
    }
  }
  const merge = (auto: boolean) => run(async () => `${OUTCOME[await window.nimis.mergePr(threadId, prRef, { head: viewed, method, auto })]} ${prRef}`);
  const canMerge = status && !pushed && status.blocked === null;
  const canAuto = status && !pushed && status.autoBlocked === null;
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogTitle>Merge {prRef}?</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {status ? <>{status.title} · commit <span className="font-mono">{shortCommit(viewed)}</span> into <span className="font-mono">{status.base}</span></> : "Asking GitHub whether it can merge…"}
        </DialogDescription>
        {status && (
          <div className="space-y-3 text-sm">
            {pushed ? (
              <p className="text-warning">New commits were pushed: the PR is now at {shortCommit(status.head)}. Close this and refresh to see them before merging.</p>
            ) : (
              <>
                {status.blocked && <p className="wrap-anywhere"><strong className="font-medium">It can’t merge now.</strong> {status.blocked}</p>}
                {status.warnings.map((w) => <p key={w} className="wrap-anywhere text-warning">{w}</p>)}
                {!status.queue && (canMerge || canAuto) && status.methods.length > 1 && (
                  <label className="flex items-center gap-2">
                    How
                    <select className="min-w-0 flex-1 rounded bg-muted p-1.5" disabled={busy} value={method} onChange={(e) => pick(e.target.value as MergeMethod)}>
                      {status.methods.map((m) => <option key={m} value={m}>{METHOD[m]}</option>)}
                    </select>
                  </label>
                )}
                {status.auto ? <p>{status.auto === "queued" ? "It’s in the merge queue." : "Auto-merge is on: GitHub merges it once its requirements are met."}</p>
                  : canAuto ? <p className="text-muted-foreground">{status.queue ? "GitHub adds it to the merge queue once its requirements are met." : "With auto-merge, GitHub merges it once its requirements are met."} That can include commits pushed after {shortCommit(viewed)}.</p>
                  : status.blocked && status.autoBlocked && status.autoBlocked !== status.blocked && <p className="wrap-anywhere text-muted-foreground">{status.autoBlocked}</p>}
              </>
            )}
          </div>
        )}
        {error && <p role="alert" className="text-sm wrap-anywhere text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          {status?.auto === "auto-merge" && <Button variant="outline" disabled={busy} onClick={() => void run(async () => { await window.nimis.stopPrAutoMerge(threadId, prRef); return `Auto-merge is off for ${prRef}`; })}>Turn off auto-merge</Button>}
          {canAuto && <Button disabled={busy} onClick={() => void merge(true)}>{status.queue ? "Merge through the queue" : "Turn on auto-merge"}</Button>}
          {canMerge && <Button disabled={busy} onClick={() => void merge(false)}>{busy && <Loader2 className="animate-spin" />} Merge into {status.base}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
