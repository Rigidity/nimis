// Rolling a thread back to an earlier turn: what the confirmation says it will do, and the timeline's
// row where it happened, with Undo.

import { CircleStop, Undo2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { providerLabel } from "@shared/providers";
import type { FileChange, RollbackPreview, Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { count } from "./activity";
import { ChangeCounts } from "./ChangeCounts";
import { errorText } from "./errors";
import { SettingWarning } from "./FormParts";
import { useThreadQueue } from "./state";
import { Timestamp } from "./Timestamp";
import type { Item } from "./timelineItems";

/** Asks before NimisApi.rollBack, showing what it would do. `undo`: `seq` is a rollback to undo. */
export function RollBackDialog({ thread, seq, undo, onClose }: { thread: Thread; seq: number; undo: boolean; onClose: () => void }) {
  const [preview, setPreview] = useState<RollbackPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [attempts, setAttempts] = useState(0);

  // Again when the thread starts or stops working, since that decides whether it can be done, and after a
  // try that failed, perhaps since files changed. Not on every update: reading the folder takes git a moment.
  useEffect(() => {
    let live = true;
    window.nimis.previewRollback(thread.id, seq).then(
      (p) => {
        if (!live) return;
        setPreview(p);
      },
      (err) => live && setError(errorText(err)),
    );
    return () => {
      live = false;
    };
  }, [thread.id, thread.status, seq, attempts]);

  const submit = async () => {
    if (!preview || preview.blocked !== null) return;
    setWorking(true);
    setError(null);
    try {
      await window.nimis.rollBack(thread.id, seq, preview.state);
      onClose();
    } catch (err) {
      setError(errorText(err));
      setPreview(null);
      setAttempts((n) => n + 1);
      setWorking(false);
    }
  };

  return (
    <RollBackView undo={undo} local={thread.workspace === "local"} preview={preview} ports={thread.listeningPorts ?? []} queued={useThreadQueue(thread.id)?.items.length ?? 0}
      error={error} working={working} onSubmit={() => void submit()} onClose={onClose} />
  );
}

const VERBS: Record<FileChange["status"], string> = { added: "Bring back", deleted: "Delete", modified: "Change back", renamed: "Rename back" };
const total = (files: FileChange[], key: "added" | "removed") => files.reduce((sum, f) => sum + (f[key] ?? 0), 0);

export function RollBackView({ undo, local, preview, ports, queued, error, working, onSubmit, onClose }: {
  undo: boolean; local: boolean; preview: RollbackPreview | null; ports: number[]; queued: number;
  error: string | null; working: boolean; onSubmit: () => void; onClose: () => void;
}) {
  const problem = error ?? (working ? null : preview?.blocked);
  const ready = preview?.blocked === null ? preview : null;
  const action = undo ? "Undo rollback" : "Roll back";
  return (
    <Dialog open onOpenChange={(open) => !open && !working && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogTitle>{undo ? "Undo the rollback" : "Roll back to this reply"}</DialogTitle>
        <DialogDescription>
          {undo
            ? "Puts the files and the conversation back to how they were just before the rollback."
            : `Puts the files in ${local ? "the project folder" : "this thread's worktree"} and the conversation back to how they were after this reply. Later turns stay in the timeline, marked as undone. You can undo this until the thread's next turn.`}
        </DialogDescription>
        {!preview && <p className="text-sm text-muted-foreground">Checking the files…</p>}
        {ready && (
          <div className="flex min-w-0 flex-col gap-3 text-sm">
            <Files files={ready.files} between={ready.between} />
            <ul className="flex list-disc flex-col gap-1.5 pl-4 marker:text-muted-foreground">
              {ready.commits.length > 0 && (
                <li>
                  {count(ready.commits.length, "commit")} made since {ready.commits.length === 1 ? "stays" : "stay"} on the branch. The files undo {ready.commits.length === 1 ? "it" : "them"} as uncommitted changes.
                  <Names names={ready.commits} />
                </li>
              )}
              {ready.staged && <li>Staged changes are unstaged.</li>}
              {ready.returnsTo && <li>The thread goes back to {providerLabel(ready.returnsTo.provider)}, which ran that turn.</li>}
              {queued > 0 && <li>{count(queued, "queued message")} {queued === 1 ? "waits" : "wait"} until you resume the queue.</li>}
              {ports.length > 0 && <li>Stops what this session is running on {ports.length === 1 ? "port" : "ports"} {ports.join(", ")}.</li>}
              <li>Pushes, PRs and anything else outside the folder aren’t undone.</li>
            </ul>
            {ready.left.length > 0 && (
              <SettingWarning>
                {count(ready.left.length, "file")} can’t be put back and {ready.left.length === 1 ? "stays as it is" : "stay as they are"}:
                <Names names={ready.left} mono />
              </SettingWarning>
            )}
            <p className="text-xs text-muted-foreground">Ignored files, files over 10 MB, submodules and files that Git filters alter are never changed. Changes in ignored files aren’t listed.</p>
          </div>
        )}
        {problem && <div role="alert" className="text-sm"><SettingWarning>{problem}</SettingWarning></div>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={working}>Cancel</Button>
          <Button onClick={onSubmit} disabled={!ready || working}>{working ? (undo ? "Undoing…" : "Rolling back…") : action}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Files({ files, between }: { files: FileChange[]; between: string[] }) {
  const outside = new Set(between);
  if (!files.length) return <p>The files are already as they were. Only the conversation goes back.</p>;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center gap-2">
        {count(files.length, "file")} {files.length === 1 ? "changes" : "change"} <ChangeCounts totals={{ added: total(files, "added"), removed: total(files, "removed") }} className="text-xs" />
      </div>
      <ul className="max-h-40 overflow-y-auto rounded-md border px-2 py-1 text-xs">
        {files.map((f) => (
          <li key={f.path} className="flex min-w-0 items-baseline gap-2 py-0.5">
            <span className="w-24 shrink-0 text-muted-foreground">{VERBS[f.status]}</span>
            <span className="min-w-0 truncate font-mono" title={f.path}>{f.path}</span>
            {outside.has(f.path) && <span className="ml-auto shrink-0 text-warning">Edited outside a turn</span>}
          </li>
        ))}
      </ul>
      {between.length > 0 && (
        <SettingWarning>
          {count(between.length, "file")} also changed outside this thread’s turns, probably by you. {between.length === 1 ? "That edit is" : "Those edits are"} undone too.
        </SettingWarning>
      )}
    </div>
  );
}

/** The first few names, and how many more there are. */
function Names({ names, mono = false }: { names: string[]; mono?: boolean }) {
  const shown = names.slice(0, 5);
  return (
    <span className={`block text-xs break-all text-muted-foreground ${mono ? "font-mono" : ""}`}>
      {shown.map((name, i) => <span key={i} className="block">{name}</span>)}
      {names.length > shown.length && <span className="block font-sans">and {names.length - shown.length} more</span>}
    </span>
  );
}

/** Where the thread was rolled back. `link` opens what that changed. */
export function RolledBackRow({ item, link, onUndo }: { item: Extract<Item, { kind: "rolled-back" }>; link: ReactNode; onUndo: (() => void) | undefined }) {
  const undo = onUndo && <Button variant="ghost" size="xs" onClick={onUndo}><Undo2 /> Undo</Button>;
  if (item.cutShort) {
    return (
      <div className="flex flex-col items-start gap-1">
        <div role="alert" className="flex items-start gap-2 text-sm text-destructive">
          <CircleStop className="mt-0.5 size-3.5 shrink-0" /> <span>{item.cutShort}{onUndo && " Undo puts the files back."}</span>
        </div>
        <div className="flex items-center gap-1">{undo}{link}<Timestamp at={item.at} /></div>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 text-xs text-muted-foreground">
      <div className="h-px flex-1 bg-border" />
      <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">
        <Undo2 className="size-3.25 shrink-0" />
        <span className="max-w-80 truncate">{item.undo ? "Rollback undone" : item.prompt ? `Rolled back to after “${item.prompt}”` : "Rolled back"}</span>
        {item.provider && <span>· Back on {providerLabel(item.provider)}</span>}
        <Timestamp at={item.at} className="text-xs text-inherit" />
        {link}
        {undo}
      </span>
      <div className="h-px flex-1 bg-border" />
    </div>
  );
}
