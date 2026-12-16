// AI Elements `tool`, adapted for nimis: a compact header with a per-tool icon and a one-line
// summary of the call, and input/output blocks that can be highlighted as shell or plain logs.

import type { ToolUIPart } from "ai";
import { CheckCircleIcon, ChevronRightIcon, CircleIcon, CircleStopIcon, ClockIcon, type LucideIcon, ShieldAlertIcon, WrenchIcon, XCircleIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import type { BundledLanguage } from "shiki";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";

/** The AI SDK's tool states, plus terminal and interruption states. */
export type ToolState = ToolUIPart["state"] | "interrupted" | "stopped" | "ended";

export type ToolProps = ComponentProps<typeof Collapsible>;

export const Tool = ({ className, ...props }: ToolProps) => (
  <Collapsible className={cn("not-prose group/tool w-full overflow-hidden rounded-lg border bg-card", className)} {...props} />
);

export const TOOL_STATUS: Record<ToolState, { label: string; icon: ReactNode }> = {
  "input-streaming": { label: "Pending", icon: <CircleIcon className="size-3.5" /> },
  // The pulse is on a wrapping span: Chromium can't animate an <svg> on the compositor, so pulsing the
  // icon itself would repaint the window on every frame while a tool runs.
  "input-available": {
    label: "Running",
    icon: (
      <span className="inline-flex animate-pulse text-info">
        <ClockIcon className="size-3.5" />
      </span>
    ),
  },
  "approval-requested": { label: "Needs approval", icon: <ShieldAlertIcon className="size-3.5 text-warning" /> },
  "approval-responded": { label: "Responded", icon: <CheckCircleIcon className="size-3.5 text-info" /> },
  "output-available": { label: "Done", icon: <CheckCircleIcon className="size-3.5 text-success" /> },
  "output-error": { label: "Error", icon: <XCircleIcon className="size-3.5 text-destructive" /> },
  "output-denied": { label: "Denied", icon: <XCircleIcon className="size-3.5 text-warning" /> },
  stopped: { label: "Stopped", icon: <CircleStopIcon className="size-3.5" /> },
  ended: { label: "Ended · exit status unknown", icon: <CircleIcon className="size-3.5" /> },
  interrupted: { label: "Interrupted", icon: <CircleStopIcon className="size-3.5" /> },
};

export type ToolHeaderProps = {
  title: string;
  state: ToolState;
  /** One line describing the call, e.g. the command or file path. */
  summary?: string;
  icon?: LucideIcon;
  /** Shown before the status, e.g. that a setting answered the call's approval. */
  badge?: ReactNode;
  /** Shown instead of the state's own status, when something says more than it does. */
  status?: ReactNode;
  className?: string;
};

/** A status pill, like the one on a tool call's header. */
export const StatusBadge = ({ label, icon }: { label: string; icon: ReactNode }) => (
  <Badge className="gap-1 rounded-full px-2 py-0 text-[11px]" variant="secondary">
    {icon}
    {label}
  </Badge>
);

export const ToolHeader = ({ className, title, state, summary, icon: Icon = WrenchIcon, badge, status: statusOverride }: ToolHeaderProps) => {
  const status = TOOL_STATUS[state];
  return (
    <CollapsibleTrigger className={cn("flex min-h-9 w-full items-center gap-2.5 px-3 text-left text-sm hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11", className)}>
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="max-w-[45%] truncate font-medium">{title}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{summary}</span>
      {badge}
      {statusOverride ||
        (state === "output-available" ? (
          // A finished call only needs a check mark; other states get a labelled badge.
          <span title={status.label}>{status.icon}</span>
        ) : (
          <StatusBadge {...status} />
        ))}
      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform group-data-[state=open]/tool:rotate-90" />
    </CollapsibleTrigger>
  );
};

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "border-t text-popover-foreground outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
);

const sectionTitle = "text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80";

export type ToolInputProps = ComponentProps<"div"> & {
  input: ToolUIPart["input"];
  /** Show this instead of the JSON input, e.g. a Bash command. */
  code?: string;
  language?: BundledLanguage;
};

export const ToolInput = ({ className, input, code, language = "json", ...props }: ToolInputProps) => (
  <div className={cn("space-y-1.5 overflow-hidden px-3 pt-3", className)} {...props}>
    <h4 className={sectionTitle}>Input</h4>
    <CodeBlock code={code ?? JSON.stringify(input, null, 2)} language={code ? language : "json"} />
  </div>
);

export type ToolOutputProps = ComponentProps<"div"> & {
  output?: string;
  errorText?: string;
};

export const ToolOutput = ({ className, output, errorText, ...props }: ToolOutputProps) => {
  if (!(output || errorText)) return null;
  return (
    <div className={cn("space-y-1.5 px-3 pt-3 pb-3", className)} {...props}>
      <h4 className={sectionTitle}>{errorText ? "Error" : "Output"}</h4>
      {errorText ? (
        <pre className="max-h-80 overflow-auto rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 font-mono text-xs whitespace-pre-wrap text-destructive">
          {errorText}
        </pre>
      ) : (
        <CodeBlock code={output!} language="log" />
      )}
    </div>
  );
};
