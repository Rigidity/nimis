// Loopback client shared by the remote API and desktop backend integration tests.
import { get, type IncomingMessage } from "node:http";
import { createServer } from "node:net";

export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export function pair(env: { base: string }, code: string, name = "My phone", headers: Record<string, string> = {}) {
  return fetch(`${env.base}/pair`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ code, name }).toString(),
  });
}

export function call(env: { base: string }, name: string, args: unknown[], cookie?: string, headers: Record<string, string> = {}) {
  return fetch(`${env.base}/api/call/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
    body: JSON.stringify(args),
  });
}

/** Opens the event stream; `text()` is what has arrived so far, `closed` whether the server ended it. */
export function events(env: { base: string }, cookie: string) {
  return new Promise<{ status: number; text: () => string; closed: () => boolean; res: IncomingMessage }>((resolve) => {
    let text = "";
    let closed = false;
    get(`${env.base}/api/events`, { headers: { cookie } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("close", () => (closed = true));
      resolve({ status: res.statusCode!, text: () => text, closed: () => closed, res });
    });
  });
}
