import { GitPullRequest } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { desktopName, type DesktopState, type LinkedReady } from "@shared/desktop";
import { githubLink, parseGitHubRef } from "@shared/links";
import { prIdentity } from "@shared/workDecision";
import { Button } from "@/components/ui/button";
import { showError } from "../errors";
import { groupStacks, type ReviewGroup, type ReviewPr } from "./model";
import { Reply } from "./Reply";
import { timeAgoPhrase } from "../time";
import { Row } from "./parts";
import { NoteLines } from "./ReadyNote";

export interface LinkedPr {
  kind: "linked";
  id: string;
  basedOn?: string;
  since: number;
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
      if (!key || seen.has(key) || !parseGitHubRef(row.ref)) continue;
      seen.add(key);
      rows.push({ kind: "linked", peer, row, id: "pr:" + key, since: row.readyAt ?? 0,
        basedOn: row.below ? key.replace(/\d+$/, String(row.below)) : undefined });
    }
  }
  return { rows, missing };
}

export interface LinkedGroup {
  kind: "linked";
  id: string;
  prs: (ReviewPr | LinkedPr)[];
}

/** Reuse the dashboard's merge order when a stack crosses computers. Keep the
 * usual whole-stack reply for groups that are entirely on this computer. */
export function withLinked(local: ReviewGroup[], rows: LinkedPr[]): (LinkedGroup | ReviewGroup)[] {
  if (!rows.length) return local;
  const members = [...local.flatMap(g => g.prs), ...rows];
  const groups = groupStacks(members.map(p => ({ key: p.id.slice(3), below: p.basedOn, since: p.since, p })));
  const original = new Map(local.map(g => [g.id, g]));
  return groups.map(({ id, prs }) => prs.some(({ p }) => p.kind === "linked")
    ? { kind: "linked" as const, id, prs: prs.map(({ p }) => p) }
    : original.get(id)!);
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
      revision: conversation.revision, operation: crypto.randomUUID(), text } });
    if (!sent) throw Error("Check the worker before trying again.");
    return sent;
  };
  return <Row icon={<GitPullRequest className="text-success" />} title={row.title}
    detail={[device, row.ref, row.below ? `Merge after #${row.below}` : row.into && `merges into ${row.into}`, row.readyAt && `ready ${timeAgoPhrase(row.readyAt)}`].filter(Boolean).join(" · ")}
    open={open} onToggle={() => { setConfirm(""); onToggle(); }}
    onOpen={thread && onThread && (() => onThread(peer.trustId!, row.threadId))}
    web={{ url: githubLink(repo, "github-pr", number).url, label: `View ${row.ref} on GitHub` }}>
    <div className="flex flex-col gap-2 border-t px-3.5 py-3">
      {note ? <NoteLines note={{ body: note }} /> : <p className="text-sm">Read the agent’s note on {desktopName(peer)}.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {dismiss && thread && peer.directory?.control
          ? <Reply key={peer.trustId + thread.id} thread={thread} target={{ ref: row.ref, threadId: thread.id, revision: dismiss }}
            paired={{ trust: peer.trustId!, send }} placeholder={`Reply about ${row.ref} on ${device}…`} />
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
                onToggle();
              } catch (e) { showError(e); }
              finally { setTaking(false); }
            }}>Dismiss PR</Button></>}
      </div>
    </div>
  </Row>;
}
