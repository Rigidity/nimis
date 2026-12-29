import { ChatNavigation, useChatNavigation } from "./ChatNavigation";
import { matchRange, type MatchTarget } from "./chatHistory";
import { askedBy, externalApproval } from "./askedBy";
import {Owner, useDecisionOwner, useLocked} from "./decisionOwner";
import { useCodexModels } from "./codexModels";
import { AlertCircle, ArrowRightLeft, Bot, ChevronRight, CircleStop, Clock, FilePen, FileText, FoldVertical, FolderGit2, GitFork, Globe, HardDrive, ListTodo, LoaderCircle, MessageCircleQuestion, RotateCcw, Search, ShieldAlert, ShieldCheck, ShieldX, SquareTerminal, Undo2, XCircle, type LucideIcon } from "lucide-react";
import { type ComponentProps, createContext, memo, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { withoutMentions } from "@shared/mentions";
import { agentName, modelLabel, providerLabel } from "@shared/providers";
import { type ApprovalRequest, BROWSER_TOOL_PREFIX, SESSION_OUTLIVED_QUIT, type Settings, type StoredEvent, type TurnChanges } from "@shared/types";
import { isUndone, undoneIn } from "@shared/rollback";
import { TurnLink } from "./turnChanges";
import { RolledBackRow } from "./RollBack";
import { AssistantSettingsReview } from "./AssistantSettingsReview";
import { ReplyMemoryButton, useLocalMemoryOwner } from "./ReplyMemory";
import { RoleReview } from "./Templates";
import { showError } from "./errors";
import { LoadFailure } from "./LoadFailure";
import { isPutOff, QUESTION_TOOL, questionsIn } from "@shared/questions";
import { isAgentTool, PATCH_TOOL, toolLabel, toolSummary } from "@shared/tools";
import { type MessageRef, ownWords } from "@shared/messageRefs";
import { toolThreadId } from "@shared/threadRefs";
import { CHOSEN_STEP } from "@shared/watchNote";
import { Conversation, ConversationContent, ConversationScrollButton, useConversation } from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { StatusBadge, Tool, TOOL_STATUS, ToolContent, ToolHeader, ToolInput, ToolOutput, type ToolState } from "@/components/ai-elements/tool";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { endsInDiagram } from "@/lib/mermaid";
import { cn } from "@/lib/utils";
import { parseChatBlocks } from "@/lib/markdownPlugins";
import { localUrls } from "@shared/localUrls";
import { LeftOutOutput } from "./LeftOutOutput";
import type { LoadOutput } from "./state";
import { AttachmentList } from "./Attachments";
import { AutoSettledRow, LinkedRow, RESPONSE_COMPONENTS, TextWithLinks } from "./Links";
import { describeInput } from "./turnTrigger";
import { canResend, isQueuedAgain } from "@shared/unreadMessages";
import { QuotableMessage } from "./MessageRefs";
import { quoteMessage } from "./messageQuotes";
import { NoticeCard, ThreadNews } from "./ThreadNews";
import { threadNews } from "./parseThreadNews";
import { SenderLine, ThreadChip, ToolThreadLine } from "./ThreadRefs";
import { useLiveTasks, useThreadPartial } from "./state";
import { type HistoryWindow, firstShownRow, historyPages, restoredWindow, rowOfMessage, windowAfterGrowth } from "./timelineWindow";
import { formatElapsed, SubagentControls, SubagentList, SubagentPanelHead, type SubagentPanelTargets, SubagentStats, SubagentStatusBadge, subagentKind, subagentName } from "./Subagents";
import {
  type Activity,
  disclosureId,
  onDashboard,
  timelineRows,
  type AgentApproval,
  agentChain,
  type Gaps,
  buildTimeline,
  dayStarts,
  compactedLabel,
  currentTurnStart,
  hasQuestion,
  lastLine,
  unmountedApprovals,
  type AutoAnswer,
  type Item,
  newlyRevealedTools,
  placeApprovals,
  placeAsked,
  progressStatus,
  noteAllowed,
  runningCall,
  type RunningCall,
  resumedLabel,
  type Subagent,
  type SubagentStatus,
  subagentStatus,
  type Timeline as TimelineData,
  type ToolItem,
  toolCallOpen,
  toolCallState,
  toolRuns,
  type Unread,
} from "./timelineItems";
import { ToolDetails } from "./ToolDetails";
import { ImageGallery } from "./ImageGallery";
import type { Source } from "./gallery";
import { ToolImages } from "./ToolImages";
import { DaySeparator, Timestamp } from "./Timestamp";
import { useNow } from "./time";
import { QuestionForm, QuestionList } from "./Question";
import { type CardItem, unfinished } from "./cardAnswer";
import type { Asked } from "./dashboardItems";
import { ItemCard } from "./QuestionCard";
import { forkAnchors as anchorsFor, type ForkRef, forksByReply } from "./forkView";
import { ownId } from "./pairedId";
import { machineOf } from "./pairedApi";
import { ReadAloudButton, useAutoRead } from "./ReadAloud";
import { type TurnReply, turnReplies } from "./readAloudView";

const NONE: ReadonlySet<number> = new Set();

const TOOL_ICONS: Record<string, LucideIcon> = {
  Bash: SquareTerminal,
  [PATCH_TOOL]: FilePen,
  Read: FileText,
  Edit: FilePen,
  MultiEdit: FilePen,
  Write: FilePen,
  NotebookEdit: FilePen,
  Grep: Search,
  Glob: Search,
  WebFetch: Globe,
  WebSearch: Globe,
  TodoWrite: ListTodo,
  Task: Bot,
  Agent: Bot,
  [QUESTION_TOOL]: MessageCircleQuestion,
};

function toolIcon(name: string): LucideIcon | undefined {
  return name.startsWith(BROWSER_TOOL_PREFIX) ? Globe : TOOL_ICONS[name];
}

function bashCommand(name: string, input: unknown): string | undefined {
  const command = (input as Record<string, unknown> | undefined)?.command;
  return name === "Bash" && typeof command === "string" ? command : undefined;
}

// Paging can move the same approval between its tool and a standalone form.
// Keep unsent reasons only in the owning timeline, until the request goes away.
const DenialDrafts = createContext<Map<string, string> | null>(null);

/** Allow/Deny controls for a pending tool call. `who` makes the call: Claude, or one of its sub-agents. `listed` is as in PendingApproval. */
function Approval({ request, who = "Claude", listed }: { request: ApprovalRequest; who?: string; listed?: boolean }) {
  const api = useDecisionOwner();
  // Codex can request a decision before the file changes or command arrive.
  const { changes } = request.input;
  const missing = (request.toolName === "Bash" && !bashCommand(request.toolName, request.input)?.trim())
    || (request.toolName === PATCH_TOOL && (!Array.isArray(changes) || !changes.length
      || changes.some(c => !c?.path || (!c.diff && c.kind === "update" && !c.movePath))));
  const drafts = useContext(DenialDrafts);
  const [reason, setReason] = useState(() => drafts?.get(request.id) ?? "");
  const [sending, setSending] = useState(false);
  const off = sending || !!useContext(Owner)?.held;
  async function decide(allow: boolean) {
    setSending(true);
    try {
      await api.resolveApproval(request.id, allow, allow ? undefined : reason || undefined);
    } catch (error) {
      showError(error);
      setSending(false);
    }
  }
  return (
    <div className={cn("flex flex-col gap-2 border-warning/30 bg-warning/10 px-3 py-2.5", !listed && "border-t")}>
      {(!listed || request.agentId) && <div className="flex items-center gap-2 text-sm font-medium">
        <ShieldAlert className="size-4 text-warning" />
        {who} wants to use {toolLabel(request.toolName)}
      </div>}
      <ToolDetails name={request.toolName} input={request.input} />
      {missing && <p className="text-sm">The full request is missing. Deny it and ask the agent to try again.</p>}
      {request.reason && <div className="-mt-1 text-xs text-muted-foreground">{request.reason}</div>}
      <div className="flex items-center gap-2">
        {!externalApproval(request) && (
          <Input className="h-8 flex-1 bg-background" placeholder="Reason for denying (optional)" value={reason} onChange={(e) => {
            drafts?.set(request.id, e.target.value);
            setReason(e.target.value);
          }} />
        )}
        <Button size="sm" variant="outline" className="text-destructive" disabled={off} onClick={() => decide(false)}>
          Deny
        </Button>
        {!missing && <Button size="sm" variant="outline" disabled={off} onClick={() => decide(true)}>
          Allow
        </Button>}
      </div>
    </div>
  );
}

/** What a pending tool call asks of the user: answers to a question, or else Allow or Deny. `listed`: under a line that says its thread asks, so it only names another agent. */
export function PendingApproval({ request, who, listed }: { request: ApprovalRequest; who?: string; listed?: boolean }) {
  who = askedBy(request, who);
  const questions = questionsIn(request.toolName, request.input);
  const owner = useContext(Owner);
  if (request.assistantProposal) return owner ? <p>Review assistant settings on the computer that owns this thread or a phone paired with it.</p>
    : <AssistantSettingsReview key={request.id} id={request.id} />;
  if (request.roleProposal) return owner ? <p>Review this role on the computer that owns this thread or a phone paired with it.</p>
    : <RoleReview key={request.id} id={request.id} proposal={request.roleProposal} />;
  const form = questions ? <QuestionForm request={request} questions={questions} who={who} listed={listed} /> : <Approval key={request.id} request={request} who={who} listed={listed} />;
  return owner ? <fieldset className="min-w-0" disabled={owner.disabled}>{form}</fieldset> : form;
}

const OUTPUT_LIMIT = 20_000;

function ToolCall({ item, approval, live, ctx, grouped = false }: { grouped?: boolean; item: ToolItem; approval?: ApprovalRequest; live: boolean; ctx: Ctx }) {
  const { threadId, setToolOpen } = ctx;
  const reviewer = approval && agentChain(ctx.timeline, item.id).at(-1);
  const who = reviewer?.codex ? subagentName(reviewer) : ctx.agent;
  const state = toolCallState(item, !!approval, live);
  const questions = questionsIn(item.name, item.input);
  const label = toolLabel(item.name);
  const images = item.result?.images ?? [];
  const leftOut = item.result?.leftOut;
  const output = item.result && !item.result.isError ? item.result.text.slice(0, OUTPUT_LIMIT) || (images.length ? undefined : "(no output)") : undefined;
  const truncated = (item.result?.text.length ?? 0) > OUTPUT_LIMIT;
  const locked = useLocked();
  const machine = machineOf(ctx.threadId);
  const urls = useMemo(() => item.name === "Bash" && output ? localUrls(output, truncated) : [], [item.name, output, truncated]);
  // The thread one of nimis's own tools read, messaged, started or changed, unless it's this one.
  const named = toolThreadId(item.name, item.input, item.result?.text, item.result?.isError);
  const otherThread = named !== ownId(threadId) ? named : null;
  // Pending decisions show the full input. Questions already have a separate form below.
  const open = toolCallOpen(item.id, ctx, !!approval && !questions);
  const withheld = item.input === null && item.name.startsWith("mcp__");
  return (
    <Tool data-source={item.key} open={open} onOpenChange={(value) => {
      setToolOpen(item.id, value);
      // Only standalone cards set the disclosure preference for a future run.
      if (!grouped) ctx.reveal([item.id], value);
    }} className="rounded-none border-0 not-first:border-t">
      <ToolHeader
        title={label}
        summary={questions ? questions[0]!.question : toolSummary(item.input)}
        state={state}
        icon={toolIcon(item.name)}
        badge={<><HoverTime at={item.at} />{item.auto && item.auto !== "rejected" && <AutoAnsweredBadge auto={item.auto} />}</>}
        // An auto-rejected call is denied; its badge says so, and by what.
        status={(item.auto === "rejected" && <AutoAnsweredBadge auto="rejected" />) || (questions && questionStatus(state, item.result?.text))}
      />
      {!ctx.remote && urls.length > 0 && (
        <div className="flex flex-wrap gap-1 px-3 pb-2">
          {urls.map((url) => (
            <Button key={url} variant="secondary" size="xs" className="max-w-full" disabled={locked} title={`Open ${url} in this thread’s browser${machine ? `, on ${machine}` : ""}`} onClick={() => ctx.onOpenLocal(url)}>
              <Globe /> Open <span className="truncate font-mono">{url}</span>{machine && ` on ${machine}`}
            </Button>
          ))}
        </div>
      )}
      {otherThread && <ToolThreadLine threadId={otherThread} label={item.name === "mcp__nimis__create_thread" ? "Started" : "Thread"} />}
      {item.answeredBy && <ToolThreadLine threadId={item.answeredBy} label={answeredLabel(!!questions, item.denied)} />}
      <ToolContent>
        {questions ? <QuestionList questions={questions} /> : withheld ? null : approval && JSON.stringify(item.input) === JSON.stringify(approval.input) ? null : <ToolInput><ToolDetails name={item.name} input={item.input} /></ToolInput>}
        {leftOut ? <LeftOutOutput load={() => ctx.loadOutput?.(leftOut.seq, item.id) ?? Promise.reject(new Error("Unavailable."))} />
          : <ToolOutput output={output} errorText={item.result?.isError ? item.result.text : undefined} />}
        {(!item.result || (!output && !item.result.isError)) && <div className="h-3" />}
      </ToolContent>
      {!ctx.remote && images.length > 0 && <ToolImages images={images} label={label} />}
      {approval && <PendingApproval request={approval} who={who} />}
    </Tool>
  );
}

/** What the thread in a tool call's "… by" line did: a watcher answered its approval or question. */
function answeredLabel(question: boolean, denied: boolean): string {
  if (question) return denied ? "Dismissed by" : "Answered by";
  return denied ? "Denied by" : "Approved by";
}

/** A question waits for an answer, not an approval. A thread that watches this one can dismiss it. */
function questionStatus(state: ToolState, result = "") {
  if (state === "approval-requested") return <StatusBadge label="Needs answer" icon={<MessageCircleQuestion className="size-3.5 text-warning" />} />;
  if (state === "output-denied") return <StatusBadge label="Dismissed" icon={<XCircle className="size-3.5 text-muted-foreground" />} />;
  if (isPutOff(result)) return <StatusBadge label="Put off" icon={<Clock className="size-3.5 text-muted-foreground" />} />;
  return null;
}

/** Marks a call that the "Risky actions in Bypass" setting, or once sleep mode, answered, so it ran (or didn't) unseen. */
function AutoAnsweredBadge({ auto }: { auto: AutoAnswer }) {
  const approved = auto !== "rejected";
  return (
    <span title={auto === "asleep" ? "This call needed your approval. Sleep mode, since removed from Nimis, allowed it while you were away." : `A safety or sandbox check asked about this call, and the "Risky actions in Bypass" setting ${approved ? "approved" : "rejected"} it without asking you.`}>
      <StatusBadge
        label={approved ? "Auto-approved" : "Auto-rejected"}
        icon={approved ? <ShieldCheck className="size-3.5 text-warning" /> : <ShieldX className="size-3.5 text-warning" />}
      />
    </span>
  );
}

function SetupCard({ at, lines, failed, active }: { at?: number; lines: { stream: string; text: string }[]; failed: boolean; active: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const lastInfo = lines.findLast((l) => l.stream === "info")?.text ?? "";
  const state: ToolState = active ? "input-available" : failed ? "output-error" : "output-available";
  const title = active ? "Setting up worktree" : failed ? "Worktree setup failed" : "Worktree ready";
  return (
    <Tool open={open ?? (active || failed)} onOpenChange={setOpen}>
      <ToolHeader title={title} summary={lastInfo} state={state} icon={FolderGit2} badge={<HoverTime at={at} />} />
      <ToolContent className="p-3">
        <pre className="max-h-80 overflow-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
          {lines.map((l, i) => (
            <span key={i} className={l.stream === "info" ? "text-info" : l.stream === "stderr" ? "text-warning" : "text-muted-foreground"}>
              {l.stream === "info" ? `› ${l.text}\n` : l.text}
            </span>
          ))}
        </pre>
      </ToolContent>
    </Tool>
  );
}

function formatDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

/**
 * Where each thread was left, for this session: "bottom" when it was following the end, else its
 * scrollTop and the range it had mounted, so the same rows are there to scroll back to.
 * Threads with no entry open at the bottom.
 */
const savedScroll = new Map<string, "bottom" | ({ top: number } & HistoryWindow)>();

/**
 * Puts a thread back where it was when it was last open, or at the bottom, before the first
 * paint, and records where it's left when it closes.
 */
function ScrollMemory({ threadId, range, rows, onFollow }: { threadId: string; range: HistoryWindow; rows: number; onFollow: (following: boolean) => void }) {
  const { position, moveTo, isAtBottom } = useConversation();
  useLayoutEffect(() => onFollow(isAtBottom), [isAtBottom, onFollow]);
  const rangeRef = useRef({ range, rows });
  rangeRef.current = { range, rows };
  useLayoutEffect(() => {
    const saved = savedScroll.get(threadId) ?? "bottom";
    moveTo(saved === "bottom" ? saved : saved.top);
    return () => {
      const { top, following } = position.current;
      const { range: { from, to }, rows } = rangeRef.current;
      // Don't mount everything received in the background when restoring a page.
      savedScroll.set(threadId, following && to === undefined ? "bottom" : { top, from, to: to ?? rows });
    };
  }, [threadId, moveTo, position]);
  return null;
}

/** A message to show in a thread: the event it was stored in. A new object each time it's asked for. */
export type MessageFocus = { seq: number; source?: Source; turn?: true; match?: MatchTarget };

const FOCUS_RING = ["rounded-lg", "ring-2", "ring-info/50", "ring-offset-4", "ring-offset-background"];

/**
 * Scrolls the timeline to the message `focus` names and rings it for a moment, after ScrollMemory
 * has put the thread back where it was. Its first block, when it has several; nothing if it's gone.
 */
function ScrollToMessage({ focus, absent = false }: { focus: MessageFocus | undefined; absent?: boolean }) {
  // The Range is tied to the old DOM nodes. On return, highlight the new
  // nodes without bringing the reader back to the selected match.
  const evicted = useRef<MessageFocus>(undefined);
  const { scrollRef, moveTo } = useConversation();
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !focus) return;
    if (absent) {
      evicted.current = focus;
      return;
    }
    const returning = evicted.current === focus;
    const block = focus.source?.reveal ? focus.source.key : focus.match?.key.includes(".") ? focus.match.key : null;
    const el = scroller.querySelector<HTMLElement>(block
      ? `[data-source="${block}"]` : `[data-seq="${focus.seq}"]`);
    if (!el) return;
    const place = () => {
      const range = focus.match && matchRange(el, focus.match);
      if (range && CSS.highlights) CSS.highlights.set("chat-match", new Highlight(range));
      const code = range?.startContainer.parentElement?.closest('[data-streamdown="code-block"]');
      // Wide code and tables can scroll independently of the conversation.
      for (let pane = range?.startContainer.parentElement; range && pane && pane !== el; pane = pane.parentElement) {
        if (pane.scrollWidth <= pane.clientWidth || !["auto", "scroll"].includes(getComputedStyle(pane).overflowX)) continue;
        const hit = range.getBoundingClientRect();
        const bounds = pane.getBoundingClientRect();
        if (hit.left < bounds.left || hit.right > bounds.right) {
          pane.scrollLeft += hit.left - bounds.left - Math.max(0, (pane.clientWidth - hit.width) / 2);
        }
      }
      if (returning) return code;
      const box = (range ?? el).getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      // Centred, or its top a little below the top when it's taller than the view.
      const offset = box.height > view.height - 48 ? 24 : (view.height - box.height) / 2;
      moveTo(scroller.scrollTop + box.top - view.top - offset);
      return code;
    };
    const code = place();
    // Streamdown replaces the initial code text when its lazy highlighter loads.
    // Ignore the toolbar and other blocks so a copy action can't pull us back.
    const observer = code ? new MutationObserver(records => {
      if (records.some(({ target }) => target === code ||
          (target instanceof Element && target.closest('[data-streamdown="code-block-body"]')))) place();
    }) : undefined;
    if (code) observer?.observe(code, { childList: true, subtree: true });
    // Again once the markdown inside it and above it has had a frame to lay out.
    const frame = requestAnimationFrame(() => {
      place();
      if (focus.source || focus.turn) {
        el.tabIndex = -1;
        el.focus({ preventScroll: true });
      }
    });
    // The bubble, not the row: a user's message is narrower than the row it's in, and its text comes
    // after any attachments. Not a reply's forks, which come after its text.
    const ringed = focus.source ? el : el.querySelector(":scope > [data-quotable]") ?? [...el.children].findLast((child) => !child.hasAttribute("data-unringed")) ?? el;
    if (!returning) ringed.classList.add(...FOCUS_RING);
    const timer = setTimeout(() => ringed.classList.remove(...FOCUS_RING), 2000);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      if (focus.match) CSS.highlights?.delete("chat-match");
      ringed.classList.remove(...FOCUS_RING);
    };
  }, [focus, absent, scrollRef, moveTo]);
  return null;
}

/** Shows the end once the thread has just been rolled back, where that says so and can be undone. */
function ShowRollback({ last, latest }: { last: StoredEvent | undefined; latest: () => void }) {
  const { moveTo } = useConversation();
  const seq = last?.event.kind === "rolled-back" && Date.now() - last.at < 5000 ? last.seq : null;
  useEffect(() => {
    if (seq !== null) { latest(); moveTo("bottom"); }
  }, [seq, moveTo, latest]);
  return null;
}

/** Keep a visible row stationary across a page change, even when the far
 * end is trimmed too. Native scroll anchoring may already have moved it. */
function PageEdge({ earlier, onMore }: { earlier?: boolean; onMore: () => void }) {
  const { scrollRef, contentRef, moveTo } = useConversation();
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    const target = sentinel.current;
    if (!el || !content || !target) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting) || !el.clientHeight) return;
      const view = el.getBoundingClientRect();
      const visible = [...content.children].flatMap(child => {
        const { top, bottom } = child.getBoundingClientRect();
        return bottom > view.top && top < view.bottom && child !== target ? [{ child, top }] : [];
      });
      const top = el.scrollTop;
      const height = el.scrollHeight;
      flushSync(onMore);
      const anchor = visible.find(({ child }) => content.contains(child));
      moveTo(anchor ? el.scrollTop + anchor.child.getBoundingClientRect().top - anchor.top
        : top + (earlier ? el.scrollHeight - height : 0));
    }, { root: el, rootMargin: earlier ? "700px 0px 0px" : "0px 0px 700px" });
    observer.observe(target);
    return () => {
      observer.takeRecords();
      observer.disconnect();
    };
  }, [scrollRef, contentRef, moveTo, earlier, onMore]);
  return <div ref={sentinel} aria-hidden className="h-px shrink-0" />;
}

/**
 * A thread's chat. Memoized, with props its parent keeps stable, so that typing in the composer or
 * an update to another thread doesn't re-render every message and tool call in it.
 */
export const Timeline = memo(function Timeline({
  threadId,
  assistantId: homeId,
  paired,
  agent,
  loaded,
  missing,
  gaps,
  onRetry,
  events,
  approvals,
  running,
  waiting,
  compacting,
  settingUp,
  onError,
  loadOutput,
  focus: search,
  gallery,
  forkSeqs,
  forks,
  onFork,
  rollbackSeqs = NONE,
  undoSeq = null,
  onRollBack,
  turns,
  onOpenTurn,
  onDraftReply,
  onReply,
  onResend,
  queuedResends,
  onOpenThread,
  onOpenLocal,
  openAgent,
  onOpenAgent,
  agentPanel,
  title,
  readAloud,
  autoReadAllowed = true,
  collapseToolCalls = "routine",
  intermediateText = "show",
  asked,
}: {
  asked?: Asked;
  threadId: string;
  assistantId?: string;
  /** Only given by the simpler page for an older linked computer (see PairedConversation). */
  paired?: { partial: string | null; tasks: ReadonlySet<string> };
  /** The thread's title, which Read aloud's player shows. */
  title: string;
  /** Whether replies can be read aloud (on in Settings). */
  readAloud: boolean;
  autoReadAllowed?: boolean;
  collapseToolCalls: Settings["collapseToolCalls"] | undefined;
  intermediateText?: Settings["intermediateText"];
  /** What the thread's agent is called ("Claude", "Codex"). */
  agent: string;
  /** Whether the thread's stored events have arrived yet. */
  loaded: boolean;
  /** Why its earlier messages couldn't be loaded, and how to try again (undefined while it does). */
  missing?: string | null;
  /** Where messages may be missing further on, which onRetry gets too. */
  gaps?: Gaps | null;
  onRetry?: () => void;
  /** Shows an error from a sub-agent control. */
  onError: (err: unknown) => void;
  /** Fetches tool output the events left out; undefined for ones that never do, an older linked computer's. */
  loadOutput: LoadOutput | undefined;
  events: StoredEvent[];
  approvals: ApprovalRequest[];
  running: boolean;
  /** Why it isn't working yet, while it waits to be resumed after a restart. */
  waiting?: string;
  /** Whether the thread's session is compacting its conversation right now. */
  compacting: boolean;
  settingUp: boolean;
  /** A message to scroll to and point out (see MessageFocus). */
  focus?: MessageFocus;
  gallery?: (source?: Source) => void;
  /** The replies a fork can start after (see forkPoints), by seq. */
  forkSeqs: ReadonlySet<number>;
  /** The thread's forks, shown under the replies they were forked after. */
  forks: ForkRef[];
  /** Starts a fork after the reply at `seq`. */
  onFork: (seq: number) => void;
  /** The replies the thread can be rolled back to (see rollbackPoints), and its last rollback if that can be undone, by seq. */
  rollbackSeqs?: ReadonlySet<number>;
  undoSeq?: number | null;
  /** Asks about rolling back to the reply, or undoing the rollback, at `seq`. */
  onRollBack?: (seq: number) => void;
  /** What the thread's turns changed, and showing one's changes by the seq of the event that ended it. */
  turns?: TurnChanges[];
  onOpenTurn?: (seq: number) => void;
  onDraftReply?: (text: string) => void;
  /** Sends a message again that the agent never read, and says whether it did; undefined while the thread can't be written to. */
  onResend?: (uuid: string) => Promise<boolean>;
  /** See queuedResends. */
  queuedResends?: string;
  /** Starts a reply to a message; undefined while the thread can't be written to. */
  onReply?: (ref: MessageRef) => void;
  onOpenLocal: (url: string) => void;
  onOpenThread: (threadId: string) => void;
  /** The tool use id of the sub-agent whose chat is open in its panel. */
  openAgent: string | null;
  /** Opens a sub-agent's chat in its panel. Stable, like the other callbacks. */
  onOpenAgent: (toolUseId: string) => void;
  /** Where the open sub-agent's header and chat go, once its panel is on screen. */
  agentPanel: SubagentPanelTargets | null;
}) {
  const denials = useMemo(() => new Map<string, string>(), [threadId]);
  useEffect(() => {
    for (const id of denials.keys()) if (!approvals.some(a => a.id === id)) denials.delete(id);
  }, [approvals, denials]);
  const localTasks = useLiveTasks(paired ? null : threadId);
  const liveTasks = paired?.tasks ?? localTasks;
  const remote = !!paired;
  const assistantId = useLocalMemoryOwner(remote ? undefined : homeId);
  // Derived once per change of events or approvals, not on every streamed chunk.
  const { timeline, lastSetupKey, turnStart, turnStartSeq } = useMemo(() => {
    const timeline = buildTimeline(events, liveTasks, gaps?.after);
    const turnStart = currentTurnStart(timeline.items);
    return {
      timeline,
      lastSetupKey: timeline.items.findLast((i) => i.kind === "setup")?.key,
      turnStart,
      turnStartSeq: turnStart < 0 ? -1 : Number.parseInt(timeline.items[turnStart].key, 10),
    };
  }, [events, liveTasks, gaps]);
  // Each reply a fork can start from shows Fork under its last block.
  const forkAnchors = useMemo(() => anchorsFor(timeline.items, forkSeqs), [timeline, forkSeqs]);
  const rollbackAnchors = useMemo(() => anchorsFor(timeline.items, rollbackSeqs), [timeline, rollbackSeqs]);
  const undone = useMemo(() => undoneIn(events), [events]);
  // Each reply that ends a turn can be read aloud, from under its last block.
  const replies = useMemo(() => (readAloud ? turnReplies(events) : []), [events, readAloud]);
  const readAnchors = useMemo(() => {
    const bySeq = new Map(replies.map((r) => [r.seq, r]));
    return new Map([...anchorsFor(timeline.items, new Set(bySeq.keys()))].map(([key, seq]) => [key, bySeq.get(seq)!]));
  }, [timeline, replies]);
  // A failed load counts as loaded, so approvals show, but what starts from the history waits for it.
  const historyIn = loaded && !missing;
  useAutoRead(threadId, title, replies, historyIn && readAloud && autoReadAllowed);

  // Keep explicit choices for this thread view, even when an approval moves from a
  // standalone card to its tool row or a sub-agent panel remounts.
  const [toolOverrides, setToolOverrides] = useState(() => new Map<string, boolean>());
  // Track disclosure by member so a growing run or a late approval splitting it keeps the
  // user's choice. Opening a single call also keeps it visible if a second one arrives.
  const [revealed, setRevealed] = useState(() => new Set<string>());
  const ctx = useMemo((): Ctx => {
    function reveal(ids: string[], open: boolean) {
      setRevealed((previous) => {
        const next = new Set(previous);
        for (const id of ids) {
          if (open) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    }
    const placed = placeApprovals(timeline, approvals);
    // Once per change, not per row: the list and every card ask for these.
    const statuses = new Map(
      [...timeline.agents.values()].map((agent) => {
        const root = agentChain(timeline, agent.toolUseId)[0] ?? agent;
        return [agent, subagentStatus(agent, liveTasks, running && root.seq > turnStartSeq)];
      }),
    );
    return {
      threadId,
      assistantId,
      remote,
      agent,
      onError,
      loadOutput,
      gapReason: gaps?.reason ?? "",
      onRetry,
      timeline,
      collapseToolCalls,
      intermediateText,
      toolOverrides,
      revealed,
      reveal,
      setToolOpen: (id, open) => {
        setToolOverrides((previous) => new Map(previous).set(id, open));
      },
      approvalFor: new Map(approvals.map((a) => [a.toolUseId, a])),
      approvalsOn: placed.byAgent,
      statusOf: (agent) => statuses.get(agent) ?? "interrupted",
      open: onOpenAgent,
      openAgent,
      orphanApprovals: placed.orphans,
      forkAnchors,
      readAnchors,
      title,
      forksAt: forksByReply(forks),
      onFork,
      rollbackAnchors,
      undone,
      undoSeq,
      onRollBack,
      turnLink: (key) => <TurnLink turn={turns?.find((t) => t.seq === Number(key))} onOpen={onOpenTurn} />,
      onDraftReply,
      // Not on the simpler page for an older computer's threads (see PairedConversation).
      quote: remote ? undefined : (seq, selected) => quoteMessage({ threadId: ownId(threadId), title, agent, events }, seq, selected),
      onReply,
      onResend,
      queuedResends,
      onOpenThread,
      onOpenLocal,
    };
  }, [events, gaps, onRetry, assistantId, remote, collapseToolCalls, intermediateText, toolOverrides, revealed, threadId, agent, onError, loadOutput, timeline, approvals, liveTasks, running, turnStartSeq, forkAnchors, readAnchors, title, forks, onFork, rollbackAnchors, undone, undoSeq, onRollBack, turns, onOpenTurn, onDraftReply, onReply, onResend, queuedResends, onOpenThread, onOpenLocal, onOpenAgent, openAgent]);

  // Keep the window pinned across live updates. A jump resets it once,
  // so scrolling away from a selected match can evict that row again.
  const rows = timeline.items.length;
  const [following, setFollowing] = useState(true);
  const [pinned, setPinned] = useState<{ range: HistoryWindow; rows: number }>();
  const pin = useCallback((range: HistoryWindow) => setPinned({ range, rows }), [rows]);
  const range: HistoryWindow = !historyIn ? { from: 0 } : pinned
    ? windowAfterGrowth(pinned, rows, following)
    : restoredWindow(rows, savedScroll.get(threadId));
  const { from } = range;
  const to = range.to !== undefined && range.to < timeline.items.length ? range.to : undefined;
  const liveAfter = running ? turnStart : null;
  const pages = useMemo(() => historyPages(timeline.items, liveAfter, intermediateText), [timeline.items, liveAfter, intermediateText]);
  const page = useCallback((target: number | "earlier" | "later") => pin(pages({ from, to }, target)), [pin, pages, from, to]);
  const earlier = useCallback(() => page("earlier"), [page]);
  const later = useCallback(() => page("later"), [page]);
  const latest = useCallback(() => pin({ from: firstShownRow(rows, "bottom") }), [pin, rows]);
  if (historyIn && range !== pinned?.range) pin(range);
  const nav = useChatNavigation(timeline.items, search, openAgent);
  const { target } = nav;
  const focus = target?.source?.agent ? undefined : target;
  const focusRow = useMemo(() => {
    const row = focus?.match?.key ?? focus?.source?.row;
    if (row) return timeline.items.findIndex(i => i.key === row);
    return focus ? rowOfMessage(timeline.items, focus.seq) : -1;
  }, [focus, timeline.items]);
  // Mount a new target before ScrollToMessage runs. Include the whole
  // activity for a folded match, even if the initial page cut it in two.
  const [shownFocus, setShownFocus] = useState<MessageFocus>();
  if (loaded && focus !== shownFocus && (!focus || focusRow >= 0)) {
    setShownFocus(focus);
    if (focus && (focusRow < from || focusRow >= (to ?? Infinity) ||
        (focus.match && intermediateText !== "show" && from && timeline.items[focusRow].kind === "assistant-text"))) page(focusRow);
    if (focus && !focus.source && intermediateText !== "show") {
      const ids = (focus.match ? [timeline.items[focusRow]] : timeline.items).flatMap((item) =>
        item.kind === "assistant-text" && Number.parseInt(item.key, 10) === focus.seq ? [disclosureId(item)] : []);
      if (ids.length) ctx.reveal(ids, true);
    }
  }
  // Under the rows that asked, or at the end when those aren't mounted. One shown there stays once it's answered.
  const atEnd = useRef(new Set<string>());
  const cards = useMemo(() => {
    if (!asked) return undefined;
    const shown = new Map<string, CardItem>();
    const card = (item: CardItem) => {
      shown.set(item.id, item);
      return <div key={item.id} className="overflow-hidden rounded-lg border bg-card text-card-foreground *:border-t-0"><ItemCard item={item} actions={asked.actions} who={agent} /></div>;
    };
    const { byCall, rest } = placeAsked(timeline, asked.items, from, (item) => unfinished(item) || atEnd.current.has(item.id), to);
    for (const { id } of rest) atEnd.current.add(id);
    return { shown, byCall: new Map([...byCall].map(([call, items]) => [call, items.map(card)])), rest: rest.map(card) };
  }, [asked, timeline, from, to, agent]);

  // A call that waited for an approval here counts from when it was allowed, not from when it was made.
  const allowed = useRef(new Map<string, number>());
  noteAllowed(allowed.current, approvals, Date.now());
  const current = running && !waiting ? runningCall(timeline, turnStart) : undefined;
  // Codex stops waiting for a long command and may read messages before it ends.
  const call = current && { ...current, at: allowed.current.get(current.id) ?? current.at, ...(agent === agentName("codex") && { since: 0 }) };

  const { commands } = timeline;
  const [stopping, setStopping] = useState<string | null>(null);
  const held = useLocked();
  const agents = [...timeline.agents.values()];
  const shown = openAgent ? timeline.agents.get(openAgent) : undefined;

  return (
    <DenialDrafts.Provider value={denials}>
    <div className="flex min-h-0 flex-1 flex-col">
      {gallery && !remote && <ImageGallery threadId={threadId} timeline={timeline} running={running} shown={cards?.shown}
        problem={missing ?? gaps?.reason} retry={onRetry} close={() => gallery()} jump={source => {
          if (source.reveal) ctx.reveal([source.reveal], true);
          nav.jump({ seq: parseInt(source.key, 10), source });
          gallery(source);
        }} />}
      {!remote && historyIn && <ChatNavigation nav={nav} items={timeline.items} events={events} incomplete={!!gaps} />}
      {(agents.length > 0 || commands.length > 0) && (
        <div className="mx-auto flex w-full max-w-3xl flex-wrap justify-end gap-2 px-6 pt-3 max-md:px-3">
          {!remote && commands.length > 0 && (
            <Popover>
              <PopoverTrigger asChild>
                <Button size="sm" variant="outline" className="h-7 rounded-full text-xs">
                  <SquareTerminal /> Commands ({commands.length})
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="max-h-96 w-96 max-w-[90vw] divide-y overflow-y-auto p-2">
                {commands.map(({ taskId, description, ambient, commandCwd }) => (
                  <div key={taskId} className="flex items-center gap-2 p-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <span className="text-muted-foreground">{ambient ? "Server · keeps running after completion" : "Running in background"}</span>
                      <pre className="whitespace-pre-wrap break-all">{description}</pre>
                      <span className="break-all text-muted-foreground">{commandCwd} · {taskId.slice(-8)}</span>
                    </div>
                    <Button size="xs" variant="destructive" aria-label={`Stop ${description} · ${taskId.slice(-8)}`} disabled={!!stopping || held} onClick={() => {
                      setStopping(taskId);
                      void window.nimis.stopTask(threadId, taskId).catch(onError).finally(() => setStopping(null));
                    }}>{stopping === taskId ? "Stopping…" : "Stop"}</Button>
                  </div>
                ))}
              </PopoverContent>
            </Popover>
          )}
          {agents.length > 0 && <SubagentList agents={agents} statusOf={ctx.statusOf} parentOf={(a) => (a.parentToolUseId ? timeline.agents.get(a.parentToolUseId) : undefined)} onOpen={onOpenAgent} />}
        </div>
      )}
      {/* Mounted only once the history is in, so it opens already full and ScrollMemory can place
          it before the first paint. */}
      {!loaded ? (
        <div className="min-h-0 flex-1" />
      ) : (
        <Conversation className="min-h-0">
          <ConversationContent className="see-through mx-auto max-w-3xl gap-3.5 px-6 pt-6 pb-8 max-md:px-3 max-md:pt-4">
            {missing && <LoadFailure text={`Couldn't load this thread's messages. ${missing}`} retry={onRetry} />}
            {from > 0 && <PageEdge earlier onMore={earlier} />}
            <ItemList items={timeline.items} from={from} to={to} ctx={ctx} liveAfter={liveAfter} settingUp={settingUp} lastSetupKey={lastSetupKey} cards={cards?.byCall} shown={cards?.shown} />
            {to !== undefined && <PageEdge onMore={later} />}
            {cards?.rest}
            {unmountedApprovals(timeline, approvals, from, to).map(({ request, who }) => (
              <PendingApproval key={request.id} request={request} who={who ? subagentName(who) : ctx.agent} />
            ))}
            {ctx.orphanApprovals.map((a) => (
              <div key={a.id} className="overflow-hidden rounded-lg border bg-card">
                <ToolCall item={{ key: a.id, id: a.toolUseId, name: a.toolName, input: a.input, denied: false, at: a.requestedAt }} approval={a} live ctx={ctx} />
              </div>
            ))}
            <StreamingReply hidden={to !== undefined} compact={intermediateText === "hide"} remotePartial={paired?.partial} threadId={threadId}
              status={waiting ?? (running && intermediateText === "hide" ? progressStatus(timeline.items, turnStart, revealed) : undefined)}
              call={call}
              working={running && approvals.length === 0} compacting={compacting} />
          </ConversationContent>
          {/* These place the history once, as they mount, so they wait for it. */}
          {historyIn && <ScrollMemory threadId={threadId} range={range} rows={rows} onFollow={setFollowing} />}
          {(historyIn || focus?.source) && <ScrollToMessage focus={focusRow < 0 ? undefined : focus} absent={!!focus?.match && (focusRow < from || focusRow >= (to ?? Infinity))} />}
          <ShowRollback last={events.at(-1)} latest={latest} />
          <ConversationScrollButton onClick={to === undefined ? undefined : () => flushSync(latest)} />
        </Conversation>
      )}
      {/* The panel is ThreadView's, laid out with the changes and the browser; what's in it is rendered
          here, where the sub-agents are known. */}
      {remote && shown && (
        <section className="flex min-h-0 flex-1 flex-col border-t">
          <div className="flex items-center justify-between px-4 py-2 text-sm">
            {subagentName(shown)}
            <Button variant="outline" size="sm" onClick={() => onOpenAgent("")}>Close sub-agent</Button>
          </div>
          <SubagentChat key={shown.toolUseId} agent={shown} ctx={ctx} />
        </section>
      )}
      {shown &&
        agentPanel &&
        createPortal(
          <SubagentPanelHead
            threadId={threadId}
            agent={shown}
            status={ctx.statusOf(shown)}
            chain={agentChain(timeline, shown.toolUseId)}
            onOpen={onOpenAgent}
            onError={onError}
          />,
          agentPanel.head,
        )}
      {shown && agentPanel && createPortal(<SubagentChat key={shown.toolUseId} agent={shown} ctx={ctx} focus={target?.source?.agent === shown.toolUseId ? target : undefined} />, agentPanel.body)}
    </div>
    </DenialDrafts.Provider>
  );
});

/**
 * Under a reply: its time and quoting it (`children`). Under a turn's last one also Read aloud, Fork
 * from here, Roll back to here (each shown on hover), and the forks already started from it, which open
 * them. `seq` is set when a fork can start from it, `backTo` when the thread can be rolled back to it,
 * `reply` when it can be read aloud.
 */
function ReplyActions({ at, seq, backTo, reply, ctx, children }: { children: ReactNode; at: number | undefined; seq: number | undefined; backTo: number | undefined; reply: TurnReply | undefined; ctx: Ctx }) {
  const forks = seq === undefined ? [] : (ctx.forksAt.get(seq) ?? []);
  const { onFork, onOpenThread, onRollBack } = ctx;
  return (
    <div data-unringed className="-mt-1 flex min-h-4 flex-wrap items-center gap-1 text-xs text-muted-foreground">
      <Timestamp at={at} className="mr-1" />
      {reply && <ReadAloudButton threadId={ctx.threadId} title={ctx.title} reply={reply} />}
      {forks.map((f) => (
        <Button key={f.id} variant="ghost" size="xs" className="max-w-60 text-muted-foreground" title="Open this fork" onClick={() => onOpenThread(f.id)}>
          <GitFork />
          <span className="truncate">{f.title}</span>
        </Button>
      ))}
      {seq !== undefined && (
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground opacity-0 transition-opacity group-hover/reply:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          title="Start a new thread that carries on from this reply, in a worktree of its own"
          onClick={() => onFork(seq)}
        >
          <GitFork /> Fork from here
        </Button>
      )}
      {backTo !== undefined && onRollBack && (
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground opacity-0 transition-opacity group-hover/reply:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          title="Put this thread's files and conversation back to how they were after this reply"
          onClick={() => onRollBack(backTo)}
        >
          <Undo2 /> Roll back to here
        </Button>
      )}
      {children}
    </div>
  );
}

/**
 * The reply Claude is streaming, or "Working…" while a turn runs with nothing to stream. It follows
 * the stream itself, so each streamed update re-renders only this, not the whole timeline.
 */
function StreamingReply({ hidden, remotePartial, threadId, working, compacting, compact, status, call }: {
  hidden: boolean; remotePartial?: string | null; threadId: string; compact: boolean; working: boolean; compacting: boolean; status?: string;
  /** What the agent is waiting on, said instead of the rest once it has taken a moment. */
  call?: RunningCall;
}) {
  const local = useThreadPartial(threadId);
  // Stay subscribed while browsing older pages so Jump to bottom has the latest chunk.
  if (hidden) return null;
  const partial = remotePartial === undefined ? local : remotePartial;
  if (partial && compact && !hasQuestion(partial))
    return <details className="text-sm">
      <summary className="cursor-pointer truncate text-muted-foreground">Show 1 message · {lastLine(partial)}</summary>
      <div className="whitespace-pre-wrap wrap-anywhere">{partial}</div>
    </details>;
  if (partial)
    return (
      <Message from="assistant" className="max-w-full">
        <MessageContent className="w-full">
          <MessageResponse parseMarkdownIntoBlocksFn={parseChatBlocks} components={RESPONSE_COMPONENTS} isAnimating={endsInDiagram(partial)}>{partial}</MessageResponse>
        </MessageContent>
      </Message>
    );
  // Compacting can take a minute; it runs between requests, so it never overlaps streamed text.
  const plain = status && !compacting ? <div className="truncate text-sm text-muted-foreground">{status}</div>
    : working || compacting ? (
      <Shimmer className="text-sm" duration={1.6}>
        {compacting ? "Compacting the conversation…" : "Working…"}
      </Shimmer>
    ) : null;
  // A status already says what the agent is doing.
  return call && working && !compacting && !status ? <RunningCallStatus key={call.id} call={call}>{plain}</RunningCallStatus> : plain;
}

/** How long a call runs before the end of the chat names it, so quick ones don't flash by. */
const NAME_CALL_AFTER_MS = 2000;

/** What's running and for how long, and that the messages sent since wait for it. `children` until it has taken a moment. */
function RunningCallStatus({ call: { at, text, calls, since }, children }: { call: RunningCall; children: ReactNode }) {
  const now = useNow(true);
  const [shown] = useState(Date.now);
  // Never after it was first shown, as a paired computer whose clock is ahead would have it.
  const start = Math.min(at ?? shown, shown);
  if (now - start < NAME_CALL_AFTER_MS) return children;
  return (
    <div className="flex flex-col gap-0.5 text-sm text-muted-foreground">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <Shimmer as="span" className="min-w-0 truncate" duration={1.6}>{text}</Shimmer>
        {/* The chat is a live region, which would read out every second. */}
        <span aria-live="off" className="shrink-0 tabular-nums">· {formatElapsed(now - start)}</span>
      </div>
      {since > 0 && <div className="text-xs">The agent will read {since === 1 ? "the message above" : `the ${since} messages above`} once {calls === 1 ? "this finishes or moves" : "these finish or move"} to the background.</div>}
    </div>
  );
}

/** What rendering a list of items needs beyond the items: approvals, sub-agents' status, and opening one. */
type Ctx = {
  assistantId?: string;
  /** On the simpler page for an older linked computer (see PairedConversation). For any other linked thread, `machineOf` and `Owner` tell. */
  remote: boolean;
  threadId: string;
  /** What the thread's agent is called ("Claude", "Codex"), for its approvals. */
  agent: string;
  onError: (err: unknown) => void;
  loadOutput: LoadOutput | undefined;
  /** Why messages may be missing where a "gap" row says so, and how to try again (undefined while it does). */
  gapReason: string;
  onRetry?: () => void;
  timeline: TimelineData;
  collapseToolCalls: Settings["collapseToolCalls"];
  intermediateText: Settings["intermediateText"];
  toolOverrides: ReadonlyMap<string, boolean>;
  revealed: ReadonlySet<string>;
  reveal: (ids: string[], open: boolean) => void;
  setToolOpen: (id: string, open: boolean) => void;
  approvalFor: Map<string, ApprovalRequest>;
  /** Approvals to show on this sub-agent's card (see placeApprovals). */
  approvalsOn: Map<string, AgentApproval[]>;
  statusOf: (agent: Subagent) => SubagentStatus;
  open: (toolUseId: string) => void;
  /** The sub-agent open in its panel, if any. */
  openAgent: string | null;
  /** Approvals with nowhere else to show: their tool call isn't in the timeline (yet), and no sub-agent made it. */
  orphanApprovals: ApprovalRequest[];
  /** The rows a fork can start after (the last block of a turn's last reply), with the reply's seq. */
  forkAnchors: Map<string, number>;
  /** The rows Read aloud is offered under (the last block of a turn's last reply), with the reply. */
  readAnchors: Map<string, TurnReply>;
  /** The thread's title, for Read aloud. */
  title: string;
  /** The forks started after each reply, by its seq. */
  forksAt: Map<number, ForkRef[]>;
  onFork: (seq: number) => void;
  /** As forkAnchors, for the replies the thread can be rolled back to. */
  rollbackAnchors: Map<string, number>;
  /** The stretches of events that rollbacks undid. */
  undone: ReturnType<typeof undoneIn>;
  undoSeq: number | null;
  onRollBack?: (seq: number) => void;
  /** The link to what the turn changed that the row with this key ended. */
  turnLink: (key: string) => ReactNode;
  onDraftReply?: (text: string) => void;
  /** Makes a reference to the message at `seq`, quoting `selected` or else all of it. */
  quote?: (seq: number, selected: string | null) => MessageRef | null;
  onReply?: (ref: MessageRef) => void;
  onResend?: (uuid: string) => Promise<boolean>;
  queuedResends?: string;
  onOpenLocal: (url: string) => void;
  onOpenThread: (threadId: string) => void;
};

function ToolRow({ row, ctx, renderText }: { row: Activity; ctx: Ctx; renderText: (item: Exclude<Item, { kind: "tools" }>) => ReactNode }) {
  const { live, entries } = row;
  const renderCall = (tool: ToolItem, grouped: boolean) => {
    const agent = isAgentTool(tool.name) ? ctx.timeline.agents.get(tool.id) : undefined;
    if (agent) return <SubagentCard key={tool.key} agent={agent} ctx={ctx} />;
    return <ToolCall key={tool.key} grouped={grouped} item={tool} approval={ctx.approvalFor.get(tool.id)} live={live} ctx={ctx} />;
  };
  const runs = toolRuns(entries, ctx.approvalFor, live, ctx.collapseToolCalls, ctx.approvalsOn);
  useEffect(() => {
    if (!ctx.revealed.size) return;
    const added = newlyRevealedTools(runs, ctx.revealed);
    if (added.length) ctx.reveal(added, true);
  }, [runs, ctx]);
  let divider = false;
  const rows = runs.flatMap(({ tools, entries, collapsible }): ReactNode[] => {
    if (!collapsible) return [renderCall(tools[0], false)];
    const ids = entries.map(disclosureId);
    const open = ids.some((id) => ctx.revealed.has(id));
    if (runs.length === 1 && !open) divider = true;
    // Failures show inside the expanded group, on each call, not on the collapsed row.
    const running = tools.some((tool) => {
      const agent = ctx.timeline.agents.get(tool.id);
      const state = agent ? ctx.statusOf(agent) : toolCallState(tool, false, live);
      return state === "running" || state === "input-available";
    });
    const reasoning = entries.filter(entry => !("id" in entry) && entry.kind === "reasoning").length;
    const messages = entries.length - tools.length - reasoning;
    const standalone = !tools.length && !messages;
    const first = entries[0];
    const preview = standalone && !open && !("id" in first) &&
      (ctx.intermediateText === "show" || (live && ctx.intermediateText === "after")) && first.text.trim().split("\n", 1)[0];
    const toggle = (
      <button
        key={`run-${entries[0].key}`}
        type="button"
        aria-expanded={open}
        className="flex min-h-8 w-full flex-wrap items-center gap-2 px-3 text-xs font-medium text-muted-foreground not-first:border-t hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11"
        onClick={() => ctx.reveal(ids, !open)}
      >
        <ChevronRight aria-hidden className={cn("size-3.5", open && "rotate-90")} />
        {/* A group with work in it counts its tool calls, messages and reasoning together as steps. */}
        {tools.length ? <span>{entries.length} {entries.length === 1 ? "step" : "steps"}</span> : <>
          {messages > 0 && <span>{open ? "Hide " : "Show "}{messages} {messages === 1 ? "message" : "messages"}</span>}
          {reasoning > 0 && <span>{standalone ? "Reasoning" : "· reasoning"}</span>}
        </>}
        {preview && (
          <span className="min-w-0 flex-1 truncate text-left font-normal">{preview}</span>
        )}
        {running && <><LoaderCircle aria-hidden className="size-3 animate-spin text-info" /><span className="sr-only">, running</span></>}
        {!preview && <span className="h-px flex-1 bg-border" />}
        <Timestamp at={entries[0].at} />
      </button>
    );
    if (!open) return [toggle];
    return [toggle, ...entries.map((entry) => "id" in entry ? renderCall(entry, true)
      : <div key={entry.key} className="border-t p-3">{renderText(entry)}</div>)];
  });

  return <div className={cn("overflow-hidden rounded-lg", !divider && "border bg-card")}>{rows}</div>;
}

/**
 * The rows of a chat: the thread's own, or a sub-agent's. Rows after index `liveAfter` belong to a
 * turn that is still being worked on; null when none is. A number rather than a callback, so the
 * memo can tell when it changes. Rows before `from` aren't mounted.
 */
export const ItemList = memo(function ItemList({
  items,
  from = 0,
  ctx,
  to,
  liveAfter,
  settingUp = false,
  lastSetupKey,
  days = true,
  cards,
  shown,
}: {
  shown?: ReadonlyMap<string, CardItem>;
  /** What goes under the row with each of these calls. */
  cards?: ReadonlyMap<string, ReactNode[]>;
  /** Whether day separators divide it (a sub-agent's chat, all from one turn, goes without). */
  days?: boolean;
  items: Item[];
  from?: number;
  to?: number;
  ctx: Ctx;
  liveAfter: number | null;
  settingUp?: boolean;
  lastSetupKey?: string;
}) {
  const codexModels = useCodexModels();
  // A day separator starts the list and each new day.
  const starts = useMemo(() => (days ? dayStarts(items, from, to) : new Set<string>()), [days, items, from, to]);
  // A sub-agent's messages can't be quoted: the agent has no way to read around them.
  const quotable = (seq: number) => {
    const { quote, onReply } = ctx;
    return days && quote ? { quote: (selected: string | null) => quote(seq, selected), onReply } : null;
  };
  return timelineRows(items, from, liveAfter, ctx.intermediateText, starts, to).flatMap((item) => {
    let row = item.kind === "activity" ? <ToolRow key={item.key} row={item} ctx={ctx} renderText={renderItem} /> : renderItem(item);
    if (isUndone(ctx.undone, Number.parseInt(item.key, 10))) row = <div key={item.key} data-undone className="flex min-w-0 flex-col border-l-2 pl-3 opacity-60 transition-opacity focus-within:opacity-100 hover:opacity-100">{row}</div>;
    const under = item.kind === "activity" && cards?.size ? item.entries.flatMap((entry) => ("id" in entry && cards.get(entry.id)) || []) : [];
    return [starts.has(item.key) && item.at !== undefined && <DaySeparator key={`day-${item.key}`} at={item.at} />, row, ...under];
  });

  function renderItem(item: Exclude<Item, { kind: "tools" }>): ReactNode {
    switch (item.kind) {
      case "user": {
        const updates = threadNews(item);
        const card = updates ? null : describeInput(item);
        const queued = !!item.unread && isQueuedAgain(item.unread.uuid, item, ctx.queuedResends?.split(",") ?? []);
        const unread = item.unread && <NotRead unread={item.unread} text={(card && card.kind !== "notice" ? card.body : item.text).replace(`${CHOSEN_STEP}: `, "")} queued={queued} dashboard={item.dashboardAnswers && (ctx.remote ? "the dashboard on that computer" : ["the dashboard", machineOf(ctx.threadId)].filter(Boolean).join(" on "))} edited={item.directEdit}
          onResend={canResend(item) ? ctx.onResend : undefined} />;
        if (updates) return <ThreadNews key={item.key} seq={item.key} at={item.at} sentAt={item.sentAt} updates={updates} text={item.text}>{unread}</ThreadNews>;
        const restored = item.restored && <div className="pb-0.5 text-muted-foreground">Returned to the queue</div>;
        const attachments = item.attachments && (ctx.remote
          ? <span className="text-xs text-muted-foreground">Attachments on the paired computer · {item.attachments.length}</span>
          : <AttachmentList threadId={ctx.threadId} attachments={item.attachments} large className="ml-auto justify-end" />);
        if (card?.kind === "notice") return (
          <NoticeCard key={item.key} seq={item.key} at={item.at} sentAt={item.sentAt} text={item.text} heading={card.heading} warning={card.warning}>
            {card.sender && <div className="flex min-w-0 items-center gap-1.5 pb-1 text-muted-foreground">Set up by <ThreadChip threadId={card.sender} className="text-xs" /></div>}
            <NoticeRows rows={card.rows} />
            {attachments}
            {restored}
            {unread}
          </NoticeCard>
        );
        if (card?.kind === "restored") return (
          <NoticeCard key={item.key} seq={item.key} at={item.at} sentAt={item.sentAt} heading={card.heading}>
            {card.sender && <div className="flex min-w-0 items-center gap-1.5 pb-1 text-muted-foreground">From <ThreadChip threadId={card.sender} className="text-xs" /></div>}
            <div className="pb-0.5 text-sm whitespace-pre-wrap text-foreground/85"><TextWithLinks text={card.body.trim()} /></div>
            {attachments}
            {restored}
            {unread}
          </NoticeCard>
        );
        const text = card?.body ?? item.text;
        return (
          <TimelineMessage key={item.key} from="user" className="max-w-[82%]" data-seq={item.key} quotable={quotable(Number(item.key))}>
            {(actions) => (
              <>
                {attachments}
                {text && (
                  <MessageContent data-quotable className="whitespace-pre-wrap break-words">
                    <TextWithLinks text={text} />
                  </MessageContent>
                )}
                {card && <SenderLine senderId={card.sender} />}
                <div data-unringed className="-mt-1 flex items-center gap-1 self-end">
                  {actions}
                  <Timestamp at={item.at} sentAt={item.sentAt} />
                </div>
                {unread}
              </>
            )}
          </TimelineMessage>
        );
      }
      case "assistant-text": {
        const forkSeq = ctx.forkAnchors.get(item.key);
        const reply = ctx.readAnchors.get(item.key);
        const seq = Number.parseInt(item.key, 10);
        return (
          <TimelineMessage key={item.key} from="assistant" className="group/reply max-w-full" data-source={item.key} data-seq={seq} quotable={quotable(seq)}>
            {(actions) => <>
            <div className="flex min-w-0 flex-col gap-2" data-quotable>
            {item.text && <MessageContent className="w-full">
              {onDashboard(item, shown) ? <span className="text-sm text-muted-foreground">Asked on the dashboard</span>
                : <MessageResponse parseMarkdownIntoBlocksFn={parseChatBlocks} components={RESPONSE_COMPONENTS}>{item.text}</MessageResponse>}
            </MessageContent>}
            {item.optionalQuestions?.map(({ title, options }, i) => (
              <div key={i} className="flex flex-col gap-2 rounded-md border p-3 text-sm wrap-anywhere">
                <span className="text-muted-foreground">Optional · Codex can continue</span>
                <span>{title}</span>
                {!ctx.onDraftReply && !!options?.length && (
                  <ul className="list-disc pl-5">{options.map((option, j) => <li key={j}>{option}</li>)}</ul>
                )}
                {ctx.onDraftReply && <div className="flex flex-wrap gap-2">
                  {options?.map((option, j) => (
                    <Button key={j} variant="outline" size="sm" className="h-auto max-w-full whitespace-normal" onClick={() => ctx.onDraftReply?.(withoutMentions(title + " — " + option))}>{option}</Button>
                  ))}
                  <Button variant="secondary" size="sm" onClick={() => ctx.onDraftReply?.(withoutMentions(title + " — "))}>Write a reply</Button>
                </div>}
                {ctx.onDraftReply && <span className="text-xs text-muted-foreground">Adds to your draft. Review and send in the composer.</span>}
              </div>
            ))}
            </div>
            <ReplyActions at={item.at} seq={forkSeq} backTo={ctx.rollbackAnchors.get(item.key)} reply={reply} ctx={ctx}>{actions}</ReplyActions>
            </>}
          </TimelineMessage>
        );
      }
      case "reasoning":
        return <div key={item.key} className="text-sm whitespace-pre-wrap text-muted-foreground wrap-anywhere">
          {item.text}
        </div>;
      case "gap":
        return <LoadFailure key={item.key} text={`Some messages may be missing here. ${ctx.gapReason}`} retry={ctx.onRetry} />;
      case "setup":
        return <SetupCard key={item.key} at={item.at} lines={item.lines} failed={item.failed} active={settingUp && item.key === lastSetupKey} />;
      case "linked":
        return <TimedRow key={item.key} at={item.at}><LinkedRow link={item.link} /></TimedRow>;
      case "auto-settled":
        return <TimedRow key={item.key} at={item.at}><AutoSettledRow links={item.links} /></TimedRow>;
      case "worktree-removed":
        return (
          <TimedRow key={item.key} at={item.at}>
            <div className="flex min-w-0 items-start gap-1.5 px-1 text-xs text-muted-foreground">
              <HardDrive className="mt-px size-3.25 shrink-0" />
              <span className="min-w-0">
                Removed the worktree <code className="break-all">{item.path}</code> to free disk space.
                {item.branch && (item.branchKept ? ` Its branch ${item.branch} was kept: it has commits that aren't merged.` : ` Its branch ${item.branch} was deleted.`)}
              </span>
            </div>
          </TimedRow>
        );
      case "rolled-back":
        return (
          <RolledBackRow key={item.key} item={item} link={ctx.turnLink(item.key)} onUndo={ctx.onRollBack && ctx.undoSeq === Number(item.key) ? () => ctx.onRollBack!(ctx.undoSeq!) : undefined} />
        );
      case "new-session":
      case "provider-switched":
        return (
          <div key={item.key} className="flex items-center gap-3 text-xs text-muted-foreground">
            <div className="h-px flex-1 bg-border" />
            <span className="flex items-center gap-1.5">
              {item.kind === "provider-switched" ? <ArrowRightLeft className="size-3.25" /> : <RotateCcw className="size-3.25" />}
              {item.kind === "provider-switched" ? (item.back ? "Back on " : "Continued in ") : item.toolsRefreshed ? "New session for updated tools · Limited history · " : "New session · "}
              {providerLabel(item.provider)}
              {item.model ? ` · ${modelLabel(item.model, codexModels)}` : ""}
              <DividerTime at={item.at} />
            </span>
            <div className="h-px flex-1 bg-border" />
          </div>
        );
      case "event":
        return (
          <NoticeCard key={item.key} seq={item.key} at={item.at} heading={item.heading}>
            {item.rows.length > 0 && <NoticeRows rows={item.rows} />}
          </NoticeCard>
        );
      case "error":
        return (
          <div key={item.key} className="flex flex-col items-start gap-1">
            <ErrorRow at={item.at} text={item.text} />
            {ctx.turnLink(item.key)}
          </div>
        );
      case "resumed": {
        const lost = item.lostTasks?.map((t) => t.description).join(" · ");
        return (
          <div key={item.key} className="flex flex-col gap-1 text-xs">
            <div className="flex items-center gap-2.5 text-info">
              <Separator className="flex-1" />
              <span className="flex items-center gap-1.5">
                <RotateCcw className="size-3 shrink-0" />
                {resumedLabel(item)}
                <DividerTime at={item.at} />
              </span>
              <Separator className="flex-1" />
            </div>
            {lost && (
              <p className="truncate text-center text-muted-foreground" title={lost}>
                Ended: {lost}
              </p>
            )}
            {item.leftover && <p className="text-center text-muted-foreground">{SESSION_OUTLIVED_QUIT}</p>}
          </div>
        );
      }
      case "compacted":
        return (
          <div key={item.key} className="flex items-center gap-2.5 text-xs text-muted-foreground">
            <Separator className="flex-1" />
            <span className="flex items-center gap-1.5 tabular-nums">
              <FoldVertical className="size-3 shrink-0" />
              {compactedLabel(item)}
              <DividerTime at={item.at} />
            </span>
            <Separator className="flex-1" />
          </div>
        );
      case "result": {
        const bad = !item.ok && !item.stopped;
        return (
          <div key={item.key} className={cn("flex items-center gap-2.5 text-xs tabular-nums text-muted-foreground/70", bad && "text-destructive")}>
            <Separator className="flex-1" />
            <span className="flex items-center gap-1.5">
              {item.stopped && <CircleStop className="size-3" />}
              {item.label} · {formatDuration(item.durationMs)}
              <DividerTime at={item.at} />
            </span>
            {ctx.turnLink(item.key)}
            {item.ok && ctx.assistantId &&
              <ReplyMemoryButton key={ctx.threadId} assistantId={ctx.assistantId} threadId={ctx.threadId} seq={Number(item.key)} />}
            <Separator className="flex-1" />
          </div>
        );
      }
      default: {
        const unhandled: never = item;
        return unhandled;
      }
    }
  }
});

/** A message, with the buttons and menu to quote it where it can be. */
function TimelineMessage({ quotable, children, ...props }: Omit<ComponentProps<typeof Message>, "children"> & {
  quotable: Pick<ComponentProps<typeof QuotableMessage>, "quote" | "onReply"> | null;
  children: (actions: ReactNode) => ReactNode;
}) {
  return quotable ? <QuotableMessage {...props} {...quotable}>{children}</QuotableMessage> : <Message {...props}>{children(null)}</Message>;
}

/** Under a message whose turn ended before the agent read it. `queued`: it waits in the queue to be sent again. `dashboard`: where to send an answer again instead, or change it, but for what the user `edited` into it in the queue. */
export function NotRead({ unread, text, queued, dashboard, edited, onResend }: { unread: Unread; text: string; queued: boolean; dashboard?: string; edited?: boolean; onResend?: (uuid: string) => Promise<boolean> }) {
  const waiting = !unread.resent && !queued;
  // Not what it quotes, which can be all that fits.
  const words = ownWords(text).trim().slice(0, 80);
  // Until the queue or the chat shows it was sent. Either can offer it again.
  const [sending, setSending] = useState(false);
  if (sending && !waiting) setSending(false);
  const row = useRef<HTMLDivElement>(null);
  const resend = async () => {
    setSending(true);
    if (!await onResend!(unread.uuid)) setSending(false);
    // The button went, or was disabled. Keep a keyboard's place, unless it has moved on.
    const focused = document.activeElement;
    if (focused === document.body || row.current?.contains(focused)) row.current?.focus({ preventScroll: true });
  };
  return (
    <div ref={row} tabIndex={-1} data-unringed className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 self-end text-xs text-muted-foreground">
      <span role="status"><span className={cn("font-medium", !unread.resent && "text-warning")}>Not read</span> · {unread.resent ? dashboard ? "Answered again" : "Sent again" : queued ? "Waiting in the queue to be sent again" : dashboard ? `See ${dashboard} for this answer${edited ? ", without your edit" : ""}` : "The turn ended first"}</span>
      {waiting && onResend && <Button variant="outline" size="xs" className="touch-target relative text-foreground" aria-label={words ? `Send again: ${words}` : undefined} disabled={sending} onClick={() => void resend()}>Send again</Button>}
    </div>
  );
}

function NoticeRows({ rows }: { rows: string[] }) {
  return <ul>{rows.map((row, i) => <li key={i} className="py-0.5"><TextWithLinks text={row} /></li>)}</ul>;
}

function ErrorRow({ text, at }: { text: string; at?: number }) {
  return (
    <div className="flex w-full items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm whitespace-pre-wrap break-words">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
      <span className="min-w-0 flex-1">{text}</span>
      <Timestamp at={at} className="mt-0.5" />
    </div>
  );
}

/** A tool call's time in its header, shown on hover and while it's open (a tap opens it on a phone). */
function HoverTime({ at }: { at: number | undefined }) {
  return <Timestamp at={at} className="sr-only group-hover/tool:not-sr-only group-focus-within/tool:not-sr-only group-data-[state=open]/tool:not-sr-only" />;
}

/** A divider's time, after its label: "Done · 12s · 4:29 PM". */
function DividerTime({ at }: { at: number | undefined }) {
  if (at === undefined) return null;
  return <><span aria-hidden>·</span><Timestamp at={at} className="text-xs text-inherit" /></>;
}

/** A one-line row with its time at the end. */
function TimedRow({ at, children }: { at: number | undefined; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="min-w-0 flex-1">{children}</div>
      <Timestamp at={at} />
    </div>
  );
}

const ENDED: Record<Exclude<SubagentStatus, "running">, string> = {
  completed: "Done",
  failed: "Failed",
  stopped: "Stopped before it finished",
  interrupted: "Interrupted: the session ended before it finished",
};

/** What a sub-agent is doing now, or what it came back with. */
function subagentActivity(agent: Subagent, status: SubagentStatus): string {
  if (status === "running") {
    const tool = agent.lastTool;
    if (!tool || (agent.codex && (tool.denied || isAgentTool(tool.name)))) return agent.codex ? "Working…" : "Starting…";
    const summary = toolSummary(tool.input);
    return `${tool.result ? "Thinking after" : isAgentTool(tool.name) ? "Waiting for" : "Running"} ${toolLabel(tool.name)}${summary ? `: ${summary}` : ""}`;
  }
  if (agent.error) return agent.error;
  if (status === "stopped" || status === "interrupted") return ENDED[status];
  return agent.report?.split("\n").find((l) => l.trim())?.replaceAll("`", "") ?? "";
}

/**
 * A sub-agent's tool call in a chat, laid out like a tool call's header: what it is and how it's
 * doing, then what it's doing now (or came back with), its totals and controls, and approvals it's
 * waiting on. Clicking it opens its whole chat in the sub-agent panel.
 */
function SubagentCard({ agent, ctx }: { agent: Subagent; ctx: Ctx }) {
  const status = ctx.statusOf(agent);
  const pending = ctx.approvalsOn.get(agent.toolUseId) ?? [];
  const open = () => ctx.open(agent.toolUseId);
  const approval = pending.length > 0 && !agent.ended;
  const activity = agent.codex && approval ? "Waiting for input" : subagentActivity(agent, status);
  return (
    <div className="@container not-first:border-t">
      {/* The whole row opens it, apart from its own buttons (Background, Stop). */}
      <div
        className={cn("group/agent cursor-pointer hover:bg-accent/50", ctx.openAgent === agent.toolUseId && "bg-accent/50")}
        onClick={(e) => {
          if (!(e.target as Element).closest("button")) open();
        }}
      >
        <button type="button" className="flex min-h-9 w-full items-center gap-2.5 px-3 pt-1.5 text-left text-sm" onClick={open}>
          <Bot className="size-4 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium">{subagentKind(agent)}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{agent.description}</span>
          {approval ? (
            <StatusBadge {...TOOL_STATUS["approval-requested"]} />
          ) : status === "completed" ? (
            // A finished sub-agent only needs a check mark, like a finished tool call.
            <span title="Done">{TOOL_STATUS["output-available"].icon}</span>
          ) : (
            <SubagentStatusBadge status={status} />
          )}
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" />
        </button>
        {/* In a narrow chat, what a running one is doing gets its own line, so the totals and buttons fit on the next. */}
        <div className={cn("flex min-h-7 items-center gap-2 pr-3 pb-1.5 pl-9.5 text-xs text-muted-foreground", status === "running" && "@max-lg:flex-wrap @max-lg:gap-y-0")}>
          <span className={cn("min-w-0 flex-1 truncate", status === "running" ? "font-mono @max-lg:basis-full" : "", status === "failed" && "text-destructive")}>{activity}</span>
          <Timestamp at={agent.startedAt} className="sr-only group-hover/agent:not-sr-only group-focus-within/agent:not-sr-only" />
          <SubagentStats agent={agent} status={status} className={cn("shrink-0", status === "running" && "@max-lg:min-w-0 @max-lg:flex-1")} />
          {!ctx.remote && <SubagentControls threadId={ctx.threadId} agent={agent} status={status} onError={ctx.onError} />}
        </div>
      </div>
      {pending.map(({ request, who }) => (
        <PendingApproval key={request.id} request={request} who={who ? subagentName(who) : undefined} />
      ))}
    </div>
  );
}

/** A sub-agent's whole chat: its prompt, its messages and tool calls, and how it ended. */
function SubagentChat({ agent, ctx, focus }: { agent: Subagent; ctx: Ctx; focus?: MessageFocus }) {
  const status = ctx.statusOf(agent);
  const running = status === "running";
  const progress = running && ctx.intermediateText === "hide" ? progressStatus(agent.items, agent.liveAfter ?? -1, ctx.revealed) : undefined;
  const said = agent.items.some((i) => i.kind === "assistant-text");
  return (
    <Conversation className="min-h-0">
      {/* An older linked computer's is on the page itself (see PairedConversation), not in the solid side panel. */}
      <ConversationContent className={cn("gap-3.5 px-5 pt-5 pb-8", ctx.remote && "see-through")}>
        {agent.prompt && (
          <div className="flex flex-col gap-1">
            <span className="flex items-center gap-2 text-[11px] font-medium tracking-wide text-muted-foreground/80 uppercase">
              Prompt from {agent.codex ? "Codex" : "Claude"}
              <Timestamp at={agent.startedAt} className="normal-case tracking-normal" />
            </span>
            <Message from="user" className="max-w-[92%] justify-start">
              <MessageContent className="whitespace-pre-wrap break-words">{agent.prompt}</MessageContent>
            </Message>
          </div>
        )}
        <ItemList items={agent.items} ctx={ctx} liveAfter={running ? agent.liveAfter ?? -1 : null} days={false} />
        {!said && agent.report && (
          // Sessions from before nimis asked for sub-agents' text only have their report.
          <Message from="assistant" className="max-w-full" data-source={agent.reportKey}>
            <MessageContent className="w-full">
              <MessageResponse parseMarkdownIntoBlocksFn={parseChatBlocks} components={RESPONSE_COMPONENTS}>{agent.report}</MessageResponse>
            </MessageContent>
          </Message>
        )}
        {agent.error && !running && <ErrorRow text={agent.error} />}
        {running ? (
          progress ? <div className="truncate text-sm text-muted-foreground">{progress}</div> : <Shimmer className="text-sm" duration={1.6}>Working…</Shimmer>
        ) : (
          <div className={cn("flex items-center gap-2.5 text-xs text-muted-foreground/70", status === "failed" && "text-destructive")}>
            <Separator className="flex-1" />
            <span>{ENDED[status]}</span>
            <Separator className="flex-1" />
          </div>
        )}
      </ConversationContent>
      <ScrollToMessage focus={focus} />
      <ConversationScrollButton />
    </Conversation>
  );
}
