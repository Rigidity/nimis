import { useId, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { QuestionItem } from "@shared/dashboard";
import { type ReplyInput, reviewTarget } from "@shared/dashboardReview";
import { prIdentity } from "@shared/workDecision";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { errorText, UNREACHABLE } from "../errors";
import { cannotReply, type ReviewPr } from "./model";
import { stackTitle } from "./notes";
import { replyFailure } from "./Reply";

type Receipt = { threadId: string; status: keyof typeof labels };
const receipts = new Map<string, Receipt>();
const changes = new EventTarget();
function subscribe(refresh: () => void) {
  changes.addEventListener("change", refresh);
  return () => changes.removeEventListener("change", refresh);
}

const labels = { sending: "Sending…", sent: "Request sent", queued: "Request queued", paused: "Request queued", unknown: "Check thread" };

/** Only the whole listed review can be shipped. A written reply can give more specific instructions. */
export function shipAction(prs: ReviewPr[], questions: readonly QuestionItem[], onOpen: (threadId: string) => void, viewing?: string, conflicts: string[] = []) {
  if (prs.some(p => p.blocker) || cannotReply(prs[0].thread)) return null;
  // A snoozed thread still counts for readiness but is missing from the quote.
  if (prs[0].basedOn) return <span className="mr-2 text-xs text-warning @max-md/ready:max-w-16">Lower PR missing</span>;
  if (prs.some(p => questions.some(q => !q.body.decided && (q.pr ? prIdentity(q.pr) === prIdentity(p.link.ref) : q.threadId === p.thread.id))))
    return <span className="mr-2 text-xs text-warning @max-md/ready:max-w-16">Question open</span>;
  if (prs.some(p => !/^[a-f0-9]{40}$/.test(p.link.pr?.head ?? "")) || prs.length > 50) return null;
  const targets = prs.map(p => reviewTarget(p.thread.id, p.link));
  const target = prs.length === 1 ? targets[0] : { stack: targets };
  const review = JSON.stringify(targets.map(t => t.revision));
  return <Ship conflicts={conflicts} review={review} onOpen={onOpen} prs={prs} target={target} viewing={prs.length > 1 ? viewing : undefined} />;
}

type ShipProps = { conflicts: string[]; review: string; onOpen: (threadId: string) => void; prs: ReviewPr[]; target: ReplyInput["target"]; viewing?: string };

function Ship(props: ShipProps) {
  const revision = JSON.stringify(props.target);
  const [seen] = useState(revision);
  // Changing even one worker, base, head or member dismisses the confirmation.
  return <Request key={revision} {...props} changed={seen !== revision} />;
}

function Request({ conflicts, review, onOpen, prs, target, viewing, changed }: ShipProps & { changed: boolean }) {
  // Capture completed comparisons on open. A late result must never move Send under the pointer.
  const [preview, setPreview] = useState<string[] | null>(null);
  const [failure, setFailure] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const question = useId();
  const details = useId();
  const first = prs[0];
  const destination = first.link.pr?.target?.base ?? first.link.pr?.into;
  const threadId = first.thread.id;
  const stack = prs.length > 1;
  const label = stack ? `Ship, stack of ${prs.length} PRs · ${stackTitle(prs.map(p => p.note)) ?? first.link.ref}` : `Ship · ${first.link.ref}`;
  const text = stack ? "Ship the stack" : "Ship it";
  // Remember the request across navigation and queue updates, even if the row goes away during delivery.
  const delivery = useSyncExternalStore(subscribe, () => receipts.get(review), () => undefined);
  const receipt = delivery?.status;
  const moved = delivery && delivery.threadId !== threadId;
  const record = (status: Receipt["status"]) => {
    receipts.set(review, { status, threadId });
    changes.dispatchEvent(new Event("change"));
  };
  const send = async () => {
    if (receipts.has(review)) return;
    setPreview(null);
    setFailure("");
    record("sending");
    try {
      record(await window.nimis.dashboardReply(threadId, { target, text, ...(viewing && { viewing }) }));
    } catch (err) {
      if (errorText(err) === UNREACHABLE) record("unknown");
      else {
        receipts.delete(review);
        changes.dispatchEvent(new Event("change"));
        if (trigger.current) setFailure(replyFailure(err));
        else toast.error(`${first.link.ref} · ${replyFailure(err)}`);
      }
    }
  };
  return <>
    <Popover open={preview !== null} onOpenChange={next => setPreview(next && !receipt ? conflicts : null)}>
      <PopoverTrigger asChild>
        <Button ref={trigger} size="sm" variant={receipt ? "ghost" : "outline"}
          className={cn("mr-2 aria-disabled:pointer-events-none aria-disabled:text-muted-foreground pointer-coarse:h-10 @max-md/ready:h-10",
            receipt ? "@max-md/ready:w-16 @max-md/ready:whitespace-normal @max-md/ready:px-0 @max-md/ready:text-xs" : "@max-md/ready:px-2.5")}
          aria-label={receipt ? `${labels[receipt]} · ${first.link.ref}${stack ? " stack" : ""}` : label} aria-disabled={!!receipt}>
          <span role="status">{receipt ? labels[receipt] : "Ship"}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={10} aria-labelledby={question} aria-describedby={details} className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-20px)] space-y-3 overflow-auto text-sm">
        <p id={question} className="font-medium text-balance">Ask the agent to merge {stack ? `these ${prs.length} PRs in this order` : "this PR"}?</p>
        {changed && <p role="alert" className="text-warning">This review changed. Check the latest commits before sending.</p>}
        <div id={details} className="space-y-2 wrap-anywhere">
          <ol aria-label="Pull requests in merge order" tabIndex={0} className={cn("max-h-40 space-y-2 overflow-auto rounded-sm focus-visible:outline-2 focus-visible:outline-ring", stack && "list-decimal pl-6 marker:text-muted-foreground")}>
            {prs.map(p => <li key={p.id}>
              <bdi>{p.link.title || p.thread.title}</bdi>
              <div className="text-xs text-muted-foreground">
                {p.link.ref} · <code>{p.link.pr!.head!.slice(0, 7)}</code>{!stack && destination && <> → <bdi>{destination}</bdi></>}
              </div>
            </li>)}
          </ol>
          {stack && destination && <p className="text-xs text-muted-foreground">Final destination · <bdi className="font-mono">{destination}</bdi></p>}
          {!!preview?.length && <p className="text-xs text-muted-foreground">
            After this merges, {new Intl.ListFormat("en").format(preview)} will need {preview.length === 1 ? "its" : "their"} conflicts fixed.
          </p>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" className="pointer-coarse:h-10" variant="ghost" onClick={() => setPreview(null)}>Cancel</Button>
          <Button size="sm" className="pointer-coarse:h-10" onClick={() => void send()}>Send “{text}”</Button>
        </div>
      </PopoverContent>
    </Popover>
    {receipt === "unknown" && <p role="alert" className="order-last basis-full px-3.5 pb-2 text-xs text-warning">Delivery uncertain. Check the thread before sending another request.</p>}
    {failure && <p role="alert" className="order-last basis-full px-3.5 pb-2 text-xs text-destructive wrap-anywhere">{failure}</p>}
    {moved && <p role="status" className="order-last basis-full px-3.5 pb-2 text-xs">
      Check the original thread for this request. <Button variant="link" size="sm" onClick={() => onOpen(delivery.threadId)}>Open original thread</Button>
    </p>}
    {!moved && receipt === "paused" && <p role="status" className="order-last basis-full px-3.5 pb-2 text-xs text-muted-foreground">The queue was paused. Open the thread to check or resume it.</p>}
  </>;
}
