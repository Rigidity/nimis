// Carrying on with a Claude Code session started outside Nimis (NimisApi.importSession), from the new thread page.

import { useEffect, useRef, useState } from "react";
import { FileInput, GitBranch, HardDrive } from "lucide-react";
import { accountsOf, type ProviderAccount } from "@shared/accounts";
import type { ImportableSession, Project, Thread } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { folderName } from "./DiskCleanup";
import { errorText } from "./errors";
import { SettingWarning } from "./FormParts";
import { touchScreen } from "./narrow";
import { rankBy } from "./paletteSearch";
import { useReturnFocus } from "./returnFocus";
import { timeAgo } from "./time";

/** The most rows drawn at once. Older sessions are found by searching. */
const MAX_ROWS = 100;

type Props = {
  project: Project;
  disabled: boolean;
  accounts?: readonly ProviderAccount[];
  upsertThread: (response: Promise<Thread>) => Promise<Thread | null>;
  onImported: (thread: Thread) => void;
};

export function ImportSessionButton(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size="xs" className="self-center text-muted-foreground" disabled={props.disabled} onClick={() => setOpen(true)}>
        <FileInput /> Import a Claude Code session…
      </Button>
      {open && <ImportSessionDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function ImportSessionDialog({ project, accounts, upsertThread, onImported, onClose }: Props & { onClose: () => void }) {
  const [sessions, setSessions] = useState<ImportableSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [importing, setImporting] = useState<string | null>(null);
  const live = useRef(true);

  const load = () => window.nimis.listSessions(project.id).then((s) => live.current && setSessions(s));
  useEffect(() => {
    live.current = true;
    load().catch((err) => live.current && setError(errorText(err)));
    return () => {
      live.current = false;
    };
  }, [project.id]);

  const pick = async (session: ImportableSession) => {
    if (importing) return;
    setImporting(session.id);
    setError(null);
    try {
      const thread = await upsertThread(window.nimis.importSession(project.id, session.id));
      if (!live.current) return;
      onClose();
      if (thread) onImported(thread);
    } catch (err) {
      if (!live.current) return;
      setError(errorText(err));
      setImporting(null);
      // What it offered can be out of date.
      load().catch(() => {});
    }
  };

  const own = accountsOf("claude", accounts);
  return (
    <ImportSessionView projectName={project.name} account={own.length > 1 ? own[0].label : undefined} sessions={sessions} error={error} search={search} onSearch={setSearch} focusSearch={!touchScreen()}
      importing={importing} onPick={(s) => void pick(s)} onClose={onClose} />
  );
}

export function ImportSessionView({ projectName, account, sessions, error, search, onSearch, focusSearch, importing, onPick, onClose }: {
  projectName: string; /** The one it runs on, once there are several. */ account?: string; sessions: ImportableSession[] | null; error: string | null;
  search: string; onSearch: (search: string) => void; focusSearch: boolean; importing: string | null;
  onPick: (session: ImportableSession) => void; onClose: () => void;
}) {
  const returnFocus = useReturnFocus();
  const found = rankBy(sessions ?? [], search, (s) => ({ text: s.title, keywords: [s.branch ?? "", s.worktree ? s.folder : ""] }));
  return (
    <Dialog open onOpenChange={(open) => !open && !importing && onClose()}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-xl" {...returnFocus}>
        <DialogTitle>Import a Claude Code session</DialogTitle>
        <DialogDescription>
          Sessions started outside Nimis in {projectName} or one of its worktrees. The thread works in the same folder on a copy of the session, and the original stays as it is. Nothing runs until you send a message.{account && ` It runs on ${account}, whichever account is picked for new threads.`}
        </DialogDescription>
        {sessions?.some((s) => s.open) && (
          <p className="text-xs text-muted-foreground">You can import a session that's still open in a terminal. The two then carry on separately, but both change files in the same folder.</p>
        )}
        {error && <div role="alert" className="text-sm"><SettingWarning>{error}</SettingWarning></div>}
        {!sessions ? !error && <p role="status" className="py-6 text-center text-sm text-muted-foreground">Looking for sessions…</p>
          : sessions.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground">No sessions to import. Those that already have a thread aren't listed.</p>
          : (
            <Command shouldFilter={false} vimBindings={false} loop label="Sessions" className="h-auto rounded-md border">
              <CommandInput value={search} onValueChange={onSearch} placeholder="Search sessions…" autoFocus={focusSearch} disabled={!!importing} />
              <CommandList className="max-h-[min(400px,50vh)] p-1">
                {found.length === 0 && <p className="py-6 text-center text-sm">Nothing matches.</p>}
                {found.slice(0, MAX_ROWS).map((s) => (
                  <CommandItem key={s.id} value={s.id} disabled={!!s.blocked || !!importing} onSelect={() => onPick(s)} title={s.folder}>
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate">{s.title}</span>
                      {/* Why it can't be imported gets a line of its own on a phone, to leave room for the folder. */}
                      <span className="flex min-w-0 gap-x-1.5 text-xs text-muted-foreground max-sm:flex-col">
                        <span className="flex min-w-0 items-center gap-1.5 [&_svg]:size-3!">
                          {s.worktree ? <GitBranch /> : <HardDrive />}
                          <span className="truncate">{s.worktree ? s.branch ?? folderName(s.folder) : "Project folder"}</span>
                          <span className="shrink-0">· {timeAgo(s.updatedAt)}</span>
                        </span>
                        {s.blocked && <span className="sm:shrink-0"><span className="max-sm:hidden">· </span>{s.blocked}</span>}
                      </span>
                    </div>
                    {importing === s.id ? <span role="status" className="shrink-0 text-xs text-muted-foreground">Importing…</span>
                      : s.open && <Badge variant="outline">Open in a terminal</Badge>}
                  </CommandItem>
                ))}
              </CommandList>
              {found.length > MAX_ROWS && <p className="border-t px-3 py-2 text-xs text-muted-foreground">Showing {MAX_ROWS} of {found.length}. Search to find older ones.</p>}
            </Command>
          )}
      </DialogContent>
    </Dialog>
  );
}
