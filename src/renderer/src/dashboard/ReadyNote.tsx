import { toast } from "sonner";
import { showError } from "../errors";
import { timeAgoPhrase } from "../time";
import type { ReadyNote as Note } from "@shared/dashboard";

/** Puts away what an agent wrote, and offers to bring it back. `done` says what happened. */
export async function putAway(id: string, done: string, revision?: number): Promise<void> {
  try {
    if (revision === undefined) await window.nimis.dismissDashboardItem(id);
    else await window.nimis.dismissDashboardItem(id, revision);
    toast(done, { action: { label: "Undo", onClick: () => void window.nimis.reopenDashboardItem(id).catch(showError) } });
  } catch (err) {
    showError(err);
  }
}

/** What an agent wrote about a PR that's ready, for one without a description. */
export function NoteLines({ note: { body: { changed, tested, lookClosely } } }: { note: Pick<Note, "body"> }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm select-text">
      {[["Changed", changed], ["Tested", tested], ["Look closely", lookClosely]].map(([label, text]) => text && (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="whitespace-pre-line wrap-anywhere">{text}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Why an agent says that a PR isn't ready, above its thread's report. */
export function ReadyNote({ note, pr }: { note: Note; pr: string }) {
  return (
    <div className="flex flex-col gap-2 px-3.5 py-3">
      <p className="text-sm whitespace-pre-line wrap-anywhere select-text"><span className="text-muted-foreground">Not ready</span> {note.body.notReady}</p>
      <p className="text-xs text-muted-foreground">Agent's note on {pr}, {timeAgoPhrase(note.updatedAt)}</p>
    </div>
  );
}
