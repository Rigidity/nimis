import { tmpdir } from "node:os";
import { accountEnv } from "../accounts";
import { confirmCodexAccount } from "./account";
import { renderTitlePrompt, type CompletionModel, type TitleContext, type TitleReply, type Titler, TITLE_PROMPT } from "../titler";
import { codexInput, isObj, type Json } from "./events";
import { CodexConnection, processTransport, type TransportFactory } from "./rpc";

/**
 * Names threads with a one-shot Codex thread: ephemeral (kept out of the user's Codex history),
 * read-only and never asking, so it can only answer.
 */
export class CodexTitler implements Titler {
  constructor(private transport: TransportFactory = processTransport) {}

  async generate(context: TitleContext, signal: AbortSignal, utility: Omit<CompletionModel, "provider">): Promise<TitleReply> {
    return this.complete(TITLE_PROMPT, renderTitlePrompt(context), signal, utility);
  }

  async complete(system: string, prompt: string, signal: AbortSignal, utility: Omit<CompletionModel, "provider">): Promise<TitleReply> {
    const conn = new CodexConnection(this.transport(tmpdir(), undefined, undefined, accountEnv(utility.login)));
    let finish!: (text: string) => void;
    let fail!: (error: Error) => void;
    const answered = new Promise<string>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const abort = () => fail(new Error("Title generation was cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    // A title isn't worth waiting long for.
    const timer = setTimeout(() => fail(new Error("Couldn't generate a title: the title model took too long to answer.")), 60_000);
    let text = "";
    conn.onNotification((method, params) => {
      if (!isObj(params)) return;
      if (method === "item/completed" && isObj(params.item) && params.item.type === "agentMessage" && typeof params.item.text === "string") text = params.item.text;
      if (method === "turn/completed" && isObj(params.turn)) {
        const error = isObj(params.turn.error) && typeof params.turn.error.message === "string" ? params.turn.error.message : "the session ended without an answer.";
        if (params.turn.status === "completed" && text) finish(text);
        else fail(new Error(`Couldn't generate a title: ${error}`));
      }
    });
    conn.onClose((error) => fail(error ?? new Error("Couldn't generate a title: Codex's app server stopped.")));
    // Nothing should ask, but anything that does is refused.
    conn.onRequest(async () => ({ decision: "decline" }));
    const ask = async () => {
      await confirmCodexAccount(conn, await conn.initialize(), utility.login);
      const started = await conn.request<Json>("thread/start", {
        cwd: tmpdir(),
        model: utility.model,
        approvalPolicy: "never",
        sandbox: "read-only",
        ephemeral: true,
        developerInstructions: system,
      });
      const threadId = isObj(started) && isObj(started.thread) ? started.thread.id : null;
      if (typeof threadId !== "string") throw new Error("Couldn't generate a title: Codex started no thread.");
      await conn.request("turn/start", { threadId, input: codexInput({ text: prompt, images: [] }), effort: "low" });
    };
    try {
      // Whichever fails first (starting, the turn, the timer, a cancel) is the error.
      const asking = ask();
      asking.catch(() => {});
      await Promise.race([answered, asking]);
      // Codex reports no cost: its plans are paid in usage limits, which the meters show.
      return { text: await answered, costUsd: null };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      answered.catch(() => {});
      await conn.close().catch(() => {});
    }
  }
}
