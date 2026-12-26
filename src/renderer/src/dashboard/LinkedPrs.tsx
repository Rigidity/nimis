import { GitPullRequest } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { desktopName, type DesktopState, type LinkedReady } from "@shared/desktop";
import { githubLink, parseGitHubRef } from "@shared/links";
import { prIdentity } from "@shared/workDecision";
import { Button } from "@/components/ui/button";
import { showError } from "../errors";
import { Card, Row } from "./parts";
import { NoteLines } from "./ReadyNote";

export interface LinkedPr {
  peer: DesktopState;
  row: LinkedReady;
}

export function linkedPrs(peers: readonly DesktopState[], local: readonly string[], failed: boolean) {
  const missing: string[] = [];
  const rows: LinkedPr[] = [];
  const seen = new Set(local.map(prIdentity));
  for (const peer of peers) {
    const why = failed ? "couldn’t refresh" : !peer.online ? "offline" : peer.peerSharing === "off" ? "thread sharing off"
      : !peer.readyPrs ? "update Nimis there or check thread sharing" : null;
    if (why) {
      missing.push(`${desktopName(peer)} — ${why}`);
      continue;
    }
    for (const row of peer.readyPrs ?? []) {
      const key = prIdentity(row.ref);
      if (seen.has(key) || !parseGitHubRef(row.ref)) continue;
      seen.add(key);
      rows.push({ peer, row });
    }
  }
  return { rows, missing };
}

export function LinkedPrs({ rows, onThread }: { rows: LinkedPr[]; onThread?: (trust: string, id: string) => void }) {
  const [reading, setReading] = useState("");
  const returning = useRef("");
  const [confirm, setConfirm] = useState("");
  const [taking, setTaking] = useState(false);
  if (!rows.length) return null;
  return <Card>{rows.map(({ peer, row }) => {
    const { repo, number } = parseGitHubRef(row.ref)!;
    const { dismiss, note } = row;
    const key = peer.trustId + "/" + row.ref;
    const open = reading === key;
    return <Row key={key} icon={<GitPullRequest className="text-success" />} title={row.title}
      detail={[desktopName(peer), row.ref, row.below ? `Merge after #${row.below}` : row.into && `merges into ${row.into}`].filter(Boolean).join(" · ")}
      note={!open && note?.lookClosely} open={open} onToggle={() => { setConfirm(""); setReading(open ? "" : key); }}
      actions={<Button asChild size="sm" variant="outline"><a href={githubLink(repo, "github-pr", number).url} target="_blank" rel="noreferrer" aria-label={`Review ${row.ref} on GitHub`}>Review</a></Button>}>
      <div className="flex flex-col gap-2 border-t px-3.5 py-3">
        {note ? <NoteLines body={note} /> : <p className="text-sm">Read the agent’s note on {desktopName(peer)}.</p>}
        <div className="flex flex-wrap items-center gap-2">
          {onThread && <Button variant="outline" size="sm" onClick={() => onThread(peer.trustId!, row.threadId)}>Open thread</Button>}
          {!dismiss ? <span className="text-sm">{row.missingBase ? "The owning computer can’t verify the stack to dismiss this PR." : "View only"}</span> : confirm !== dismiss
            ? <Button variant="ghost" size="sm" ref={button => {
              if (button && returning.current === dismiss) {
                returning.current = "";
                button.focus();
              }
            }} onClick={() => setConfirm(dismiss)}>Take off this list</Button>
            : <>
              <p className="w-full text-sm">Dismiss {row.ref} on {desktopName(peer)}? It will disappear from linked dashboards too.</p>
              <Button autoFocus size="sm" variant="outline" disabled={taking} onClick={() => { returning.current = dismiss; setConfirm(""); }}>Cancel</Button>
              <Button size="sm" disabled={taking} onClick={async () => {
                setTaking(true);
                try {
                  await window.nimis.desktop({ op: "dismissReady", device: peer.device!, trustId: peer.trustId!, dismiss });
                  toast(`Removed ${row.ref} from dashboards. Its worker can mark it ready again.`);
                  setReading("");
                } catch (e) { showError(e); }
                finally { setTaking(false); }
              }}>Dismiss PR</Button></>}
        </div>
      </div>
    </Row>;
  })}</Card>;
}
