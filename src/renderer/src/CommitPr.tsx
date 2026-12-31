import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { CommitPrDraft, Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { externalLinkProps, openExternalLink } from "@/externalLink";
import { changedSince, type CommitPrEdit, type CommitPrText, committedFirst, dropCommitMessage, forgetCommitPr, keepCommitPr, keepTyped, keptCommitPr, openCommitPr, sameText, submitCommitPr } from "./commitPrEdits";
import { errorText } from "./errors";
import { machineOf } from "./pairedApi";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the dialog's button does, from what the branch needs. */
export function commitPrAction(draft: Pick<CommitPrDraft, "uncommitted" | "pr">): string {
  if (draft.pr) return draft.uncommitted ? "Commit & push" : "Push";
  return draft.uncommitted ? "Commit, push & open PR" : "Push & open PR";
}

/**
 * Commit & PR (NimisApi.draftCommitPr, then commitAndPr): shows the commit message and PR the utility
 * model wrote for the thread's branch, to edit before anything is committed or pushed. A failed step
 * shows git's, the hook's or gh's output. Text the user edited is kept until it's used (see commitPrEdits.ts).
 */
export function CommitPrDialog({ thread, onClose }: { thread: Thread; onClose: () => void }) {
  const machine = machineOf(thread.id);
  const [draft, setDraft] = useState<CommitPrDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState<CommitPrEdit>({ commitMessage: "", title: "", body: "", asDraft: false, changes: null });
  const [running, setRunning] = useState(false);
  /** What the utility model wrote, or null when the text is what the user left last time. */
  const [written, setWritten] = useState<CommitPrText | null>(null);
  const [stale, setStale] = useState(false);
  const [writing, setWriting] = useState(false);
  /** The user's text that was written over, to put back for as long as the dialog is open. */
  const [replaced, setReplaced] = useState<CommitPrEdit | null>(null);
  const live = useRef(true);
  const [reopened] = useState(() => !!keptCommitPr(thread.id));

  const showWritten = (d: CommitPrDraft) => {
    const { commitMessage, title, body, changes } = d;
    setDraft(d);
    setText((old) => ({ commitMessage, title, body, changes, asDraft: old.asDraft }));
    setWritten({ commitMessage, title, body });
    setStale(false);
  };
  const showKept = (kept: CommitPrEdit, now: CommitPrDraft) => {
    setText(kept);
    setWritten(null);
    setStale(changedSince(kept, now));
  };

  useEffect(() => {
    live.current = true;
    let current = true;
    openCommitPr(thread.id).then(
      ({ draft: d, kept }) => {
        if (!current) return;
        if (!kept) return showWritten(d);
        setDraft(d);
        showKept(kept, d);
      },
      (err) => current && setError(errorText(err)),
    );
    return () => {
      current = false;
      live.current = false;
    };
  }, [thread.id]);

  const edit = (change: Partial<CommitPrEdit>) => {
    if (!draft) return;
    const next = { ...text, ...change };
    // The checkbox says nothing about whether the text still fits the files.
    if (!sameText(next, text)) next.changes = draft.changes;
    setText(next);
    keepTyped(thread.id, text, next, written, draft.note ? replaced : null);
  };

  const writeAgain = async () => {
    const kept = keptCommitPr(thread.id);
    setWriting(true);
    setError(null);
    try {
      const d = await window.nimis.draftCommitPr(thread.id);
      if (!live.current) return;
      showWritten(d);
      setReplaced(kept);
      // A stand-in isn't worth losing the user's text for: closing the dialog keeps that.
      if (!d.note) forgetCommitPr(thread.id);
    } catch (err) {
      if (live.current) setError(errorText(err));
    } finally {
      if (live.current) setWriting(false);
    }
  };

  const undo = () => {
    if (!draft || !replaced) return;
    const back = { ...replaced, asDraft: text.asDraft };
    keepCommitPr(thread.id, back, null);
    showKept(back, draft);
    setDraft({ ...draft, note: null });
    // What they've typed since can be undone to in turn.
    setReplaced(written && sameText(text, written) ? null : text);
  };

  const submit = async () => {
    if (!draft) return;
    setRunning(true);
    setError(null);
    try {
      const { pr } = await submitCommitPr(thread.id, text);
      toast.success(pr.created ? `Opened PR #${pr.number}` : `Pushed ${draft.branch} to PR #${pr.number}`, {
        action: { label: "Open", onClick: () => openExternalLink(pr.url) },
      });
      onClose();
    } catch (err) {
      // Says what got through first (a commit before a failed push, say); trying again picks up from there.
      const failure = errorText(err);
      setError(failure);
      if (committedFirst(failure)) {
        dropCommitMessage(thread.id, !!draft.pr, written);
        setDraft((old) => old && { ...old, uncommitted: 0, files: [] });
        setText((old) => ({ ...old, commitMessage: "" }));
        setWritten((old) => old && { ...old, commitMessage: "" });
      }
      window.nimis.draftCommitPr(thread.id, false).then(
        (now) => {
          setDraft((old) => old && { ...old, uncommitted: now.uncommitted, files: now.files, unpushed: now.unpushed, pr: now.pr, changes: now.changes });
          setStale((!written || !sameText(text, written)) && changedSince(text, now));
        },
        () => {},
      );
    } finally {
      setRunning(false);
    }
  };

  const busy = running || writing;
  const needsMessage = !!draft?.uncommitted;
  const opensPr = !!draft && !draft.pr;
  const hasText = needsMessage || opensPr;
  const ready = !!draft && !busy && (!needsMessage || !!text.commitMessage.trim()) && (!opensPr || !!text.title.trim());

  return (
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        <DialogTitle>{draft?.pr ? "Commit & push" : "Commit & PR"}</DialogTitle>
        <DialogDescription>
          {machine && `On ${machine}: `}
          {draft ? (
            <>
              <span className="font-mono">{draft.branch}</span> → <span className="font-mono">{draft.base}</span>
              {" · "}
              {[draft.uncommitted && `${plural(draft.uncommitted, "file")} to commit`, draft.unpushed && `${plural(draft.unpushed, "commit")} to push`]
                .filter(Boolean)
                .join(", ") || "Nothing new to push"}
              {draft.pr && (
                <>
                  {" · "}
                  <a className="underline" href={draft.pr.url} {...externalLinkProps(draft.pr.url)} rel="noreferrer">
                    PR #{draft.pr.number}
                  </a>
                </>
              )}
            </>
          ) : error ? (
            "Nothing was committed or pushed."
          ) : (
            reopened ? "Checking the branch…" : "Writing the commit message and PR…"
          )}
        </DialogDescription>
        {draft?.note && <p role="status" className="text-xs text-muted-foreground">{draft.note}</p>}
        {stale && hasText && <p role="status" className="text-xs text-muted-foreground">The files have changed since you wrote this.</p>}
        {draft && (
          <div className="flex min-h-0 flex-col gap-3">
            {needsMessage && (
              <details className="text-xs" open={draft.uncommitted <= 10}>
                <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">
                  {draft.uncommitted === 1 ? "The file" : `All ${draft.uncommitted} files`} that will be committed, untracked ones included
                </summary>
                <pre className="mt-1.5 max-h-32 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-xs whitespace-pre">
                  {draft.files.join("\n")}
                  {draft.uncommitted > draft.files.length && `\n… and ${draft.uncommitted - draft.files.length} more`}
                </pre>
              </details>
            )}
            {needsMessage && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="commit-message">Commit message</Label>
                <Textarea id="commit-message" className="max-h-40 font-mono text-xs" rows={4} value={text.commitMessage} onChange={(e) => edit({ commitMessage: e.target.value })} disabled={busy} />
              </div>
            )}
            {opensPr && (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pr-title">PR title</Label>
                  <Input id="pr-title" value={text.title} onChange={(e) => edit({ title: e.target.value })} disabled={busy} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pr-body">PR description</Label>
                  <Textarea id="pr-body" className="max-h-72 text-xs" rows={10} value={text.body} onChange={(e) => edit({ body: e.target.value })} disabled={busy} />
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox id="pr-draft" checked={text.asDraft} onCheckedChange={(v) => edit({ asDraft: v === true })} disabled={busy} />
                  <Label htmlFor="pr-draft" className="font-normal">
                    Open as a draft
                  </Label>
                </div>
              </>
            )}
          </div>
        )}
        {error && (
          <pre role="alert" className="max-h-60 overflow-auto rounded-md border border-destructive/40 bg-destructive/5 p-2 font-mono text-xs whitespace-pre-wrap text-destructive">
            {error}
          </pre>
        )}
        <DialogFooter>
          {draft && hasText && (replaced ? (
            <Button variant="ghost" className="sm:mr-auto" onClick={undo} disabled={busy}>
              Undo
            </Button>
          ) : !written && (
            <Button variant="ghost" className="sm:mr-auto" onClick={() => void writeAgain()} disabled={busy}>
              {writing ? "Writing…" : "Write again"}
            </Button>
          ))}
          <span role="status" className="sr-only">{writing ? "Writing…" : replaced && !busy ? "Written again" : ""}</span>
          <Button variant="outline" onClick={onClose} disabled={running}>
            {draft ? "Cancel" : "Close"}
          </Button>
          {draft && (
            <Button onClick={() => void submit()} disabled={!ready}>
              {running ? "Working…" : commitPrAction(draft)}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
