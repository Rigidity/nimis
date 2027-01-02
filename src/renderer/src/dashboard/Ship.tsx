import { pairedRef } from "../pairedId";
import { machineOf } from "../pairedApi";
import { useId, useState } from "react";
import { toast } from "sonner";
import type { QuestionItem } from "@shared/dashboard";
import { type ReplyInput, reviewTarget } from "@shared/dashboardReview";
import { prIdentity } from "@shared/workDecision";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { submit } from "./submissions";
import { cannotReply, type ReviewPr } from "./model";
import { stackTitle } from "./notes";
import { replyFailure } from "./Reply";

/** Whether a question that waits for the user is about one of these, or came from its thread. */
export const questionOpen = (prs: readonly ReviewPr[], questions: readonly QuestionItem[]): boolean =>
  prs.some(p => questions.some(q => !q.body.decided && (q.pr ? prIdentity(q.pr) === prIdentity(p.link.ref) : q.threadId === p.thread.id)));

/** Only the whole listed review can be shipped. A written reply can give more specific instructions. */
export function shipAction(prs: ReviewPr[], questions: readonly QuestionItem[], viewing?: string, conflicts: string[] = []) {
  if (prs.some(p => p.blocker) || cannotReply(prs[0].thread)) return null;
  // A snoozed thread still counts for readiness but is missing from the quote.
  const offline = prs.find(p => p.missingAbove)?.missingAbove;
  if (offline) return <span className="mr-2 text-xs text-warning">Reconnect {offline} to check the stack</span>;
  const missing = prs.find(p => p.incomplete)?.incomplete;
  if (missing) return <span className="mr-2 text-xs text-warning">{missing}</span>;
  if (prs[0].basedOn) return <span className="mr-2 text-xs text-warning @max-md/ready:max-w-16">Lower PR missing</span>;
  if (questionOpen(prs, questions))
    return <span className="mr-2 text-xs text-warning @max-md/ready:max-w-16">Question open</span>;
  if (prs.some(p => !/^[a-f0-9]{40}$/.test(p.link.pr?.head ?? "")) || prs.length > 50)
    return prs.some(p => machineOf(p.thread.id)) ? <span className="mr-2 text-xs text-warning">Can’t verify all commits</span> : null;
  const linked = prs.some(p => machineOf(p.thread.id));
  if (linked && prs.some((p,i)=>i && p.basedOn!==prIdentity(prs[i-1].link.ref)))
    return <span className="mr-2 text-xs text-warning">Check stack order</span>;
  const targets = prs.map(p => ({
    ...reviewTarget(p.thread.id, p.link, p.afterEdit),
    ...(linked && p.note && { mark: p.note.revision, markId: pairedRef(p.note.id)?.part ?? p.note.id }),
  }));
  const target = prs.length === 1 ? targets[0] : { stack: targets };
  return <Ship conflicts={conflicts} prs={prs} target={target} viewing={prs.length > 1 ? viewing : undefined} />;
}

type ShipProps = { conflicts: string[]; prs: ReviewPr[]; target: ReplyInput["target"]; viewing?: string };

function Ship(props: ShipProps) {
  const revision = JSON.stringify(props.target);
  const [seen] = useState(revision);
  // Changing even one worker, base, head or member dismisses the confirmation.
  return <Request key={revision} {...props} changed={seen !== revision} />;
}

function Request({ conflicts, prs, target, viewing, changed }: ShipProps & { changed: boolean }) {
  // Capture completed comparisons on open. A late result must never move Send under the pointer.
  const [preview, setPreview] = useState<string[] | null>(null);
  const question = useId();
  const details = useId();
  const first = prs[0];
  const destination = first.link.pr?.target?.base ?? first.link.pr?.into;
  const threadId = first.thread.id;
  const stack = prs.length > 1;
  const label = stack ? `Ship, stack of ${prs.length} PRs · ${stackTitle(prs.map(p => p.note)) ?? first.link.ref}` : `Ship · ${first.link.ref}`;
  const text = stack ? "Ship the stack" : "Ship it";
  const send = async () => {
    setPreview(null);
    try {
      const result = await submit(threadId, { target, text, ...(viewing && { viewing }) });
      if (result) toast.success(result === "paused" ? "Ship request queued. Check the thread before you resume the queue." : result === "queued" ? "Ship request queued. See In progress." : "Ship request sent. See In progress.");
    } catch (err) {
      toast.error(`${first.link.ref} · ${replyFailure(err)}`);
    }
  };
  return (
    <Popover open={preview !== null} onOpenChange={next => setPreview(next ? conflicts : null)}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="outline" className="mr-2 pointer-coarse:h-10 @max-md/ready:h-10 @max-md/ready:px-2.5" aria-label={machineOf(first.thread.id) ? label+" · "+machineOf(first.thread.id)+" · "+prs.map(p=>p.link.ref).join(", ") : label}>
          Ship
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={10} aria-labelledby={question} aria-describedby={details} className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-20px)] space-y-3 overflow-auto text-sm">
        <p id={question} className="font-medium text-balance">Ask the agent to merge {stack ? `these ${prs.length} PRs in this order` : "this PR"}?</p>
        {changed && <p role="alert" className="text-warning">This review changed. Check the latest commits before sending.</p>}
        <div id={details} className="space-y-2 wrap-anywhere">
          {prs.some(p=>machineOf(p.thread.id)) && <p>Send to {first.link.ref} on <bdi>{machineOf(threadId) ?? "this computer"}</bdi></p>}
          <ol aria-label="Pull requests in merge order" tabIndex={0} className={cn("max-h-40 space-y-2 overflow-auto rounded-sm focus-visible:outline-2 focus-visible:outline-ring", stack && "list-decimal pl-6 marker:text-muted-foreground")}>
            {prs.map(p => <li key={p.id}>
              <bdi>{p.link.title || p.thread.title}</bdi>
              <div className="text-xs text-muted-foreground">
                {machineOf(p.thread.id) ?? "This computer"} · {p.link.ref} · <code>{p.link.pr!.head!.slice(0, 7)}</code>{!stack && destination && <> → <bdi>{destination}</bdi></>}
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
  );
}
