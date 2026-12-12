import { tmpdir } from "node:os";
import { renderTitlePrompt, type TitleContext, type TitleReply, type Titler, titleSystemPrompt } from "../titler";
import { isObj, type Json } from "./events";
import { CodexConnection, processTransport, type TransportFactory } from "./rpc";


/**
 * Names threads with a one-shot Codex thread: ephemeral (kept out of the user's Codex history),
 * read-only and never asking, so it can only answer.
 */
export class CodexTitler implements Titler {
  constructor(private transport: TransportFactory = processTransport) {}

  async generate(context: TitleContext, signal: AbortSignal, utility: { model: string }): Promise<TitleReply> {
    const conn = new CodexConnection(this.transport(tmpdir()));
    let timedOut = false;
    let finish!: (text: string) => void;
    let fail!: (error: Error) => void;
    const answered = new Promise<string>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const abort = () => fail(new Error("Title generation was cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    // A title isn't worth waiting long for.
    const timer = setTimeout(() => {
      timedOut = true;
      fail(new Error("Couldn't generate a title: the title model took too long to answer."));
    }, 60_000);
    let text = "";
    conn.onNotification((method, params) => {
      if (!isObj(params)) return;
      if (method === "item/completed" && isObj(params.item) && params.item.type === "agentMessage" && typeof params.item.text === "string")
        text = params.item.text;
      if (method === "turn/completed" && isObj(params.turn)) {
        if (params.turn.status === "completed" && text) finish(text);
        else
          fail(
            new Error(
              `Couldn't generate a title: ${isObj(params.turn.error) && typeof params.turn.error.message === "string" ? params.turn.error.message : "the session ended without an answer."}`,
            ),
          );
      }
    });
    conn.onClose((error) => fail(error ?? new Error("Couldn't generate a title: Codex's app server stopped.")));
    // Nothing should ask, but anything that does is refused.
    conn.onRequest(async () => ({ decision: "decline" }));
    try {
      await Promise.race([
        answered,
        (async () => {
          await conn.initialize();
          const started = await conn.request<Json>("thread/start", {
            cwd: tmpdir(),
            model: utility.model,
            approvalPolicy: "never",
            sandbox: "read-only",
            ephemeral: true,
            developerInstructions: titleSystemPrompt(context.maxWords),
          });
          const threadId = isObj(started) && isObj(started.thread) ? started.thread.id : null;
          if (typeof threadId !== "string") throw new Error("Couldn't generate a title: Codex started no thread.");
          await conn.request("turn/start", {
            threadId,
            input: [
              {
                type: "text",
                text: renderTitlePrompt(context),
                text_elements: [],
              },
            ],
            effort: "low",
          });
          await answered;
        })(),
      ]);
      // Codex reports no cost: its plans are paid by usage limits, which the meters show.
      return { text: await answered, costUsd: null };
    } catch (err) {
      if (timedOut) throw new Error("Couldn't generate a title: the title model took too long to answer.");
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      answered.catch(() => {});
      await conn.close().catch(() => {});
    }
  }
}
