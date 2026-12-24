import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { BeadSetup, BeadSync, Project } from "@shared/types";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { errorText } from "./errors";

export function BeadSetupPanel({ project, browse }: { project: Project; browse: () => void }) {
  const [status, setStatus] = useState<BeadSetup>();
  const [sync, setSync] = useState<BeadSync>();
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState<"setup" | "shared" | "restore" | "sync">();
  const [refresh, reload] = useState(0);
  const writable = project.beads === "write";

  useEffect(() => {
    let active = true;
    setStatus(undefined);
    setSync(undefined);
    setProblem("");
    setConfirm(undefined);
    async function check() {
      try {
        const value = await window.nimis.beadSetup(project.id);
        if (!active) return;
        setStatus(value);
        if (value.cli && value.state === "initialized" && writable) {
          const remote = await window.nimis.beadSyncStatus(project.id);
          if (active) setSync(remote);
        }
      } catch (err) {
        if (active) setProblem(errorText(err));
      }
    }
    void check();
    return () => { active = false; };
  }, [project.id, writable, refresh]);

  async function apply() {
    setError("");
    setNotice("");
    try {
      if ((confirm === "setup" || confirm === "shared") && status?.state === "available") {
        setBusy("Setting up Beads…");
        await window.nimis.initializeBeads(project.id, { mode: confirm === "shared" ? confirm : undefined, confirmed: true, checkout: status.checkout, prefix: status.prefix });
        setNotice(confirm === "shared" ? "Review and commit the generated files before sharing. Sync separately to publish tasks." : "Local setup complete.");
      } else if (confirm === "restore" && status?.state === "clone") {
        setBusy("Restoring Beads…");
        await window.nimis.initializeBeads(project.id, { ...status, mode: "restore", confirmed: true });
        setNotice("Restored Beads from origin.");
      } else if (confirm === "sync" && writable && sync) {
        setBusy("Syncing tasks…");
        await window.nimis.syncBeads(project.id, { ...sync, confirmed: true });
        setNotice("Tasks synced with " + sync.destination + " at " + new Date().toLocaleTimeString());
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy("");
      reload(n => n + 1);
    }
  }

  const heading = !status ? problem ? "Setup unavailable" : "Checking setup…" :
    !status.cli ? "Beads CLI missing" : status.state === "initialized" ? "Beads initialized" :
    status.state === "clone" ? "Shared Beads project" : status.state === "available" ? "Not initialized" : status.state === "initializing" ? "Setting up Beads…" : "Check this checkout";
  return <div className="mt-3 space-y-2 rounded-lg bg-muted/50 p-3 text-xs wrap-anywhere">
    <div className="flex items-center justify-between gap-2">
      <strong role="status">{busy || heading}</strong>
      <Button size="icon-xs" variant="ghost" disabled={!!busy} aria-label="Check Beads setup" onClick={() => {
        setNotice(""); setError(""); reload(n => n + 1);
      }}><RefreshCw /></Button>
    </div>
    {status && !status.cli && <p>Install Beads on this computer with <code>brew install beads</code>. Make sure bd is on Nimis’s PATH, then check again.</p>}
    {status?.state === "unsupported" && <p>{status.reason}</p>}
    {status?.state === "available" && status.cli && <>
      <p>Start with a local task database. You can connect it to your Git remote later.</p>
      <Button size="sm" disabled={!!busy} onClick={() => setConfirm("setup")}>Set up Beads</Button>{" "}
      <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setConfirm("shared")}>Set up for a team</Button>
    </>}
    {status?.state === "clone" && status.cli && <>
      <p>Restore the missing local database from Git origin. Exported issues can be out of date.</p>
      <Button size="sm" disabled={!!busy} onClick={() => setConfirm("restore")}>Restore Beads</Button>
    </>}
    {status?.state === "initialized" && status.cli && <>
      {project.beads && project.beads !== "off" ?
        <Button variant="outline" size="sm" onClick={browse}>Browse tasks</Button> :
        <p>Choose an access level above and save changes to enable Beads.</p>}
      {!writable ? <p>Optional sync requires saved Read and write access.</p> :
        sync ? <div className="space-y-2 border-t pt-3">
          <p className="font-medium">{sync.connected ? "Connected to origin · Manual sync" : "Local tasks · Sync is off"}</p>
          <p>{sync.connected ? "Exchange changes with " : "Optionally share task history with "}<span className="font-mono">{sync.destination}</span></p>
          <Button variant="outline" size="sm" disabled={!!busy} onClick={() => setConfirm("sync")}>{sync.connected ? "Sync now" : "Turn on sync"}</Button>
        </div> : !problem && <p>Checking sync settings…</p>}
    </>}
    {problem && <p className="text-warning">{problem}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {notice && <p role="status" className="text-success">{notice}</p>}
    <AlertDialog open={!!confirm} onOpenChange={open => { if (!open) setConfirm(undefined); }}>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto wrap-anywhere">
        <AlertDialogHeader>
          <AlertDialogTitle>{confirm === "restore" ? "Restore Beads from origin?" : confirm !== "sync" ? "Set up Beads in " + project.name + "?" : "Share task history with origin?"}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3">
              {confirm === "restore" && status?.state === "clone" ? <>
                <p className="font-mono">{status.destination}</p>
                <p>Download refs/dolt/data into {project.path}/.beads for {status.prefix}. Adds a local Git exclude for .beads.gate.lock if needed. Leaves tracked files alone. Nothing is pushed or imported from JSONL.</p>
              </> : confirm === "shared" && status?.state === "available" ? <>
                <p className="font-mono">{project.path}</p>
                <p>Create a local database and shareable .beads files with prefix {status.prefix}-. Automatic JSONL exports can include private task details. Review before committing.</p>
                <p>Adds missing AGENTS.md and CLAUDE.md, non-executable hooks and a local Git exclude for .beads.gate.lock. Nothing is staged, committed or pushed.</p>
              </> : confirm === "setup" && status?.state === "available" ? <>
                <p className="font-mono">{project.path}</p>
                <p>Creates a local .beads database shared by this checkout’s worktrees. Task IDs start with {status.prefix}-.</p>
                <p>Sets your local Beads role to maintainer. Git will ignore Beads data, *.db, *.gate.lock*, .beads-credential-key, .dolt/ and .claude/settings.local.json in this repository.</p>
                <p>Nothing is committed or pushed. Staged files stay staged. No Git hooks or agent instructions are installed.</p>
              </> : <>
                <p className="font-mono">{sync?.destination}</p>
                <p>Anyone with repository access may see the entire Beads history, including closed tasks and notes. Check for private content first.</p>
                <p>{sync?.connected ? "Pulls remote task changes and publishes local changes." : "Connects Beads and publishes local tasks."} This may create a Git helper branch. Your code branch stays unchanged.</p>
                <p>Sync one checkout at a time. Beads can keep the latest edit when two people change the same field. Use Sync now for future updates.</p>
              </>}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={apply}>{confirm === "restore" ? "Restore database" : confirm === "shared" ? "Create team files" : confirm === "setup" ? "Set up locally" : sync?.connected ? "Sync tasks" : "Connect and sync"}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
