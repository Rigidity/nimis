// Calls between nimis's processes over a message channel: the window and the backend process (over a
// MessagePort), and the main process and the backend process (over the utility process's own port).
// Each side can call the other's named functions and get a promise of the answer, and send events
// that need none. Messages are structured-cloned, as Electron's IPC does, so arguments and answers
// are plain data.

/** One end of a channel: how to send, and where what arrives goes. */
export interface RpcChannel {
  send(message: RpcMessage): void;
  /** Starts delivering what arrives to `receive`. */
  listen(receive: (message: unknown) => void): void;
}

export type RpcMessage =
  | { rpc: "call"; id: number; name: string; args: unknown[] }
  | { rpc: "reply"; id: number; ok: true; value: unknown }
  | { rpc: "reply"; id: number; ok: false; error: string }
  | { rpc: "event"; name: string; args: unknown[] };

/** The functions one side answers calls to, by name. Each may return a value or a promise of one. */
export type RpcHandlers = Record<string, (...args: never[]) => unknown>;

export class Rpc {
  private nextId = 1;
  private waiting = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  private closed: string | null = null;

  /**
   * `handlers` answers the other side's calls; `onEvent` hears its events. A call to a name with no
   * handler fails with an error the caller sees.
   */
  constructor(
    private channel: RpcChannel,
    private handlers: RpcHandlers = {},
    private onEvent: (name: string, args: unknown[]) => void = () => {},
  ) {
    channel.listen((message) => this.receive(message));
  }

  /** Calls the other side's `name`, resolving with its answer or rejecting with its error. */
  call<T = unknown>(name: string, ...args: unknown[]): Promise<T> {
    if (this.closed !== null) return Promise.reject(new Error(this.closed));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        this.channel.send({ rpc: "call", id, name, args });
      } catch (err) {
        this.waiting.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Sends an event, which gets no answer. */
  emit(name: string, ...args: unknown[]): void {
    if (this.closed === null) this.channel.send({ rpc: "event", name, args });
  }

  /** The other side has gone: every call waiting on it fails with `reason`, and so does every later one. */
  close(reason: string): void {
    this.closed = reason;
    for (const { reject } of this.waiting.values()) reject(new Error(reason));
    this.waiting.clear();
  }

  private receive(message: unknown): void {
    if (!isRpcMessage(message)) return;
    switch (message.rpc) {
      case "call":
        void this.answer(message.id, message.name, message.args);
        break;
      case "reply": {
        const waiter = this.waiting.get(message.id);
        if (!waiter) return;
        this.waiting.delete(message.id);
        if (message.ok) waiter.resolve(message.value);
        else waiter.reject(new Error(message.error));
        break;
      }
      case "event":
        this.onEvent(message.name, message.args);
        break;
    }
  }

  private async answer(id: number, name: string, args: unknown[]): Promise<void> {
    let reply: RpcMessage;
    try {
      const handler = Object.hasOwn(this.handlers, name) ? this.handlers[name] : undefined;
      if (!handler) throw new Error(`There's no call named ${name}.`);
      const value = await (handler as (...a: unknown[]) => unknown)(...args);
      reply = { rpc: "reply", id, ok: true, value };
    } catch (err) {
      reply = { rpc: "reply", id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (this.closed !== null) return;
    try {
      this.channel.send(reply);
    } catch (err) {
      // An answer that can't be cloned (a function, say) is a bug in the handler; say so rather than hang the caller.
      this.channel.send({ rpc: "reply", id, ok: false, error: `The answer to ${name} couldn't be sent: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
}

export function isRpcMessage(message: unknown): message is RpcMessage {
  return typeof message === "object" && message !== null && "rpc" in message;
}
