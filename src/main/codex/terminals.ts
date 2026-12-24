import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { TaskEvent } from "@shared/types";
import { shellCommand } from "./events";
import { CodexConnection, CodexRpcError } from "./rpc";

// Codex 0.177.3 app-server generate-ts --experimental, v2/ThreadBackgroundTerminal*.
// Only processId is a termination handle. osPid is optional and never used.
const page = z.object({
  data: z.array(z.object({
    itemId: z.string().min(1),
    processId: z.string().min(1),
    command: z.string(),
    cwd: z.string(),
  })),
  nextCursor: z.string().min(1).nullable(),
});
type Terminal = z.infer<typeof page>["data"][number];
type Running = Terminal & { taskId: string };

// There is no persistence flag. Only exempt standalone server launches. A pipeline,
// build followed by a server, or a wrapper with a deadline can still have work to do.
function persistentServer(command: string): boolean {
  return /^(?:(?:npm run|(?:pnpm|yarn|bun)(?: run)?) (?:dev|serve|sandbox(?::fake)?)|vite(?: serve)?(?= +-|$)|next dev|python3? -m http\.server)(?: +[\w.:=/,-]+)*$/.test(command.trim());
}

/** One tracker per app-server connection. A turn may end while its commands keep running. */
export class BackgroundTerminals {
  private live = new Map<string, Running>();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private tail = Promise.resolve();
  private inTurn = false;
  uncertain = false;
  /** Whether the list has been read since the last turn that ran a command ended. */
  private listed = false;
  private delay = 2000;

  constructor(private conn: CodexConnection, private threadId: string, private emit: (event: TaskEvent) => void) {}

  /** Whether Codex has confirmed that no command is left running. Never with an app server that can't list them. */
  get none(): boolean {
    return this.listed && !this.closed && !this.uncertain && !this.live.size;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.live.clear();
  }

  commandStarted(): void {
    this.inTurn = true;
    this.listed = false;
    this.schedule();
  }

  private schedule(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, this.delay);
    this.timer.unref?.();
  }

  // Serialize snapshots, including stop revalidation. A poll sent before turn/completed
  // cannot stand in for the final read, nor overwrite a newer result.
  private enqueue(action: () => Promise<void>): Promise<void> {
    const result = this.tail.then(action);
    this.tail = result.catch(() => {});
    return result;
  }

  refresh(final = false): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return;
      const hadCommands = this.inTurn || this.live.size > 0 || this.uncertain;
      if (final) {
        this.inTurn = false;
        this.uncertain = false;
      }
      clearTimeout(this.timer);
      this.timer = undefined;
      // A quick turn may finish before the first poll. Retry before releasing
      // completion, then report uncertainty instead of silently claiming success.
      const attempts = final && hadCommands ? 3 : 1;
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          await this.read();
          this.listed = !this.inTurn;
          this.uncertain = false;
          this.delay = 2000;
          break;
        } catch (error) {
          if (this.closed) return;
          // Older app servers deserialize method names as Rust enum variants.
          if (!this.live.size && error instanceof CodexRpcError && (error.code === -32601 ||
              (error.code === -32600 && error.message.includes("unknown variant `thread/backgroundTerminals/list`")))) {
            this.uncertain = false;
            this.close();
            return;
          }
          if (final && hadCommands) this.uncertain = true;
        }
      }
      if (this.live.size || this.inTurn || this.uncertain) this.schedule();
      if (this.uncertain) this.delay = Math.min(30000, this.delay * 2);
    });
  }

  private async read(): Promise<void> {
    const found = new Map<string, Terminal>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    const deadline = Date.now() + 3000;
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.closed) throw new Error("Could not verify Codex background commands.");
      const result = page.parse(await this.conn.request("thread/backgroundTerminals/list", { threadId: this.threadId, cursor }, undefined, remaining));
      for (const terminal of result.data) {
        if (found.has(terminal.processId)) throw new Error("Ambiguous Codex process ID.");
        found.set(terminal.processId, terminal);
      }
      cursor = result.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error("Repeated Codex terminal cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (this.closed) return;

    // Add before removing so a replacement never makes the thread briefly idle.
    const previous = this.live;
    this.live = new Map();
    for (const [id, terminal] of found) {
      const old = previous.get(id);
      if (old && old.itemId === terminal.itemId && old.command === terminal.command && old.cwd === terminal.cwd) {
        this.live.set(id, old);
        continue;
      }
      const taskId = "codex-" + randomUUID();
      this.live.set(id, { ...terminal, taskId });
      const command = shellCommand(terminal.command);
      this.emit({ kind: "task", change: "started", type: "command", taskId, toolId: terminal.itemId,
        description: command, commandCwd: terminal.cwd, background: true, ambient: persistentServer(command) });
    }
    for (const [id, old] of previous) {
      // Disappearance says nothing about exit status. The command item carries the result.
      if (this.live.get(id) !== old) this.end(old);
    }
  }

  private end(task: Running, stopped = false): void {
    this.emit({ kind: "task", change: "ended", type: "command", taskId: task.taskId, toolId: task.itemId, commandCwd: task.cwd,
      reason: "terminal_closed", ...(stopped ? { status: "stopped" } : {}) });
  }

  stop(taskId: string, recheck?: () => void): Promise<void> {
    return this.enqueue(async () => {
      const task = [...this.live.values()].find(t => t.taskId === taskId);
      if (!task) throw new Error("That command is no longer running.");
      await this.read();
      if (this.live.get(task.processId) !== task) throw new Error("That command is no longer running.");
      recheck?.();
      const result = await this.conn.request<{ terminated: boolean }>("thread/backgroundTerminals/terminate",
        { threadId: this.threadId, processId: task.processId }, undefined, 3000);
      if (result?.terminated !== true) throw new Error("Codex did not confirm stopping this command.");
      if (this.live.delete(task.processId)) this.end(task, true);
    });
  }
}
