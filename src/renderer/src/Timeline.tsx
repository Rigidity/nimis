import { AlertCircle, Bot, CircleStop, FilePen, FileText, FolderGit2, Globe, ListTodo, RotateCcw, Search, ShieldAlert, SquareTerminal, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { type ApprovalRequest, BROWSER_TOOL_PREFIX, type StoredEvent } from "@shared/types";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput, type ToolState } from "@/components/ai-elements/tool";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { AutoSettledRow, LinkedRow, RESPONSE_COMPONENTS, TextWithLinks } from "./Links";
import { buildItems, currentTurnStart, type ToolItem, toolCallState, turnSpend } from "./timelineItems";

const TOOL_ICONS: Record<string, LucideIcon> = {
  Bash: SquareTerminal,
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
};

function toolLabel(name: string): string {
  // nimis's own browser tools: "Browser · click".
  if (name.startsWith(BROWSER_TOOL_PREFIX)) return `Browser · ${name.slice(BROWSER_TOOL_PREFIX.length).replaceAll("_", " ")}`;
  if (name.startsWith("mcp__")) return name.split("__").slice(1).join(" · ");
  return name;
}

function toolIcon(name: string): LucideIcon | undefined {
  return name.startsWith(BROWSER_TOOL_PREFIX) ? Globe : TOOL_ICONS[name];
}

/** One-line summary of a tool call's input, e.g. the command for Bash or the path for Edit. */
function toolSummary(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? browserSummary(i);
  return typeof pick === "string" ? pick.split("\n")[0] : "";
}

/** What a browser tool call acts on: the element, the text typed, the key or the script. */
function browserSummary(i: Record<string, unknown>): string | undefined {
  const target = i.ref ?? i.selector ?? (typeof i.x === "number" ? `(${i.x}, ${i.y})` : undefined);
  const parts = [i.action, i.text !== undefined ? JSON.stringify(i.text) : undefined, i.key, i.expression, target].filter((p) => typeof p === "string");
  return parts.length ? parts.join(" → ") : undefined;
}

function bashCommand(name: string, input: unknown): string | undefined {
  const command = (input as Record<string, unknown> | undefined)?.command;
  return name === "Bash" && typeof command === "string" ? command : undefined;
}

/** Allow/Deny controls for a pending tool call. */
function Approval({ request }: { request: ApprovalRequest }) {
  const [reason, setReason] = useState("");
  return (
    <div className="flex flex-col gap-2 border-t border-warning/30 bg-warning/10 px-3 py-2.5">
      <div className="flex items-center gap-2 text-sm font-medium">
        <ShieldAlert className="size-4 text-warning" />
        Claude wants to use {toolLabel(request.toolName)}
      </div>
      {request.reason && <div className="-mt-1 text-xs text-muted-foreground">{request.reason}</div>}
      <div className="flex items-center gap-2">
        <Input className="h-8 flex-1 bg-background" placeholder="Reason for denying (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <Button size="sm" variant="outline" className="text-destructive" onClick={() => window.nimis.resolveApproval(request.id, false, reason || undefined)}>
          Deny
        </Button>
        <Button size="sm" onClick={() => window.nimis.resolveApproval(request.id, true)}>
          Allow
        </Button>
      </div>
    </div>
  );
}

function ToolCall({ item, approval, live }: { item: ToolItem; approval?: ApprovalRequest; live: boolean }) {
  const state = toolCallState(item, !!approval, live);
  const command = bashCommand(item.name, item.input);
  return (
    // Open while waiting for approval so the full input is visible before deciding.
    <Tool defaultOpen={!!approval} className="rounded-none border-0 not-first:border-t">
      <ToolHeader title={toolLabel(item.name)} summary={toolSummary(item.input)} state={state} icon={toolIcon(item.name)} />
      <ToolContent>
        <ToolInput input={item.input} code={command} language="bash" />
        <ToolOutput output={item.result && !item.result.isError ? item.result.text.slice(0, 20000) || "(no output)" : undefined} errorText={item.result?.isError ? item.result.text : undefined} />
        {!item.result && <div className="h-3" />}
      </ToolContent>
      {approval && <Approval request={approval} />}
    </Tool>
  );
}

function SetupCard({ lines, failed, active }: { lines: { stream: string; text: string }[]; failed: boolean; active: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const lastInfo = lines.findLast((l) => l.stream === "info")?.text ?? "";
  const state: ToolState = active ? "input-available" : failed ? "output-error" : "output-available";
  const title = active ? "Setting up worktree" : failed ? "Worktree setup failed" : "Worktree ready";
  return (
    <Tool open={open ?? (active || failed)} onOpenChange={setOpen}>
      <ToolHeader title={title} summary={lastInfo} state={state} icon={FolderGit2} />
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

const SHARE_EXPLAINED =
  "Estimated from what this turn cost at API prices and how your plan usage has risen with cost in earlier turns. Usage from outside nimis can throw it off.";

function formatDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export function Timeline({
  events,
  partial,
  approvals,
  running,
  settingUp,
}: {
  events: StoredEvent[];
  /** Text Claude is streaming right now. */
  partial: string | null;
  approvals: ApprovalRequest[];
  running: boolean;
  settingUp: boolean;
}) {
  // Derived once per change of events or approvals, not on every streamed chunk.
  const { items, lastSetupKey, shownToolIds, turnStart } = useMemo(() => {
    const items = buildItems(events);
    return {
      items,
      lastSetupKey: items.findLast((i) => i.kind === "setup")?.key,
      shownToolIds: new Set(items.flatMap((i) => (i.kind === "tools" ? i.tools.map((t) => t.id) : []))),
      turnStart: currentTurnStart(items),
    };
  }, [events]);
  const { approvalFor, orphanApprovals } = useMemo(
    () => ({
      approvalFor: new Map(approvals.map((a) => [a.toolUseId, a])),
      // Approvals whose tool call isn't in the timeline (yet) still need somewhere to be answered.
      orphanApprovals: approvals.filter((a) => !shownToolIds.has(a.toolUseId)),
    }),
    [approvals, shownToolIds],
  );

  return (
    <Conversation className="min-h-0">
      <ConversationContent className="mx-auto max-w-3xl gap-3.5 px-6 pt-6 pb-8">
        {items.map((item, index) => {
          switch (item.kind) {
            case "user":
              return (
                <Message key={item.key} from="user" className="max-w-[82%]">
                  <MessageContent className="whitespace-pre-wrap break-words">
                    <TextWithLinks text={item.text} />
                  </MessageContent>
                </Message>
              );
            case "assistant-text":
              return (
                <Message key={item.key} from="assistant" className="max-w-full">
                  <MessageContent className="w-full">
                    <MessageResponse components={RESPONSE_COMPONENTS}>{item.text}</MessageResponse>
                  </MessageContent>
                </Message>
              );
            case "tools":
              return (
                <div key={item.key} className="overflow-hidden rounded-lg border bg-card">
                  {item.tools.map((t) => (
                    <ToolCall key={t.key} item={t} approval={approvalFor.get(t.id)} live={running && index > turnStart} />
                  ))}
                </div>
              );
            case "setup":
              return <SetupCard key={item.key} lines={item.lines} failed={item.failed} active={settingUp && item.key === lastSetupKey} />;
            case "linked":
              return <LinkedRow key={item.key} link={item.link} />;
            case "auto-settled":
              return <AutoSettledRow key={item.key} links={item.links} />;
            case "error":
              return (
                <div key={item.key} className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm whitespace-pre-wrap break-words">
                  <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
                  <span>{item.text}</span>
                </div>
              );
            case "resumed":
              return (
                <div key={item.key} className="flex items-center gap-2.5 text-xs text-info">
                  <Separator className="flex-1" />
                  <span className="flex items-center gap-1.5">
                    <RotateCcw className="size-3" />
                    nimis restarted during this turn and picked it up again
                  </span>
                  <Separator className="flex-1" />
                </div>
              );
            case "result": {
              const bad = !item.ok && !item.stopped;
              const spend = turnSpend(item);
              return (
                <div key={item.key} className={cn("flex items-center gap-2.5 text-xs tabular-nums text-muted-foreground/70", bad && "text-destructive")}>
                  <Separator className="flex-1" />
                  <span className="flex items-center gap-1.5" title={spend?.estimated ? SHARE_EXPLAINED : undefined}>
                    {item.stopped && <CircleStop className="size-3" />}
                    {item.label} · {formatDuration(item.durationMs)} · {item.turns} {item.turns === 1 ? "step" : "steps"}
                    {spend && ` · ${spend.text}`}
                  </span>
                  <Separator className="flex-1" />
                </div>
              );
            }
            default: {
              const unhandled: never = item;
              return unhandled;
            }
          }
        })}
        {orphanApprovals.map((a) => (
          <div key={a.id} className="overflow-hidden rounded-lg border bg-card">
            <ToolCall item={{ key: a.id, id: a.toolUseId, name: a.toolName, input: a.input, denied: false }} approval={a} live />
          </div>
        ))}
        {partial && (
          <Message from="assistant" className="max-w-full">
            <MessageContent className="w-full">
              <MessageResponse components={RESPONSE_COMPONENTS}>{partial}</MessageResponse>
            </MessageContent>
          </Message>
        )}
        {running && !partial && approvals.length === 0 && (
          <Shimmer className="text-sm" duration={1.6}>
            Working…
          </Shimmer>
        )}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}
