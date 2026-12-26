import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { showError } from "../errors";
import { timeAgoPhrase } from "../time";
import type { ReadyNote as Note } from "./notes";

/** Puts away what an agent wrote, and offers to bring it back. `done` says what happened. */
export async function putAway(id: string, done: string): Promise<void> {
  try {
    await window.nimis.dismissDashboardItem(id);
    toast(done, { action: { label: "Undo", onClick: () => void window.nimis.reopenDashboardItem(id).catch(showError) } });
  } catch (err) {
    showError(err);
  }
}

/** An agent's note on a PR, in full, above its thread's report. `pr` names the PR where its row doesn't. */
export function ReadyNote({ note, pr }: { note: Note; pr?: string }) {
  const { notReady } = note.body;
  return (
    <div className="flex flex-col gap-2 border-t px-3.5 py-3">
      <NoteLines body={note.body} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">Agent's note{pr && ` on ${pr}`}, {timeAgoPhrase(note.updatedAt)}</p>
        <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => void putAway(note.id, notReady ? "Note put away." : "Taken off the list.")}>
          {notReady ? "Put note away" : "Take off this list"}
        </Button>
      </div>
    </div>
  );
}

export function NoteLines({ body }: { body: Note["body"] }) {
  const { changed, tested, lookClosely, notReady } = body;
  const lines = notReady ? [["Not ready", notReady]] : [["Changed", changed], ["Tested", tested], ["Look closely", lookClosely]];
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm select-text">
      {lines.map(([label, text]) => text && (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="whitespace-pre-line wrap-anywhere">{text}</dd>
        </div>
      ))}
    </dl>
  );
}
