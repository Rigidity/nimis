import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { CommitPrDraft, Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "./errors";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the dialog's button does, from what the branch needs. */
export function commitPrAction(draft: Pick<CommitPrDraft, "uncommitted" | "pr">): string {
  if (draft.pr) return draft.uncommitted ? "Commit & push" : "Push";
  return draft.uncommitted ? "Commit, push & open PR" : "Push & open PR";
}

/**
 * Commit & PR (NimisApi.draftCommitPr, then commitAndPr): shows the commit message and PR the utility
 * model wrote for the thread's branch, to edit before anything is committed or pushed. A failed step
 * shows git's, the hook's or gh's output.
 */
export function CommitPrDialog({ thread, onClose }: { thread: Thread; onClose: () => void }) {
  const [draft, setDraft] = useState<CommitPrDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [asDraft, setAsDraft] = useState(false);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    let live = true;
    window.nimis.draftCommitPr(thread.id).then(
      (d) => {
        if (!live) return;
        setDraft(d);
        setMessage(d.commitMessage);
        setTitle(d.title);
        setBody(d.body);
      },
      (err) => live && setError(errorText(err)),
    );
    return () => {
      live = false;
    };
  }, [thread.id]);

  const submit = async () => {
    if (!draft) return;
    setRunning(true);
    setError(null);
    try {
      const result = await window.nimis.commitAndPr(thread.id, { commitMessage: message, title, body, draft: asDraft });
      const { pr } = result;
      toast.success(pr.created ? `Opened PR #${pr.number}` : `Pushed ${draft.branch} to PR #${pr.number}`, {
        action: { label: "Open", onClick: () => window.open(pr.url, "_blank", "noreferrer") },
      });
      onClose();
    } catch (err) {
      // Says what got through first (a commit before a failed push, say); trying again picks up from there.
      setError(errorText(err));
      window.nimis.draftCommitPr(thread.id, false).then(
        (now) => setDraft((old) => old && { ...old, uncommitted: now.uncommitted, files: now.files, unpushed: now.unpushed, pr: now.pr }),
        () => {},
      );
    } finally {
      setRunning(false);
    }
  };

  const needsMessage = !!draft?.uncommitted;
  const opensPr = !!draft && !draft.pr;
  const ready = !!draft && !running && (!needsMessage || !!message.trim()) && (!opensPr || !!title.trim());

  return (
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogTitle>{draft?.pr ? "Commit & push" : "Commit & PR"}</DialogTitle>
        <DialogDescription>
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
                  <a className="underline" href={draft.pr.url} target="_blank" rel="noreferrer">
                    PR #{draft.pr.number}
                  </a>
                </>
              )}
            </>
          ) : error ? (
            "Nothing was committed or pushed."
          ) : (
            "Writing the commit message and PR with the utility model…"
          )}
        </DialogDescription>
        {draft?.note && <p className="text-xs text-muted-foreground">{draft.note}</p>}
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
                <Textarea id="commit-message" className="max-h-40 font-mono text-xs" rows={4} value={message} onChange={(e) => setMessage(e.target.value)} disabled={running} />
              </div>
            )}
            {opensPr && (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pr-title">PR title</Label>
                  <Input id="pr-title" value={title} onChange={(e) => setTitle(e.target.value)} disabled={running} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pr-body">PR description</Label>
                  <Textarea id="pr-body" className="max-h-72 text-xs" rows={10} value={body} onChange={(e) => setBody(e.target.value)} disabled={running} />
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox id="pr-draft" checked={asDraft} onCheckedChange={(v) => setAsDraft(v === true)} disabled={running} />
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
