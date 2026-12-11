// nimis's own MCP server, given to every thread's session so its agent can see and steer other
// threads and link what it works on. The SDK names the tools `mcp__nimis__<name>`.
//
// The tools are plain handlers over the Backend (see TOOLS), so tests and the fake agent call the
// same code the real session does, through `NimisMcp.call`.

import { createSdkMcpServer, type McpSdkServerConfigWithInstance, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { formatPercent, isBusy, type StoredEvent, type Thread, type ThreadLink, usageAt, usageWindowLabel } from "@shared/types";
import type { Backend } from "./backend";

/** The server's name in `mcpServers`, and so the middle of its tools' names. */
export const NIMIS_SERVER = "nimis";

/** A tool's result as MCP returns it: text, flagged when the call failed. */
export type NimisToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** nimis's tools for one thread's session. */
export interface NimisMcp {
  /** A new in-process MCP server for the session; each session gets its own. */
  server(): McpSdkServerConfigWithInstance;
  /** Calls a tool by its short name ("list_threads"), validating the input as the server does. */
  call(name: string, input: Record<string, unknown>): Promise<NimisToolResult>;
}

/** What a tool's handler gets: the backend, and the thread whose session called it. */
interface Caller {
  backend: Backend;
  threadId: string;
}

interface ToolDef<S extends z.ZodRawShape> {
  description: string;
  shape: S;
  /** Reads only. Sets the MCP readOnlyHint; otherwise it may change things (destructive if `destructive`). */
  readOnly?: boolean;
  destructive?: boolean;
  /** Returns text, or anything else to send as JSON. Throws to report an error to the agent. */
  run(caller: Caller, args: z.infer<z.ZodObject<S>>): unknown;
}

function def<S extends z.ZodRawShape>(d: ToolDef<S>): ToolDef<S> {
  return d;
}

/** How much of each message get_thread shows. */
const RECENT_MESSAGES = 6;
const RECENT_CHARS = 400;

const threadId = z.string().describe("The thread's id, from list_threads or current_thread.");
const optionalThreadId = z.string().optional().describe("The thread's id. Defaults to the calling thread.");
const linkName = z
  .string()
  .describe('The link, by its ref as get_thread shows it ("owner/repo#12", "ABC-123", or "#12" when only one link has that number).');
const role = z.enum(["implementing", "reviewing"]);

const TOOLS = {
  current_thread: def({
    description: "Shows the thread you are running in: its id, title, project, status, branch and links.",
    shape: {},
    readOnly: true,
    run: ({ backend, threadId }) => threadDetails(backend, mustThread(backend, threadId), threadId, false),
  }),

  list_projects: def({
    description: "Lists nimis's projects (git repositories): id, name, path, and how many active (unsettled) threads each has.",
    shape: {},
    readOnly: true,
    run: ({ backend }) => {
      const threads = backend.listThreads();
      return backend.listProjects().map((p) => ({
        id: p.id,
        name: p.name,
        path: p.path,
        activeThreads: threads.filter((t) => t.projectId === p.id && t.settledAt === null).length,
      }));
    },
  }),

  list_threads: def({
    description:
      "Lists nimis threads, newest activity first: id, title, project, status (idle, running, awaiting-approval, error, creating, setting-up), branch and links. Settled threads (ones the user is done with) are left out unless includeSettled is true.",
    shape: {
      project: z.string().optional().describe("Only this project's threads (its id or name)."),
      includeSettled: z.boolean().optional().describe("Include settled threads too."),
    },
    readOnly: true,
    run: ({ backend, threadId }, args) => {
      const projectId = args.project === undefined ? undefined : mustProject(backend, args.project).id;
      return backend
        .listThreads(projectId)
        .filter((t) => args.includeSettled || t.settledAt === null)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((t) => threadSummary(backend, t, threadId));
    },
  }),

  get_thread: def({
    description:
      "Shows one thread in detail: its status, model, links (with titles, states and URLs) and its last few messages, shortened. Use it to see what another thread is doing or has found.",
    shape: { threadId },
    readOnly: true,
    run: ({ backend, threadId: self }, args) => threadDetails(backend, mustThread(backend, args.threadId), self, true),
  }),

  create_thread: def({
    description:
      "Starts a new thread: a separate Claude Code session that works on `prompt` on its own, by default in a new git worktree and branch. It uses the user's default permission mode. Returns its id; follow it with get_thread. It spends the user's usage like any session, so start one only when the work calls for it.",
    shape: {
      prompt: z.string().describe("The first message: what the new thread should do. Make it self-contained; the new thread can't see this one."),
      project: z.string().optional().describe("The project (id or name) to start it in. Defaults to this thread's project."),
      title: z.string().optional().describe("A title for the thread. Without one, nimis names it."),
      workspace: z
        .enum(["worktree", "local"])
        .optional()
        .describe('"worktree" (default) gives it its own branch and worktree; "local" runs it in the project\'s main checkout, next to the user\'s own work.'),
      model: z.string().optional().describe("A Claude model id, like claude-sonnet-5-5. Defaults to the user's default model."),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("Reasoning effort. Defaults to the user's default."),
    },
    run: async ({ backend, threadId }, args) => {
      const self = mustThread(backend, threadId);
      const project = args.project === undefined ? backend.listProjects().find((p) => p.id === self.projectId) : mustProject(backend, args.project);
      if (!project) throw new Error("This thread's project is gone; name a project.");
      const thread = await backend.createThread({
        projectId: project.id,
        prompt: withSender(args.prompt, self.id),
        title: args.title,
        workspace: args.workspace ?? "worktree",
        model: args.model,
        effort: args.effort,
      });
      return { id: thread.id, title: thread.title, project: project.name, status: thread.status };
    },
  }),

  send_message: def({
    description:
      "Sends a message to another thread, as if the user wrote it (it notes which thread sent it). A thread that's working gets it after its current turn; a settled one is taken back. Not for replying just to acknowledge a message.",
    shape: { threadId, text: z.string().describe("The message.") },
    run: ({ backend, threadId: self }, args) => {
      if (args.threadId === self) throw new Error("A thread can't send a message to itself.");
      const target = mustThread(backend, args.threadId);
      const wasBusy = isBusy(target.status);
      backend.sendMessage(target.id, withSender(args.text, self));
      return wasBusy ? "Queued: the thread gets it when its current turn ends." : "Sent.";
    },
  }),

  interrupt_thread: def({
    description: "Stops another thread's current turn, like the user pressing Stop. Its session stays open for further messages.",
    shape: { threadId },
    destructive: true,
    run: async ({ backend, threadId: self }, args) => {
      if (args.threadId === self) throw new Error("A thread can't interrupt itself; end your turn instead.");
      const target = mustThread(backend, args.threadId);
      if (!isBusy(target.status)) return `Nothing to stop: the thread is ${target.status}.`;
      await backend.interruptThread(target.id);
      return "Stopped its current turn.";
    },
  }),

  settle_thread: def({
    description:
      "Settles a thread the work is done with: its session stops (cutting off a turn in progress) and it moves to its project's settled threads, which nimis may clean up later. Settling the calling thread takes effect once its current turn ends.",
    shape: { threadId: optionalThreadId },
    destructive: true,
    run: async ({ backend, threadId: self }, args) => {
      const target = mustThread(backend, args.threadId ?? self);
      if (target.settledAt !== null) return "Already settled.";
      if (target.id === self) {
        await backend.settleWhenTurnEnds(self);
        return "This thread will be settled when its current turn ends.";
      }
      await backend.settleThread(target.id);
      return "Settled.";
    },
  }),

  unsettle_thread: def({
    description: "Takes a settled thread back into its project's active threads. It doesn't send it anything.",
    shape: { threadId },
    run: ({ backend }, args) => {
      const target = mustThread(backend, args.threadId);
      if (target.settledAt === null) return "It isn't settled.";
      backend.unsettleThread(target.id);
      return "Unsettled.";
    },
  }),

  rename_thread: def({
    description: "Renames a thread. nimis then stops naming it automatically. An empty title hands naming back to nimis.",
    shape: { threadId: optionalThreadId, title: z.string().describe("The new title.") },
    run: async ({ backend, threadId: self }, args) => {
      const target = mustThread(backend, args.threadId ?? self);
      await backend.renameThread(target.id, args.title);
      return args.title.trim() ? "Renamed." : "nimis will name it again.";
    },
  }),

  link: def({
    description:
      'Links a GitHub issue or PR, or a Jira ticket, to a thread, saying whether the thread is implementing it or reviewing it. Takes a URL, "owner/repo#12", "#12" (in the project\'s GitHub repository) or a Jira key. nimis links much of this on its own; use this for what it missed or got wrong. Linking one that was removed brings it back.',
    shape: {
      target: z.string().describe("A GitHub issue or PR URL, owner/repo#12, #12, a Jira URL or a Jira key like ABC-123."),
      role: role.optional().describe("What the thread does with it. A new link defaults to implementing; an existing one keeps its role."),
      threadId: optionalThreadId,
    },
    run: async ({ backend, threadId: self }, args) => {
      const link = await backend.addLink(args.threadId ?? self, args.target, args.role, "agent");
      return linkDetails(link);
    },
  }),

  unlink: def({
    description: "Removes a link from a thread. nimis won't link it again on its own.",
    shape: { link: linkName, threadId: optionalThreadId },
    run: ({ backend, threadId: self }, args) => {
      const thread = mustThread(backend, args.threadId ?? self);
      const link = findLink(thread, args.link);
      backend.removeLink(thread.id, link.id, "agent");
      return `Removed ${link.ref}.`;
    },
  }),

  set_link_role: def({
    description: "Changes whether a thread is implementing or reviewing one of its links. nimis's own detection then leaves that link alone.",
    shape: { link: linkName, role, threadId: optionalThreadId },
    run: ({ backend, threadId: self }, args) => {
      const thread = mustThread(backend, args.threadId ?? self);
      const link = findLink(thread, args.link);
      backend.setLinkRole(thread.id, link.id, args.role, "agent");
      return `${link.ref} is now ${args.role}.`;
    },
  }),

  get_usage: def({
    description:
      "Shows the Claude plan's usage limits (how much of each is used and when it resets) as last reported, and what the calling thread has cost so far. With an API key there are no plan limits, only cost.",
    shape: {},
    readOnly: true,
    run: ({ backend, threadId }) => {
      const usage = backend.getUsage();
      const now = Date.now();
      return {
        limits: usage
          ? usageAt(usage, now).windows.map((w) => ({
              limit: usageWindowLabel(w.id),
              used: formatPercent(w.utilization),
              ...(w.resetsAt !== null ? { resetsAt: new Date(w.resetsAt).toISOString() } : {}),
              ...(w.status === "rejected" ? { reached: true } : {}),
            }))
          : "None reported yet (an API key login has none).",
        ...(usage ? { reportedAt: new Date(usage.at).toISOString() } : {}),
        thisThreadCostUsd: Math.round(mustThread(backend, threadId).costUsd * 100) / 100,
      };
    },
  }),
} satisfies Record<string, ToolDef<z.ZodRawShape>>;

export type NimisToolName = keyof typeof TOOLS;

const INSTRUCTIONS =
  "nimis is the app running this session: it runs Claude Code threads for the user, each usually in its own git worktree. These tools let you see and steer the user's other threads (list, read, start, message, stop, settle, rename) and link the GitHub issues and PRs and Jira tickets a thread is implementing or reviewing. Threads are named by id; current_thread gives yours.";

/** nimis's tools for the thread `threadId`'s session. */
export function nimisMcp(backend: Backend, threadId: string): NimisMcp {
  const caller: Caller = { backend, threadId };
  const entries = Object.entries(TOOLS) as [NimisToolName, ToolDef<z.ZodRawShape>][];
  return {
    server: () =>
      createSdkMcpServer({
        name: NIMIS_SERVER,
        instructions: INSTRUCTIONS,
        tools: entries.map(([name, d]) =>
          tool(name, d.description, d.shape, (args) => runTool(d, caller, args), {
            annotations: { readOnlyHint: !!d.readOnly, destructiveHint: !!d.destructive, openWorldHint: false },
          }),
        ),
      }),
    call: async (name, input) => {
      const d = (TOOLS as Record<string, ToolDef<z.ZodRawShape>>)[name];
      if (!d) return errorResult(`Unknown tool ${name}.`);
      const parsed = z.object(d.shape).safeParse(input);
      if (!parsed.success) return errorResult(z.prettifyError(parsed.error));
      return runTool(d, caller, parsed.data);
    },
  };
}

async function runTool(d: ToolDef<z.ZodRawShape>, caller: Caller, args: Record<string, unknown>): Promise<NimisToolResult> {
  try {
    const out = await d.run(caller, args);
    return { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }] };
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}

function errorResult(text: string): NimisToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function mustThread(backend: Backend, id: string): Thread {
  const thread = backend.getThread(id);
  if (!thread) throw new Error(`No thread has the id "${id}". list_threads shows them.`);
  return thread;
}

function mustProject(backend: Backend, idOrName: string) {
  const projects = backend.listProjects();
  const byId = projects.find((p) => p.id === idOrName);
  if (byId) return byId;
  const byName = projects.filter((p) => p.name.toLowerCase() === idOrName.trim().toLowerCase());
  if (byName.length === 1) return byName[0];
  throw new Error(byName.length ? `Several projects are named "${idOrName}"; use its id.` : `No project is "${idOrName}". list_projects shows them.`);
}

/** A thread's link by id or ref, ignoring case; "#12" matches the one link numbered 12. */
function findLink(thread: Thread, name: string): ThreadLink {
  const wanted = name.trim().toLowerCase();
  const exact = thread.links.find((l) => l.id === name || l.ref.toLowerCase() === wanted);
  if (exact) return exact;
  const byNumber = /^#\d+$/.test(wanted) ? thread.links.filter((l) => l.ref.toLowerCase().endsWith(wanted)) : [];
  if (byNumber.length === 1) return byNumber[0];
  const refs = thread.links.map((l) => l.ref).join(", ");
  throw new Error(byNumber.length ? `Several links are ${name}: ${refs}. Use the full ref.` : `The thread has no link ${name}. Its links: ${refs || "none"}.`);
}

/**
 * Adds the note that tells a thread (and the user reading it) that another thread wrote a message.
 * Only the sender's id: its title would go through link detection in the recipient, and get_thread
 * shows the rest.
 */
function withSender(text: string, senderId: string): string {
  if (!text.trim()) throw new Error("The message is empty.");
  return `${text.trim()}\n\n(Sent by another nimis thread, id ${senderId}.)`;
}

const KIND_LABELS = { "github-issue": "issue", "github-pr": "PR", jira: "Jira" } as const;

/** A link in one line, like "octo/demo#12: PR, reviewing, open". */
function linkLine(l: ThreadLink): string {
  return `${l.ref}: ${[KIND_LABELS[l.kind], l.role, l.state].filter(Boolean).join(", ")}`;
}

function linkDetails(l: ThreadLink) {
  return { ref: l.ref, kind: KIND_LABELS[l.kind], role: l.role, ...(l.state ? { state: l.state } : {}), ...(l.title ? { title: l.title } : {}), url: l.url };
}

function threadSummary(backend: Backend, t: Thread, self: string) {
  return {
    id: t.id,
    title: t.title,
    project: backend.listProjects().find((p) => p.id === t.projectId)?.name ?? t.projectId,
    status: t.status,
    ...(t.id === self ? { you: true } : {}),
    ...(t.settledAt !== null ? { settled: true } : {}),
    ...(t.branch ? { branch: t.branch } : {}),
    ...(t.links.length ? { links: t.links.map(linkLine) } : {}),
  };
}

function threadDetails(backend: Backend, t: Thread, self: string, withMessages: boolean) {
  return {
    ...threadSummary(backend, t, self),
    ...(t.error ? { error: t.error } : {}),
    cwd: t.cwd,
    model: t.model,
    permissionMode: t.permissionMode,
    costUsd: Math.round(t.costUsd * 100) / 100,
    lastActivity: new Date(t.updatedAt).toISOString(),
    links: t.links.map(linkDetails),
    ...(withMessages ? { recentMessages: recentMessages(backend.getEvents(t.id)) } : {}),
  };
}

/** The thread's last few messages (the user's, the agent's text, and nimis's errors), shortened. */
export function recentMessages(events: StoredEvent[]): { from: "user" | "assistant" | "nimis"; text: string }[] {
  const messages: { from: "user" | "assistant" | "nimis"; text: string }[] = [];
  for (let i = events.length - 1; i >= 0 && messages.length < RECENT_MESSAGES; i--) {
    const e = events[i].event;
    let from: "user" | "assistant" | "nimis" | null = null;
    let text = "";
    if (e.kind === "user") [from, text] = ["user", e.text];
    else if (e.kind === "error") [from, text] = ["nimis", `Error: ${e.text}`];
    else if (e.kind === "sdk") {
      const m = e.message as { type?: string; parent_tool_use_id?: string | null; message?: { content?: unknown } };
      if (m.type === "assistant" && !m.parent_tool_use_id && Array.isArray(m.message?.content)) {
        from = "assistant";
        text = (m.message.content as { type?: string; text?: string }[])
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text)
          .join("\n");
      }
    }
    text = text.trim();
    if (from && text) messages.unshift({ from, text: text.length > RECENT_CHARS ? `${text.slice(0, RECENT_CHARS)}…` : text });
  }
  return messages;
}
