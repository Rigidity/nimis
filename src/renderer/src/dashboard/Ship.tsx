import { useState, useSyncExternalStore } from "react";
import type { QuestionItem } from "@shared/dashboard";
import { type ReplyInput, reviewTarget } from "@shared/dashboardReview";
import { prIdentity } from "@shared/workDecision";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { errorText, UNREACHABLE } from "../errors";
import { cannotReply, type ReviewPr } from "./model";
import { replyFailure } from "./Reply";

const receipts = new Map<string, keyof typeof labels>();
const changes = new EventTarget();
function subscribe(refresh: () => void) {
  changes.addEventListener("change", refresh);
  return () => changes.removeEventListener("change", refresh);
}

const labels = { sending: "Sending…", sent: "Request sent", queued: "Request queued", paused: "Request queued", unknown: "Check thread" };

/** Only the whole listed review can be shipped. A written reply can give more specific instructions. */
export function shipAction(prs: ReviewPr[], questions: readonly QuestionItem[], viewing?: string) {
  if (prs.some(p => p.blocker) || cannotReply(prs[0].thread)) return null;
  if (prs.some(p => questions.some(q => !q.body.decided && (q.pr ? prIdentity(q.pr) === prIdentity(p.link.ref) : q.threadId === p.thread.id))))
    return <span className="mr-2 text-xs text-warning">Question open</span>;
  if (prs.some(p => !/^[a-f0-9]{40}$/.test(p.link.pr?.head ?? "")) || prs.length > 50) return null;
  const targets = prs.map(p => reviewTarget(p.thread.id, p.link));
  const target = prs.length === 1 ? targets[0] : { stack: targets };
  return <Ship prs={prs} target={target} viewing={prs.length > 1 ? viewing : undefined} />;
}

type ShipProps = { prs: ReviewPr[]; target: ReplyInput["target"]; viewing?: string };

function Ship({ prs, target, viewing }: ShipProps) {
  const revision = JSON.stringify(target);
  const [seen] = useState(revision);
  // Changing even one worker, base, head or member dismisses the confirmation.
  return <Request key={revision} prs={prs} target={target} viewing={viewing} changed={seen !== revision} />;
}

function Request({ prs, target, viewing, changed }: ShipProps & { changed: boolean }) {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState("");
  const first = prs[0];
  const stack = prs.length > 1;
  const label = stack ? `Ship ${prs.length} PRs` : "Ship";
  const text = stack ? "Ship the stack" : "Ship it";
  // Remember the request across navigation and queue updates, even if the row goes away during delivery.
  const key = JSON.stringify(prs.map(p => [p.id, p.link.pr!.head]));
  const receipt = useSyncExternalStore(subscribe, () => receipts.get(key), () => undefined);
  const send = async () => {
    if (receipts.has(key)) return;
    setOpen(false);
    setFailure("");
    receipts.set(key, "sending");
    changes.dispatchEvent(new Event("change"));
    try {
      const result = await window.nimis.dashboardReply(first.thread.id, { target, text, ...(viewing && { viewing }) });
      receipts.set(key, result);
    } catch (err) {
      if (errorText(err) === UNREACHABLE) receipts.set(key, "unknown");
      else {
        receipts.delete(key);
        setFailure(replyFailure(err));
      }
    }
    changes.dispatchEvent(new Event("change"));
  };
  return <>
    <Popover open={open} onOpenChange={next => setOpen(next && !receipt)}>
      <PopoverTrigger asChild>
        <Button size="sm" variant={receipt ? "ghost" : "outline"} className="mr-2 aria-disabled:pointer-events-none aria-disabled:text-muted-foreground pointer-coarse:h-10"
          aria-label={`${receipt ? labels[receipt] : label} · ${first.link.ref}${stack ? " stack" : ""}`} aria-disabled={!!receipt}>
          <span role="status">{receipt ? labels[receipt] : `${label}…`}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={10} aria-label="Send a ship request" className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-20px)] space-y-3 overflow-auto text-sm">
        <p className="font-medium">Ask the agent to merge {stack ? `all ${prs.length} PRs, bottom first` : "this PR"}?</p>
        {changed && <p role="alert" className="text-warning">This review changed. Check the latest commits before sending.</p>}
        <ol className="max-h-40 space-y-1 overflow-auto text-xs text-muted-foreground wrap-anywhere">
          {prs.map(p => <li key={p.id}>{p.link.ref} · <code>{p.link.pr!.head!.slice(0, 12)}</code>{p.link.pr?.target && <> → <bdi>{p.link.pr.target.base}</bdi></>}</li>)}
        </ol>
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" className="pointer-coarse:h-10" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          <Button size="sm" className="pointer-coarse:h-10" onClick={() => void send()}>Send “{text}”</Button>
        </div>
      </PopoverContent>
    </Popover>
    {receipt === "unknown" && <p role="alert" className="order-last basis-full px-3.5 pb-2 text-xs text-warning">Delivery uncertain. Check the thread before sending another request.</p>}
    {failure && <p role="alert" className="order-last basis-full px-3.5 pb-2 text-xs text-destructive wrap-anywhere">{failure}</p>}
    {receipt === "paused" && <p role="status" className="order-last basis-full px-3.5 pb-2 text-xs text-muted-foreground">The queue was paused. Open the thread to check or resume it.</p>}
  </>;
}
