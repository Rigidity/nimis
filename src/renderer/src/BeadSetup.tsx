import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { BeadSetup, Project } from "@shared/types";
import { Button } from "@/components/ui/button";
import { errorText } from "./errors";

export function BeadSetupPanel({ project, browse }: { project: Project; browse: () => void }) {
  const [status, setStatus] = useState<BeadSetup>();
  const [error, setError] = useState("");
  const [refresh, reload] = useState(0);
  useEffect(() => {
    let active = true;
    setStatus(undefined);
    setError("");
    window.nimis.beadSetup(project.id).then(
      value => { if (active) setStatus(value); },
      err => { if (active) setError(errorText(err)); },
    );
    return () => { active = false; };
  }, [project.id, refresh]);

  return <div className="mt-3 space-y-2 rounded-lg bg-muted/50 p-3 text-xs wrap-anywhere">
    <div className="flex items-center justify-between gap-2">
      <strong>{!status ? error ? "Setup unavailable" : "Checking setup…" :
        !status.cli ? "Beads CLI missing" :
        status.state === "initialized" ? "Beads initialized" :
        status.state === "available" ? "Not initialized" :
        status.state === "initializing" ? "Initializing Beads…" : "Check this checkout"}</strong>
      <Button size="icon-xs" variant="ghost" aria-label="Check Beads setup" onClick={() => reload(n => n + 1)}><RefreshCw /></Button>
    </div>
    {status && !status.cli && <p>Install Beads on this Mac with <code>brew install beads</code>. Make sure bd is on Nimis’s PATH, then check again.</p>}
    {status?.state === "unsupported" && <p>{status.reason}</p>}
    {status?.state === "initialized" && status.cli && (project.beads && project.beads !== "off"
      ? <Button variant="outline" size="sm" onClick={browse}>Browse tasks</Button>
      : <p>Choose an access level above and save changes to enable Beads.</p>)}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}
