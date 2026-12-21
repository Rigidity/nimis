import { ArrowUp } from "lucide-react";
import { PromptInputSubmit } from "@/components/ai-elements/prompt-input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useHasAttachments } from "./ComposerAttachments";
import { interruptThread } from "./threadActions";

function StopButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <PromptInputSubmit status="streaming" type="button" variant="secondary" className="rounded-full bg-foreground text-background hover:bg-foreground/85" aria-label={label} onClick={onClick} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** Keep Stop beside Send if the current sandbox is still in effect. */
export function ComposerSend({ keepStop, threadId, busy, sending, canSend, hasText }: { keepStop: boolean; threadId: string; busy: boolean; sending: boolean; canSend: boolean; hasText: boolean }) {
  const hasAttachments = useHasAttachments();
  const hasDraft = hasText || hasAttachments;
  const showSend = !busy || (hasDraft && !sending);
  return (
    <>
      {busy && (!showSend || keepStop) && (
        <StopButton label={sending ? "Stop the current turn (files keep copying)" : "Stop"} onClick={() => void interruptThread(threadId)} />
      )}
      {showSend && (
        <PromptInputSubmit className="rounded-full" disabled={!canSend || !hasDraft} aria-label="Send">
          <ArrowUp />
        </PromptInputSubmit>
      )}
    </>
  );
}
