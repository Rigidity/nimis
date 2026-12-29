// A connection to Codex's app server (`codex app-server`): JSON-RPC 2.0 without the "jsonrpc" field,
// one JSON message per line over the process's stdin and stdout. Requests go both ways: nimis asks
// the server to start threads and turns, and the server asks nimis to approve commands and run
// nimis's tools.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { outputRead } from "../processOutput";
import type { SessionChild } from "../sessionProcesses";

/** Where a line-based JSON-RPC peer is reached: the app server's process, or a fake in tests. */
export interface CodexTransport {
  send(line: string): void;
  onLine(listener: (line: string) => void): void;
  /** Called once, when the peer goes away: with an error if it failed rather than being closed. */
  onClose(listener: (error: Error | null) => void): void;
  /** Ends the peer. Resolves once it has exited. */
  close(): Promise<void>;
}

/** A particular binary to start the app server from, and arguments for it. */
export interface CodexLaunch {
  binary: string;
  args: string[];
}

/** `track` records the app server's process, and `env` is added to its environment (see RunnerHooks). */
export type TransportFactory = (cwd: string, track?: (child: SessionChild) => void, launch?: CodexLaunch, env?: Record<string, string | undefined>) => CodexTransport;

/** An error the server answered a request with. */
export class CodexRpcError extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
  ) {
    super(message);
  }
}

type Pending = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};
/** Answers one of the server's requests; `id` is the request's, which serverRequest/resolved names. */
type RequestHandler = (method: string, params: unknown, id: number | string) => Promise<unknown>;
type NotificationHandler = (method: string, params: unknown) => void;

/** First versions checked with each profile. A missing version can't confirm support. */
export function supportsProfile(server: Record<string, unknown>, profile: "side" | "plan"): boolean {
  const version = /\/(\d+)\.(\d+)\./.exec(typeof server.userAgent === "string" ? server.userAgent : "");
  return !!version && (Number(version[1]) > 0 || Number(version[2]) >= (profile === "plan" ? 180 : 177));
}

/** The places Codex installs its CLI, in the order nimis looks: the app's own copy, then the standalone installer's, then PATH. */
function codexCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const fromPath = (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, "codex"));
  return [
    ...(env.NIMIS_CODEX ? [env.NIMIS_CODEX] : []),
    "/Applications/Codex.app/Contents/Resources/codex",
    join(home, "Applications/Codex.app/Contents/Resources/codex"),
    join(home, ".local/bin/codex"),
    join(home, ".codex/packages/standalone/current/bin/codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    ...fromPath,
  ];
}

/** The Codex CLI nimis runs, or null if none is installed. An app launched from the Finder has a short PATH, hence the fixed places. */
export function findCodex(env: NodeJS.ProcessEnv = process.env): string | null {
  return codexCandidates(env).find((path) => existsSync(path)) ?? null;
}

/** The app server as a child process of nimis, working in `cwd`. */
export function processTransport(
  cwd: string,
  track?: (child: SessionChild) => void,
  launch?: CodexLaunch,
  env?: Record<string, string | undefined>,
): CodexTransport {
  const binary = launch?.binary ?? findCodex();
  if (!binary) throw new Error("Codex isn't installed: Nimis looks for the Codex app, or the codex command.");
  // In a process group of its own, so what it starts can be told from nimis's own processes and stopped with it.
  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(binary, ["app-server", ...(launch?.args ?? [])], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
  track?.(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    // Kept only for the error that ends the session, if one does.
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  let closing = false;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  // What it wrote last comes first: replies, and the reason in stderr. One that couldn't be started never exits.
  const exited = child.pid === undefined ? closed : new Promise<void>((resolve) => child.once("exit", () => resolve(outputRead(closed))));
  const closeListeners: ((error: Error | null) => void)[] = [];
  let reported = false;
  const report = (error: Error | null) => {
    if (reported) return;
    reported = true;
    for (const listener of closeListeners) listener(error);
  };
  child.once("error", (err) => report(err));
  void exited.then(() => {
    // Nothing more comes from it, even if something it started still has these open.
    child.stdout.destroy();
    child.stderr.destroy();
    const { exitCode, signalCode } = child;
    const last = stderr.trim().split("\n").at(-1);
    report(closing || exitCode === 0 ? null : new Error(`Codex's app server exited (${signalCode ?? `code ${exitCode}`})${last ? `: ${last}` : ""}`));
  });
  // A write after the process died would throw asynchronously; the close listener reports why.
  child.stdin.on("error", () => {});
  return {
    send: (line) => {
      if (!child.stdin.destroyed) child.stdin.write(`${line}\n`);
    },
    onLine: (listener) => createInterface({ input: child.stdout }).on("line", listener),
    onClose: (listener) => closeListeners.push(listener),
    close: () => {
      closing = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        child.kill("SIGTERM");
        // One that ignores SIGTERM is killed after a moment, so stop() always finishes.
        const force = setTimeout(() => child.kill("SIGKILL"), 3000);
        void exited.then(() => clearTimeout(force));
      }
      return exited;
    },
  };
}

/** A JSON-RPC session with one app server. */
export class CodexConnection {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private requestHandler: RequestHandler = async (method) => {
    throw new CodexRpcError(`Nimis doesn't handle ${method}`, -32601);
  };
  private notificationHandler: NotificationHandler = () => {};
  private closedWith: Error | null | undefined;
  private closeListeners: ((error: Error | null) => void)[] = [];
  private failedWith: Error | undefined;

  constructor(private transport: CodexTransport) {
    transport.onLine((line) => this.receive(line));
    transport.onClose((closed) => {
      const error = this.failedWith ?? closed;
      this.closedWith = error;
      const reason = error ?? new Error("Codex's app server closed.");
      for (const p of this.pending.values()) p.reject(reason);
      this.pending.clear();
      for (const listener of this.closeListeners) listener(error);
    });
  }

  /** Starts the session: what nimis is, and that it uses the experimental API (for nimis's own tools). Returns what the server says it is. */
  async initialize(): Promise<Record<string, unknown>> {
    const server = await this.request<Record<string, unknown> | null>("initialize", {
      clientInfo: { name: "nimis", title: "Nimis", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    this.notify("initialized");
    return server ?? {};
  }

  /** onResult observes a reply in wire order, before notifications in the same chunk. */
  request<T = unknown>(method: string, params?: unknown, onResult?: (result: T) => void, timeoutMs?: number): Promise<T> {
    if (this.closedWith !== undefined) return Promise.reject(this.closedWith ?? new Error("Codex's app server closed."));
    const id = this.nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = new Promise<T>((resolve, reject) => {
      if (timeoutMs !== undefined) timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex timed out answering ${method}.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve(result) {
          try {
            onResult?.(result as T);
            resolve(result as T);
          } catch (error) {
            reject(error);
          }
        },
        reject,
      });
      this.transport.send(JSON.stringify({ id, method, params }));
    });
    return timeoutMs === undefined ? response : response.finally(() => clearTimeout(timer));
  }

  notify(method: string, params?: unknown): void {
    this.transport.send(JSON.stringify(params === undefined ? { method } : { method, params }));
  }

  /** Answers the server's requests (approvals, tool calls). A handler that throws answers with an error. */
  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler;
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  onClose(listener: (error: Error | null) => void): void {
    this.closeListeners.push(listener);
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  /** Closes the session because Nimis couldn't handle what it sent. The close listeners get the error. */
  fail(error: unknown): void {
    this.failedWith ??= error instanceof Error ? error : new Error(String(error));
    void this.transport.close();
  }

  private receive(line: string): void {
    if (this.failedWith) return;
    let message: {
      id?: number | string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method === undefined) {
      const pending = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
      if (!pending) return;
      this.pending.delete(message.id as number);
      if (message.error) pending.reject(new CodexRpcError(message.error.message ?? "Codex's app server refused the request.", message.error.code));
      else pending.resolve(message.result);
      return;
    }
    if (message.id === undefined) {
      this.notificationHandler(message.method, message.params);
      return;
    }
    const id = message.id;
    this.requestHandler(message.method, message.params, id).then(
      (result) => this.transport.send(JSON.stringify({ id, result })),
      (err) =>
        this.transport.send(
          JSON.stringify({
            id,
            error: {
              code: err instanceof CodexRpcError ? (err.code ?? -32603) : -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        ),
    );
  }
}
