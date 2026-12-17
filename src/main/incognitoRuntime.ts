import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderId } from "@shared/types";
import { MessageQueue } from "./claude/runner";
import { CodexConnection, processTransport } from "./codex/rpc";
import { isObj } from "./codex/events";
import { incognitoSessionOptions, prepareIncognitoStorage } from "./incognito";

type Options = { provider: ProviderId; model: string };
type Session = { send(text: string): Promise<string>; close(): Promise<void> };

// Only the owner gets a capability to send or close. There is no Thread, event bus,
// history, tool registry, assistant memory, title generation or notification path.
export async function prepareIncognitoRuntime(dataDir: string) {
  const allocate = await prepareIncognitoStorage(resolve(dataDir));
  return async function open({ provider, model }: Options) {
    const key = provider === "claude" ? "ANTHROPIC_API_KEY" : provider === "codex" ? "OPENAI_API_KEY" : null;
    if (!key || !process.env[key]) throw new Error("Incognito requires a supported provider with an API key.");
    const storage = await allocate();
    const cwd = storage.directory;
    const env = {
      HOME: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd, PATH: "/usr/bin:/bin",
      [key]: process.env[key],
    };
    let session: Session | undefined;
    let closing: Promise<void> | undefined;
    let busy = false;
    let closed = false;
    function close() {
      closed = true;
      return closing ??= Promise.resolve().then(async () => {
        await session?.close();
        session = undefined;
        await storage.close();
      }).catch(() => {
        closing = undefined;
        throw new Error("Incognito cleanup failed.");
      });
    }
    return {
      privacy: storage.privacy,
      // Interrupt is terminal. Never resume a partially completed turn.
      close,
      async send(text: string) {
        if (closed || busy) throw new Error("Incognito session unavailable.");
        busy = true;
        try {
          session ??= provider === "claude" ? claude(cwd, env, model) : codex(cwd, env, model);
          const answer = await session.send(text);
          if (closed || !answer) throw new Error();
          return answer;
        } catch {
          await close();
          // Provider errors and stderr can contain conversation content.
          throw new Error("Incognito session ended.");
        } finally {
          busy = false;
        }
      },
    };
  };
}

function claude(cwd: string, env: NodeJS.ProcessEnv, model: string): Session {
  const prompt = new MessageQueue();
  let child: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  let closed = false;
  const stream = query({
    prompt,
    options: {
      cwd, model, ...incognitoSessionOptions.claude,
      env: { ...env, CLAUDE_CONFIG_DIR: cwd, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      settingSources: [], settings: { disableAllHooks: true, autoMemoryEnabled: false },
      tools: [], strictMcpConfig: true, mcpServers: {}, permissionMode: "dontAsk",
      spawnClaudeCodeProcess(options) {
        if (closed) throw new Error();
        const spawned = spawn(options.command, options.args, { cwd, env: options.env, stdio: "pipe" });
        child = spawned;
        spawned.stderr.resume();
        exited = new Promise((done) => spawned.once("close", () => done()));
        return spawned;
      },
    },
  });
  return {
    async send(text) {
      prompt.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
      for (;;) {
        const next = await stream.next();
        if (next.done) throw new Error();
        const message = next.value;
        if (message.type !== "result") continue;
        if (message.subtype !== "success" || message.is_error) throw new Error();
        return message.result;
      }
    },
    async close() {
      closed = true;
      prompt.close();
      try {
        stream.close();
      } finally {
        child?.kill("SIGKILL");
        await exited;
      }
    },
  };
}

function codex(cwd: string, env: NodeJS.ProcessEnv, model: string): Session {
  // Isolated API-key provider. Never import the user's persistent login or integrations.
  const conn = new CodexConnection(processTransport(cwd, undefined, {
    env: { ...env, CODEX_HOME: cwd },
    args: [
      "-c", 'model_provider="incognito"',
      "-c", 'model_providers.incognito={name="OpenAI",base_url="https://api.openai.com/v1",wire_api="responses",env_key="OPENAI_API_KEY"}',
      "-c", 'history.persistence="none"', "-c", 'web_search="disabled"',
      ...["apps", "view_image", "goals", "image_generation", "memories", "hooks", "plugins", "multi_agent", "shell_tool", "shell_snapshot", "unified_exec"]
        .flatMap((name) => ["-c", `features.${name}=false`]),
    ],
  }));
  let threadId: string | undefined;
  let rejectTurn: (() => void) | undefined;
  conn.onClose(() => rejectTurn?.());
  conn.onRequest(async () => ({ decision: "decline" }));
  return {
    async send(text) {
      if (!threadId) {
        await conn.initialize();
        const result = await conn.request("thread/start", {
          cwd, model, ...incognitoSessionOptions.codex, sandbox: "read-only", approvalPolicy: "never",
        });
        if (!isObj(result) || !isObj(result.thread) || result.thread.ephemeral !== true ||
          result.thread.path !== null || typeof result.thread.id !== "string") throw new Error();
        threadId = result.thread.id;
      }
      return new Promise<string>((accept, reject) => {
        rejectTurn = reject;
        let turnId: string | undefined;
        let reply = "";
        conn.onNotification((method, params) => {
          if (!turnId || !isObj(params) || params.threadId !== threadId) return;
          if (method === "item/completed" && params.turnId === turnId && isObj(params.item) &&
            params.item.type === "agentMessage" && typeof params.item.text === "string") reply = params.item.text;
          if (method === "turn/completed" && isObj(params.turn) && params.turn.id === turnId) {
            if (params.turn.status === "completed") accept(reply);
            else reject();
          }
        });
        void conn.request("turn/start", { threadId, input: [{ type: "text", text }] }, (result) => {
          if (!isObj(result) || !isObj(result.turn) || typeof result.turn.id !== "string") throw new Error();
          turnId = result.turn.id;
        }).catch(reject);
      });
    },
    close: () => conn.close(),
  };
}
