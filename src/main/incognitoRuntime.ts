import { spawn, type ChildProcess } from "node:child_process";
import { basename, resolve } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { MAX_ATTACHMENTS, type InlineUpload, type ProviderId } from "@shared/types";
import { MAX_IMAGE_BASE64, MAX_MESSAGE_IMAGES_BASE64, sniffImageType } from "./attachments";
import type { BrowserHost } from "./browser";
import type { AgentInput } from "./runner";
import { claudeContent, MessageQueue } from "./claude/runner";
import { CodexConnection, processTransport } from "./codex/rpc";
import { codexInput, isObj } from "./codex/events";
import { incognitoSessionOptions, prepareIncognitoStorage } from "./incognito";
import type { SessionChild, SessionProcesses } from "./sessionProcesses";

type Track = (child: SessionChild) => Promise<boolean>;
type Options = { provider: ProviderId; model: string };
type Session = { send(input: AgentInput): Promise<string>; close(): Promise<void> };

// Accept only inline image blocks. No upload IDs, filenames, paths or file-reading tools.
function inlineImages(uploads: InlineUpload[]): AgentInput["images"] {
  const invalid = new Error("Incognito accepts only supported inline images within the size limits.");
  if (!Array.isArray(uploads) || uploads.length > MAX_ATTACHMENTS) throw invalid;
  let remaining = MAX_MESSAGE_IMAGES_BASE64;
  const images: AgentInput["images"] = [];
  for (const upload of uploads) {
    if (upload?.kind !== "upload" || typeof upload.data !== "string") throw invalid;
    const { data } = upload;
    if (data.length > MAX_IMAGE_BASE64 || data.length > remaining) throw invalid;
    const bytes = Buffer.from(data, "base64");
    const mediaType = sniffImageType(bytes);
    if (!mediaType || bytes.toString("base64") !== data) throw invalid;
    images.push({ mediaType, data });
    remaining -= data.length;
  }
  return images;
}

// Initialize once under exclusive ownership of the app data directory, before any sessions open.
// Only the owner gets a capability to send or close. There is no Thread, event bus,
// history, tool registry, assistant memory, title generation or notification path.
export async function prepareIncognitoRuntime(
  dataDir: string,
  processes: SessionProcesses,
  browser?: Pick<BrowserHost, "openTemporary" | "closeTemporary">,
) {
  // Reuse the app's process registry. Only opaque directory IDs and process metadata
  // survive a crash. An unverified writer must not race directory removal.
  const { uncleared } = await processes.sweep();
  if ([...uncleared].some((id) => id.startsWith("incognito-"))) throw new Error("Incognito cleanup blocked.");
  const allocate = await prepareIncognitoStorage(resolve(dataDir));
  return async function open({ provider, model }: Options) {
    const key = provider === "claude" ? "ANTHROPIC_API_KEY" : provider === "codex" ? "OPENAI_API_KEY" : null;
    if (!key || !process.env[key]) throw new Error("Incognito requires a supported provider with an API key.");
    const storage = await allocate();
    const cwd = storage.directory;
    const id = basename(cwd);
    const track: Track = (child) => processes.track(child, id, provider);
    // Support direct provider binaries. Child processes never inherit the host shell PATH.
    const env = {
      HOME: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd, PATH: "/usr/bin:/bin",
      [key]: process.env[key],
    };
    let session: Session | undefined;
    let opening: Promise<void> | undefined;
    let browserRequested = false;
    async function closeBrowser() {
      if (!browserRequested) return;
      await opening?.catch(() => {});
      await browser!.closeTemporary!(id);
      browserRequested = false;
    }
    async function closeProvider() {
      await session?.close();
      session = undefined;
      await storage.close();
    }
    let closing: Promise<void> | undefined;
    let busy = false;
    let closed = false;
    function close() {
      closed = true;
      return closing ??= Promise.resolve().then(async () => {
        const results = await Promise.allSettled([closeProvider(), closeBrowser()]);
        if (results.some((result) => result.status === "rejected")) throw new Error();
      }).catch(() => {
        closing = undefined;
        throw new Error("Incognito cleanup failed.");
      });
    }
    return {
      privacy: storage.privacy,
      // Interrupt is terminal. Never resume a partially completed turn.
      close,
      async openBrowser() {
        if (closed || !browser?.openTemporary || !browser.closeTemporary) throw new Error("Temporary browser unavailable.");
        try {
          browserRequested = true;
          // Only coalesce concurrent opens. The window can close independently.
          opening ??= Promise.resolve().then(() => browser.openTemporary!(id)).finally(() => { opening = undefined; });
          await opening;
          if (closed) throw new Error();
        } catch {
          await close();
          throw new Error("Temporary browser unavailable.");
        }
      },
      async send(text: string, uploads: InlineUpload[] = [], instructions?: string) {
        if (closed || busy) throw new Error("Incognito session unavailable.");
        const images = inlineImages(uploads);
        busy = true;
        try {
          session ??= provider === "claude" ? claude(cwd, env, model, track, instructions) : codex(cwd, env, model, track, instructions);
          const answer = await session.send({ text, images });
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

function claude(cwd: string, env: NodeJS.ProcessEnv, model: string, track: Track, instructions?: string): Session {
  const prompt = new MessageQueue();
  let child: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  let closed = false;
  let recorded: Promise<boolean> | undefined;
  async function* input() {
    for await (const message of prompt) {
      if (!(await recorded) || closed) throw new Error();
      yield message;
    }
  }
  const stream = query({
    prompt: input(),
    options: {
      cwd, model, ...incognitoSessionOptions.claude,
      ...(instructions && { systemPrompt: instructions }),
      env: { ...env, CLAUDE_CONFIG_DIR: cwd, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      verbatimPrompts: true, settingSources: [], settings: { disableAllHooks: true, autoMemoryEnabled: false },
      tools: [], strictMcpConfig: true, mcpServers: {}, permissionMode: "dontAsk",
      spawnClaudeCodeProcess(options) {
        if (closed) throw new Error();
        const spawned = spawn(options.command, options.args, { cwd, env: options.env, stdio: "pipe", detached: true });
        child = spawned;
        recorded = track(spawned);
        spawned.stderr.resume();
        exited = new Promise((done) => spawned.once("close", () => done()));
        return spawned;
      },
    },
  });
  return {
    async send(input) {
      prompt.push({ type: "user", message: { role: "user", content: claudeContent(input) }, parent_tool_use_id: null });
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

function codex(cwd: string, env: NodeJS.ProcessEnv, model: string, track: Track, instructions?: string): Session {
  // Isolated API-key provider. Never import the user's persistent login or integrations.
  let recorded: Promise<boolean> | undefined;
  const conn = new CodexConnection(processTransport(cwd, (child) => { recorded = track(child); }, {
    directBinary: true, env: { ...env, CODEX_HOME: cwd },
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
  // Leave all inbound requests on CodexConnection’s default JSON-RPC rejection path.
  return {
    async send(input) {
      if (!threadId) {
        if (!(await recorded)) throw new Error();
        await conn.initialize();
        const result = await conn.request("thread/start", {
          cwd, model, ...incognitoSessionOptions.codex, ...(instructions && { developerInstructions: instructions }),
          sandbox: "read-only", approvalPolicy: "never",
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
        void conn.request("turn/start", { threadId, input: codexInput(input) }, (result) => {
          if (!isObj(result) || !isObj(result.turn) || typeof result.turn.id !== "string") throw new Error();
          turnId = result.turn.id;
        }).catch(reject);
      });
    },
    close: () => conn.close(),
  };
}
