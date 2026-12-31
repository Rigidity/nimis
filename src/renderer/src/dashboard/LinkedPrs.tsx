import { operationId } from "@/operationId";
import { GitPullRequest } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { desktopName, type DesktopState } from "@shared/desktop";
import { githubLink, parseGitHubRef } from "@shared/links";
import { prIdentity } from "@shared/workDecision";
import { Button } from "@/components/ui/button";
import { showError } from "../errors";
import type { LinkedPr } from "./model";
import { Reply } from "./Reply";
import { timeAgoPhrase } from "../time";
import { Row } from "./parts";
import { NoteLines } from "./ReadyNote";

export function linkedPrs(peers: readonly DesktopState[], failed: boolean) {
  const missing: string[] = [];
  const rows: LinkedPr[] = [];
  const seen = new Set<string>();
  const bases = new Set<string>();
  for (const peer of peers) {
    const why = failed ? "couldn’t refresh" : !peer.online ? "offline" : peer.peerSharing === "off" ? "thread sharing off"
      : !peer.readyPrs ? "update Nimis there or check thread sharing" : null;
    if (why) {
      missing.push(`${desktopName(peer)} — ${why}`);
      continue;
    }
    for (const ref of peer.readyBases ?? []) bases.add(ref);
    for (const row of peer.readyPrs ?? []) {
      const key = prIdentity(row.ref);
      if (!key || seen.has(key) || !parseGitHubRef(row.ref)) continue;
      seen.add(key);
      rows.push({ kind: "linked", peer, row, holdsUp: 0, id: "pr:" + key, since: row.readyAt ?? 0,
        basedOn: row.below ? key.replace(/\d+$/, String(row.below)) : undefined });
    }
  }
  return { rows, missing, bases };
}

export function LinkedRow({ item: { peer, row }, open, onToggle, onThread }: {
  item: LinkedPr; open: boolean; onToggle: () => void; onThread?: (trust: string, id: string) => void;
}) {
  const returning = useRef("");
  const [confirm, setConfirm] = useState("");
  const [taking, setTaking] = useState(false);
  const thread = peer.directory?.threads.find(t => t.id === row.threadId);
  const device = desktopName(peer);
  const { repo, number } = parseGitHubRef(row.ref)!;
  const { dismiss, note } = row;
  const send = async (text: string) => {
    const base = { op: "thread" as const, grant: peer.directory!.grant, device: peer.device!, trustId: peer.trustId! };
    const id = row.threadId;
    const { conversation } = await window.nimis.desktop({ ...base, request: { kind: "read", id, after: 0 } });
    if (!conversation?.delivery) throw Error("Open the worker to check whether it can take a reply.");
    const { sent } = await window.nimis.desktop({ ...base, request: { kind: "replyReady", id, mark: dismiss!,
      revision: conversation.revision, operation: operationId(), text } });
    if (!sent) throw Error("Check the worker before trying again.");
    return sent;
  };
  return <Row icon={<GitPullRequest className="text-success" />} title={row.title} threadTitle={thread?.title ?? row.title}
    detail={[device, row.ref, row.below ? `Merge after #${row.below}` : row.into && `merges into ${row.into}`,
      row.noChecks && "no checks", row.reviewRequired && "review required", row.readyAt && `marked ready ${timeAgoPhrase(row.readyAt)}`].filter(Boolean).join(" · ")}
    open={open} onToggle={() => { setConfirm(""); onToggle(); }}
    onOpen={thread && onThread && (() => onThread(peer.trustId!, row.threadId))}
    web={{ url: githubLink(repo, "github-pr", number).url, label: `View ${row.ref} on GitHub` }}>
    <div className="flex flex-col gap-2 border-t px-3.5 py-3">
      {note ? <NoteLines note={{ body: note }} /> : <p className="text-sm">The agent’s note isn’t shared. Open the PR on GitHub for details.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {dismiss && thread && peer.directory?.control
          ? <Reply key={peer.trustId + thread.id} thread={thread} target={{ ref: row.ref, threadId: thread.id, revision: dismiss }}
            paired={{ trust: peer.trustId!, device, send }} placeholder={`Reply about ${row.ref} on ${device}…`} />
          : <span className="text-sm">Reply on {device}.</span>}
        {!dismiss ? <span className="text-sm">{row.missingBase ? "The owning computer can’t verify this stack for replies or dismissal." : "View only"}</span> : confirm !== dismiss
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
                setConfirm("");
              } catch (e) { showError(e); }
              finally { setTaking(false); }
            }}>Dismiss PR</Button></>}
      </div>
    </div>
  </Row>;
}
