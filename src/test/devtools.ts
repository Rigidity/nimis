// Runs code in the page of a Nimis started with --remote-debugging-port, for the packaged-app tests.

/** Connects to a page's DevTools `url` (webSocketDebuggerUrl). */
export async function connectPage(url: string): Promise<{ evaluate<T>(expression: string): Promise<T>; close(): void }> {
  const socket = new WebSocket(url);
  await new Promise((ok, fail) => {
    socket.onopen = ok;
    socket.onerror = fail;
  });
  let calls = 0;
  return {
    evaluate<T>(expression: string): Promise<T> {
      const id = ++calls;
      return new Promise((ok, fail) => {
        const receive = (event: MessageEvent) => {
          const message = JSON.parse(String(event.data));
          if (message.id !== id) return;
          socket.removeEventListener("message", receive);
          if (message.result?.exceptionDetails) fail(new Error(JSON.stringify(message.result.exceptionDetails)));
          else ok(message.result?.result?.value);
        };
        socket.addEventListener("message", receive);
        socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
      });
    },
    close: () => socket.close(),
  };
}
