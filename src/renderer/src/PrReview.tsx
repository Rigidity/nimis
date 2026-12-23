// Reviewing and merging a linked PR on GitHub from the Changes panel. What's written here is posted
// for everyone who can see the PR, unlike the panel's comments for the thread, so it always says so.

import { GitMerge, GitPullRequest, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { MergeMethod, MergeOutcome, MergeRequest, PrMergeStatus, ReviewEvent } from "@shared/prActions";
import { shortCommit } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { count } from "./activity";
import type { DiffQuote } from "./diffQuotes";
import { errorText } from "./errors";
import type { ShownPr } from "./prThreads";
import { isEmpty, lineComment, notReady, PUSHED, reviewDrafts } from "./reviewDraft";

function useReviewDraft(threadId: string, ref: string) {
  const get = () => reviewDrafts.get(threadId, ref);
  return useSyncExternalStore(reviewDrafts.subscribe, get, get);
}

const openUrl = (url: string) => ({ action: { label: "Open", onClick: () => window.open(url, "_blank", "noreferrer") } });

/** Adds the selected lines to the review, or says why GitHub wouldn't take a comment there. */
export function CommentOnGitHub({ pr, selection, onAdded }: { pr: ShownPr; selection: DiffQuote[]; onAdded: () => void }) {
  const { draft, busy } = useReviewDraft(pr.threadId, pr.ref);
  const comment = lineComment(selection, pr.files, pr.viewed, draft);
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
  const { threadId, ref, viewed, discussion } = pr;
  const { draft, busy, error } = useReviewDraft(threadId, ref);
  const own = discussion.own === true;
  const problem = notReady(draft, viewed);
  const section = useRef<HTMLElement>(null);
  async function submit() {
    const posted = await reviewDrafts.post(threadId, ref, viewed, window.nimis.submitPrReview);
    // The reason is with the review, which may have been closed meanwhile.
    if (!posted && !section.current) toast.error(`Your review of ${ref} wasn’t posted. It’s still in Changes to try again.`);
    if (!posted) return;
    toast.success(posted.was === "already" ? "GitHub already had this review, so it wasn’t posted again" : `Posted your review on ${ref}`, openUrl(posted.url));
    if (section.current) onClose();
    onPosted();
  }
  function discard() {
    const putBack = reviewDrafts.discard(threadId, ref);
    const undo = () => {
      if (!putBack()) toast.error(`You’ve started another review of ${ref}, so the discarded one wasn’t put back.`);
    };
    toast(`Discarded your review of ${ref}`, { description: draft.tried.length ? "If an earlier try reached GitHub, it’s still there." : undefined, action: { label: "Undo", onClick: undo } });
  }
  return (
    <section ref={section} aria-label="Your review on GitHub" className="max-h-[50%] shrink-0 space-y-2 overflow-y-auto border-b border-l-2 border-l-info p-2">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-1.5 font-medium"><GitPullRequest className="size-3.5 shrink-0 text-info" /> Your review on GitHub</h3>
          <p className="text-muted-foreground">Posted to {ref} from your GitHub account, for everyone who can see the PR. Nothing is posted until you submit.</p>
        </div>
        <Button size="xs" variant="ghost" onClick={onClose}>Hide</Button>
      </div>
      {draft.head !== null && draft.head !== viewed && draft.event !== "approve" && <p className="text-warning">New commits were pushed since you wrote these comments. They’ll go on {shortCommit(draft.head)}, the commit you wrote them on, and GitHub may show them as outdated. If that commit is gone from the PR, such as after a rebase, GitHub may refuse them.</p>}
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
          {c.unchecked && <p className="text-muted-foreground">GitHub doesn’t show this file’s diff, so it may refuse a comment here, and the review with it.</p>}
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
            <input type="radio" name={`verdict ${threadId} ${ref}`} checked={draft.event === event && (event !== "approve" || draft.approves === viewed)} disabled={(own && event !== "comment") || (event === "approve" && viewed === null)} onChange={() => reviewDrafts.edit(threadId, ref, { event, approves: event === "approve" ? viewed : null })} /> {label}
          </label>
        ))}
        {own && <span className="text-muted-foreground">You opened this PR, so you can only comment.</span>}
      </fieldset>
      {draft.found !== null ? (
        <p role="alert" className="text-warning">
          GitHub already has <a className="underline" href={draft.found} target="_blank" rel="noreferrer">this review from an earlier try</a>, without what you’ve changed since, or with a verdict that no longer counts. Submitting now adds another review, so first remove from this one what’s already there.
        </p>
      ) : !error && !busy && draft.tried.length > 0 && <p className="text-muted-foreground">Submitting first checks whether an earlier try reached GitHub, so it isn’t posted twice.</p>}
      {error && <p role="alert" className="wrap-anywhere text-destructive">Your review is still here to try again. {error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-muted-foreground">{problem ?? (draft.comments.length > 0 ? count(draft.comments.length, "line comment") : "")}</span>
        {!isEmpty(draft) && <Button size="sm" variant="ghost" disabled={busy} onClick={discard}>Discard review</Button>}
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
  const { draft, busy } = useReviewDraft(pr.threadId, pr.ref);
  /** The commit on show when the dialog was opened, which is the only one it merges. */
  const [merging, setMerging] = useState<string | null>(null);
  const { state, auto } = pr.discussion;
  const open = state === "open" || state === "draft";
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pb-3">
      <Button size="xs" variant="outline" aria-expanded={reviewing} onClick={onReview}>
        <GitPullRequest /> Review on GitHub{draft.comments.length > 0 && ` (${draft.comments.length})`}{!busy && (draft.tried.length > 0 || draft.found !== null) && " · not finished"}
      </Button>
      {open && (
        <Button size="xs" variant="outline" disabled={pr.viewed === null} title={pr.viewed === null ? PUSHED : undefined} onClick={() => setMerging(pr.viewed)}>
          <GitMerge /> Merge…
        </Button>
      )}
      {open && auto && <span className="text-info">{AUTO_LABEL[auto]}</span>}
      {merging !== null && <MergeDialog pr={pr} viewed={merging} onChanged={onChanged} onClose={() => setMerging(null)} />}
    </div>
  );
}

/** Asks before merging, with what GitHub says about it right now. `viewed` is the commit it was opened for. */
function MergeDialog({ pr: { threadId, ref, discussion }, viewed, onChanged, onClose }: { pr: ShownPr; viewed: string; onChanged: () => void; onClose: () => void }) {
  const [status, setStatus] = useState<PrMergeStatus>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** Something is being changed, so it stays open to say how that went. */
  const [sending, setSending] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const load = useCallback(() => window.nimis.prMergeStatus(threadId, ref).then(setStatus), [threadId, ref]);
  const run = useCallback(async (act: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    await act().catch((e) => setError(errorText(e)));
    setBusy(false);
  }, []);
  useEffect(() => void run(load), [run, load]);
  const change = (act: () => Promise<string>) => run(async () => {
    setSending(true);
    try {
      toast.success(await act());
    } catch (e) {
      // The panel, and this with it, may have been closed meanwhile.
      if (!content.current) toast.error(`${ref}: ${errorText(e)}`);
      setSending(false);
      // What held it back may have changed since the dialog opened.
      await load().catch(() => {});
      throw e;
    }
    onChanged();
    onClose();
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent ref={content}>
        <DialogTitle>Merge {ref}?</DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {discussion.title} · commit <span className="font-mono">{shortCommit(viewed)}</span>{status && <> into <span className="font-mono">{status.base}</span></>}
        </DialogDescription>
        <MergePrompt
          {...{ status, viewed, busy, sending, error, onClose }}
          onMerge={(request) => void change(async () => `${OUTCOME[await window.nimis.mergePr(threadId, ref, request)]} ${ref}`)}
          onStop={() => void change(async () => { await window.nimis.stopPrAutoMerge(threadId, ref); return `Auto-merge is off for ${ref}`; })}
          onAgain={() => void run(load)}
          onRefresh={() => { onChanged(); onClose(); }}
        />
      </DialogContent>
    </Dialog>
  );
}

/** What the merge dialog says and offers, given where the PR stands. */
export function MergePrompt({ status, viewed, busy, sending, error, onMerge, onStop, onAgain, onRefresh, onClose }: {
  status: PrMergeStatus | undefined;
  viewed: string;
  busy: boolean;
  sending: boolean;
  error: string;
  onMerge: (request: MergeRequest) => void;
  onStop: () => void;
  onAgain: () => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const [picked, pick] = useState<MergeMethod>();
  const method = picked ?? status?.methods[0] ?? "merge";
  const pushed = !!status && status.head !== viewed;
  const canMerge = !!status && !pushed && status.blocked === null;
  const canAuto = !!status && !pushed && !status.auto && status.autoBlocked === null;
  const merge = (auto: boolean) => status && onMerge({ head: viewed, base: status.base, method, auto });
  return (
    <>
      {!status && busy && <p className="text-sm text-muted-foreground">Asking GitHub whether it can merge…</p>}
      {pushed ? (
        <p className="text-sm text-warning">New commits were pushed to this PR, so {shortCommit(viewed)} is no longer its latest. Refresh to see them before merging.</p>
      ) : status && (
        <div className="space-y-3 text-sm">
          {status.blocked && <p className="wrap-anywhere"><strong className="font-medium">It can’t merge right now.</strong> {status.blocked}</p>}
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
            : status.blocked && status.autoBlocked !== status.blocked && <p className="wrap-anywhere text-muted-foreground">{status.autoBlocked}</p>}
        </div>
      )}
      {error && !pushed && <p role="alert" className="text-sm wrap-anywhere text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="outline" disabled={sending} onClick={onClose}>Cancel</Button>
        {pushed ? <Button disabled={busy} onClick={onRefresh}>Refresh the PR</Button>
          : !canMerge && !canAuto && <Button variant="outline" disabled={busy} onClick={onAgain}>{busy && <Loader2 className="animate-spin" />} Check again</Button>}
        {!pushed && status?.auto === "auto-merge" && <Button variant="outline" disabled={busy} onClick={onStop}>Turn off auto-merge</Button>}
        {canAuto && <Button disabled={busy} onClick={() => merge(true)}>{status.queue ? "Merge through the queue" : "Turn on auto-merge"}</Button>}
        {canMerge && <Button disabled={busy} onClick={() => merge(false)}>{busy && <Loader2 className="animate-spin" />} Merge into {status.base}</Button>}
      </DialogFooter>
    </>
  );
}
