import { ArrowUp, ChevronDown, ListPlus, OctagonPause, Pause, Play, Square } from "lucide-react";
import { cn } from "@/lib/utils";
import { PromptInputSubmit } from "@/components/ai-elements/prompt-input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useHasAttachments } from "./ComposerAttachments";
import { queueHeld, type ThreadQueue } from "@shared/types";
import { interruptThread, toggleQueue } from "./threadActions";
import { QUEUE_LATER, QUEUE_LATER_KEYS } from "./queueLater";

/** Stop drops what the agent hasn’t read, unlike what waits in the queue. */
const UNREAD = "Unread messages in this turn need Send again.";
/** What runs next would otherwise miss it. */
const UNREAD_PAUSES = "If something you sent is still unread, the queue pauses and you can send it again.";

function StopButton({ onClick, label, held }: { onClick: () => void; label: string; held: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <PromptInputSubmit status="streaming" type="button" variant="secondary" className="rounded-full bg-foreground text-background hover:bg-foreground/85" aria-label={label} onClick={onClick} />
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{label}. {held ? `Queued messages stay paused. ${UNREAD}` : `Queued messages can run next. ${UNREAD_PAUSES}`}</TooltipContent>
    </Tooltip>
  );
}

/** Keep Stop beside Send if the current sandbox is still in effect. A `linked` computer's thread has its choices spelled out. */
export function ComposerSend({ turnBoundary, queue, keepStop, threadId, busy, joinsTurn, linked = false, sending, canSend, hasText }: { turnBoundary?: number; queue: ThreadQueue | null; keepStop: boolean; threadId: string; busy: boolean; joinsTurn: boolean; linked?: boolean; sending: boolean; canSend: boolean; hasText: boolean }) {
  const hasAttachments = useHasAttachments();
  const hasDraft = hasText || hasAttachments;
  const held = queueHeld(queue);
  const writing = hasDraft && !sending;
  const choices = linked && busy;
  const showSend = !busy || choices || writing;
  const queueLabel = held ? "Queue until you resume" : "Queue for after this turn";
  const sendLabel = !busy ? "Send" : !joinsTurn ? queueLabel : linked ? "Steer the current turn" : "Send to the current turn";
  // Hidden when Send queues too, but Alt+Enter still says the message isn't about this turn.
  const queueButton = busy && showSend && (
    <Tooltip>
      <TooltipTrigger asChild>
        <PromptInputSubmit name={QUEUE_LATER} variant="ghost" size="sm" className={cn("rounded-full", !linked && "pointer-fine:px-2", !joinsTurn && "hidden")} disabled={!canSend || !hasDraft} aria-label={queueLabel}>
          <ListPlus />
          <span className={cn(!linked && "pointer-fine:hidden")}>Queue</span>
        </PromptInputSubmit>
      </TooltipTrigger>
      <TooltipContent>{queueLabel}<span className="hidden pointer-fine:inline"> ({QUEUE_LATER_KEYS})</span></TooltipContent>
    </Tooltip>
  );
  const sendButton = (
    <PromptInputSubmit className="rounded-full" size={choices ? "sm" : undefined} disabled={!canSend || !hasDraft} aria-label={sendLabel} title={busy ? sendLabel : undefined}>
      {choices && !joinsTurn ? <ListPlus /> : <ArrowUp />}
      {choices && (joinsTurn ? "Steer" : "Queue")}
    </PromptInputSubmit>
  );
  return (
    <>
      {/* A double-click mustn't press Stop, which takes the buttons' place once the message is sent. So the queue button isn't next to Send, and the wider ones of a linked thread stay where they are, after Stop, and only wrap together. */}
      {!choices && queueButton}
      {busy && (
        <div className="flex items-center">
          {(!writing || keepStop) && (
            <StopButton held={held} label={sending ? "Stop the current turn (files keep copying)" : "Stop"} onClick={() => void interruptThread(threadId, false, turnBoundary)} />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="icon-sm" variant="ghost" aria-label="Stop options" className="rounded-full">
                {writing && !keepStop ? <Square /> : <ChevronDown />}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuItem className="items-start" onSelect={() => void interruptThread(threadId, false, turnBoundary)}>
                <Square className="mt-0.5" />
                <div>
                  <div className="font-medium">Stop</div>
                  <div className="text-xs text-muted-foreground">End this turn. Queued messages can run immediately unless already paused. {UNREAD_PAUSES}</div>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem className="items-start" onSelect={() => void interruptThread(threadId, true, turnBoundary)}>
                <OctagonPause className="mt-0.5" />
                <div>
                  <div className="font-medium">Stop and pause</div>
                  <div className="text-xs text-muted-foreground">End this turn and hold queued messages until Resume. {UNREAD}</div>
                </div>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="items-start" onSelect={() => void toggleQueue(threadId, queue)}>
                {held ? <Play className="mt-0.5" /> : <Pause className="mt-0.5" />}
                <div>
                  <div className="font-medium">{held ? "Resume queue" : "Pause queue"}</div>
                  <div className="text-xs text-muted-foreground">
                    {held ? "Send queued messages once this turn ends." : "Let this turn finish, then hold queued messages until Resume."}
                  </div>
                </div>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      {choices ? <div className="flex items-center">{queueButton}{sendButton}</div> : showSend && sendButton}
    </>
  );
}
