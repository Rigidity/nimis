import { AlertCircle, Bot, CircleStop, FilePen, FileText, FolderGit2, Globe, ListTodo, Search, ShieldAlert, SquareTerminal, Wrench, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { ApprovalRequest, StoredEvent } from "@shared/types";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput, type ToolState } from "@/components/ai-elements/tool";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";

type Block = { type: string; [key: string]: unknown };
type SdkMessage = { type: string; subtype?: string; message?: { content?: string | Block[] }; [key: string]: unknown };

type ToolItem = { kind: "tool"; key: string; id: string; name: string; input: unknown; result?: { text: string; isError: boolean } };

/** A rendered row. Tool results are folded into the call they answer, and adjacent calls are grouped. */
type Item =
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant-text"; key: string; text: string }
  | ToolItem
  | { kind: "tools"; key: string; tools: ToolItem[] }
  | { kind: "setup"; key: string; lines: { stream: string; text: string }[] }
  | { kind: "error"; key: string; text: string }
  | { kind: "result"; key: string; ok: boolean; stopped: boolean; subtype: string; durationMs: number; costUsd: number; turns: number };

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c: Block) => (c.type === "text" ? String(c.text) : c.type === "image" ? "[image]" : JSON.stringify(c)))
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content, null, 2);
}

function buildItems(events: StoredEvent[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, ToolItem>();
  let stopped = false;

  for (const { seq, event } of events) {
    const key = String(seq);
    if (event.kind === "user") {
      items.push({ kind: "user", key, text: event.text });
    } else if (event.kind === "interrupted") {
      stopped = true;
    } else if (event.kind === "error") {
      items.push({ kind: "error", key, text: event.text });
    } else if (event.kind === "setup") {
      const last = items[items.length - 1];
      if (last?.kind === "setup") last.lines.push({ stream: event.stream, text: event.text });
      else items.push({ kind: "setup", key, lines: [{ stream: event.stream, text: event.text }] });
    } else {
      const m = event.message as SdkMessage;
      // Subagent traffic would interleave with the main thread; it gets its own view later.
      if (m.parent_tool_use_id) continue;
      if (m.type === "assistant" && Array.isArray(m.message?.content)) {
        m.message.content.forEach((block, i) => {
          if (block.type === "text" && String(block.text).trim()) {
            items.push({ kind: "assistant-text", key: `${key}.${i}`, text: String(block.text) });
          } else if (block.type === "tool_use") {
            const item: ToolItem = { kind: "tool", key: `${key}.${i}`, id: String(block.id), name: String(block.name), input: block.input };
            tools.set(item.id, item);
            items.push(item);
          }
        });
      } else if (m.type === "user" && Array.isArray(m.message?.content)) {
        for (const block of m.message.content) {
          if (block.type !== "tool_result") continue;
          const tool = tools.get(String(block.tool_use_id));
          if (tool) tool.result = { text: resultText(block.content), isError: Boolean(block.is_error) };
        }
      } else if (m.type === "result") {
        items.push({
          kind: "result",
          key,
          ok: m.subtype === "success",
          stopped,
          subtype: String(m.subtype),
          durationMs: Number(m.duration_ms ?? 0),
          costUsd: Number(m.total_cost_usd ?? 0),
          turns: Number(m.num_turns ?? 0),
        });
        stopped = false;
      }
    }
  }

  // Group runs of tool calls so they read as one block.
  const grouped: Item[] = [];
  for (const item of items) {
    const last = grouped[grouped.length - 1];
    if (item.kind === "tool") {
      if (last?.kind === "tools") last.tools.push(item);
      else grouped.push({ kind: "tools", key: item.key, tools: [item] });
    } else {
      grouped.push(item);
    }
  }
  return grouped;
}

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
  if (name.startsWith("mcp__")) return name.split("__").slice(1).join(" · ");
  return name;
}

/** One-line summary of a tool call's input, e.g. the command for Bash or the path for Edit. */
function toolSummary(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt;
  return typeof pick === "string" ? pick.split("\n")[0] : "";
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
  const denied = item.result?.isError && /denied|won't|rejected/i.test(item.result.text);
  const state: ToolState = approval
    ? "approval-requested"
    : !item.result
      ? // No result: still running if the thread is working, otherwise its session ended first.
        live
        ? "input-available"
        : "interrupted"
      : item.result.isError
        ? denied
          ? "output-denied"
          : "output-error"
        : "output-available";
  const command = bashCommand(item.name, item.input);
  return (
    // Open while waiting for approval so the full input is visible before deciding.
    <Tool defaultOpen={!!approval} className="rounded-none border-0 not-first:border-t">
      <ToolHeader title={toolLabel(item.name)} summary={toolSummary(item.input)} state={state} icon={TOOL_ICONS[item.name]} />
      <ToolContent>
        <ToolInput input={item.input} code={command} language="bash" />
        <ToolOutput output={item.result && !item.result.isError ? item.result.text.slice(0, 20000) || "(no output)" : undefined} errorText={item.result?.isError ? item.result.text : undefined} />
        {!item.result && <div className="h-3" />}
      </ToolContent>
      {approval && <Approval request={approval} />}
    </Tool>
  );
}

function SetupCard({ lines, active }: { lines: { stream: string; text: string }[]; active: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const failed = !active && !lines.some((l) => l.text === "Setup script finished.") && lines.some((l) => l.stream === "stderr");
  const lastInfo = [...lines].reverse().find((l) => l.stream === "info")?.text ?? "";
  const state: ToolState = active ? "input-available" : failed ? "output-error" : "output-available";
  return (
    <Tool open={open ?? active} onOpenChange={setOpen}>
      <ToolHeader title={active ? "Setting up worktree" : "Worktree ready"} summary={lastInfo} state={state} icon={FolderGit2} />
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
  const items = useMemo(() => buildItems(events), [events]);
  const lastSetupKey = [...items].reverse().find((i) => i.kind === "setup")?.key;
  const approvalFor = new Map(approvals.map((a) => [a.toolUseId, a]));
  const shownToolIds = new Set(items.flatMap((i) => (i.kind === "tools" ? i.tools.map((t) => t.id) : [])));
  // Approvals whose tool call isn't in the timeline (yet) still need somewhere to be answered.
  const orphanApprovals = approvals.filter((a) => !shownToolIds.has(a.toolUseId));
  // Only the current turn (after the last user message) can have tool calls still running.
  const currentTurnStart = items.findLastIndex((i) => i.kind === "user");

  return (
    <Conversation className="min-h-0">
      <ConversationContent className="mx-auto max-w-3xl gap-3.5 px-6 pt-6 pb-8">
        {items.map((item, index) => {
          switch (item.kind) {
            case "user":
              return (
                <Message key={item.key} from="user" className="max-w-[82%]">
                  <MessageContent className="whitespace-pre-wrap break-words">{item.text}</MessageContent>
                </Message>
              );
            case "assistant-text":
              return (
                <Message key={item.key} from="assistant" className="max-w-full">
                  <MessageContent className="w-full">
                    <MessageResponse>{item.text}</MessageResponse>
                  </MessageContent>
                </Message>
              );
            case "tools":
              return (
                <div key={item.key} className="overflow-hidden rounded-lg border bg-card">
                  {item.tools.map((t) => (
                    <ToolCall key={t.key} item={t} approval={approvalFor.get(t.id)} live={running && index > currentTurnStart} />
                  ))}
                </div>
              );
            case "tool":
              return null;
            case "setup":
              return <SetupCard key={item.key} lines={item.lines} active={settingUp && item.key === lastSetupKey} />;
            case "error":
              return (
                <div key={item.key} className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm whitespace-pre-wrap break-words">
                  <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
                  <span>{item.text}</span>
                </div>
              );
            case "result": {
              const bad = !item.ok && !item.stopped;
              const label = item.ok ? "Done" : item.stopped ? "Stopped" : `Failed (${item.subtype.replaceAll("_", " ")})`;
              return (
                <div key={item.key} className={cn("flex items-center gap-2.5 text-xs tabular-nums text-muted-foreground/70", bad && "text-destructive")}>
                  <Separator className="flex-1" />
                  <span className="flex items-center gap-1.5">
                    {item.stopped && <CircleStop className="size-3" />}
                    {label} · {formatDuration(item.durationMs)} · {item.turns} {item.turns === 1 ? "step" : "steps"} · ${item.costUsd.toFixed(2)}
                  </span>
                  <Separator className="flex-1" />
                </div>
              );
            }
          }
        })}
        {orphanApprovals.map((a) => (
          <Tool key={a.id} defaultOpen>
            <ToolHeader title={toolLabel(a.toolName)} summary={toolSummary(a.input)} state="approval-requested" icon={TOOL_ICONS[a.toolName] ?? Wrench} />
            <ToolContent>
              <ToolInput input={a.input} code={bashCommand(a.toolName, a.input)} language="bash" className="pb-3" />
            </ToolContent>
            <Approval request={a} />
          </Tool>
        ))}
        {partial && (
          <Message from="assistant" className="max-w-full">
            <MessageContent className="w-full">
              <MessageResponse>{partial}</MessageResponse>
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
