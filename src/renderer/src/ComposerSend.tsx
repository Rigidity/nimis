import { ArrowUp, ChevronDown, ListPlus, OctagonPause, Pause, Play, Square } from "lucide-react";
import { PromptInputSubmit } from "@/components/ai-elements/prompt-input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useHasAttachments } from "./ComposerAttachments";
import { queueHeld, type ComposerAction, type ThreadQueue } from "@shared/types";
import { interruptThread, toggleQueue } from "./threadActions";
import { ALTERNATIVE_KEYS, primaryShortcuts, type runningActions } from "./composerActions";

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

/** Keep Stop beside the message controls if the current sandbox is still in effect. */
export function ComposerSend({ turnBoundary, queue, keepStop, threadId, actions, sending, canSend, hasText }: {
  turnBoundary?: number;
  queue: ThreadQueue | null;
  keepStop: boolean;
  threadId: string;
  actions: ReturnType<typeof runningActions> | null;
  sending: boolean;
  canSend: boolean;
  hasText: boolean;
}) {
  const hasAttachments = useHasAttachments();
  const hasDraft = hasText || hasAttachments;
  const held = queueHeld(queue);
  const writing = hasDraft && !sending;
  const disabled = !canSend || !hasDraft;
  const button = (action: ComposerAction, alternative = false) => {
    const steer = action === "steer";
    const keys = alternative ? "Alt+Enter" : primaryShortcuts(actions?.alternative);
    const label = steer ? "Steer the current turn" : held ? "Queue until you resume" : "Queue for after this turn";
    return (
      <PromptInputSubmit
        name={action}
        variant={alternative ? "ghost" : "default"}
        size="sm"
        className="rounded-full"
        disabled={disabled}
        aria-label={label}
        aria-keyshortcuts={keys}
        title={`${label} (${keys.replace("Alt+Enter", ALTERNATIVE_KEYS).replaceAll(" ", ", ")})`}
      >
        {steer ? <ArrowUp /> : <ListPlus />}
        {steer ? "Steer" : "Queue"}
      </PromptInputSubmit>
    );
  };
  if (!actions) return (
    <PromptInputSubmit className="rounded-full" disabled={disabled} aria-label="Send">
      <ArrowUp />
    </PromptInputSubmit>
  );
  return (
    <>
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
      {/* Keep both buttons together after sending so a double-click won't hit Stop. */}
      <div className="flex items-center">
        {actions.alternative && button(actions.alternative, true)}
        {button(actions.primary)}
      </div>
    </>
  );
}
