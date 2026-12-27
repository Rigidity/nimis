// Serving `window.nimis` over HTTP: POST /api/call/<name> with the arguments as a JSON array, and the
// backend's events as server-sent events. Shared by the browser sandbox (src/sandbox/server.ts) and
// remote access (remote.ts), whose bridge in the page is src/renderer/src/httpBridge.ts.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzip } from "node:zlib";
import type { SentEvent } from "@shared/partialDelta";

export class BodyTooLarge extends Error {}

/** The request's body as text; throws BodyTooLarge past `limit` bytes. */
export async function readBody(req: IncomingMessage, limit = Infinity): Promise<string> {
  return (await readBytes(req, limit)).toString();
}

export async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new BodyTooLarge(`The request is larger than ${limit} bytes.`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Shorter answers than this aren't worth compressing. */
const MIN_GZIP_CHARS = 1024;

export function acceptsGzip(req: IncomingMessage): boolean {
  return /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  const json = JSON.stringify(body ?? null);
  const send = (data: string | Buffer, encoding?: string) => {
    res.writeHead(status, encoding ? { ...headers, "content-encoding": encoding } : headers);
    res.end(data);
  };
  if (json.length < MIN_GZIP_CHARS || !acceptsGzip(res.req)) return send(json);
  // Fast rather than small: a long thread is megabytes, and this computer may be busy.
  gzip(json, { level: 1 }, (err, data) => (err ? send(json) : send(data, "gzip")));
}

/** Runs one API call: the body is its arguments as a JSON array; the answer is its result, or `{ error }`. */
export async function serveCall(req: IncomingMessage, res: ServerResponse, fn: (...args: unknown[]) => unknown, limit = Infinity): Promise<void> {
  let params: unknown;
  try {
    const text = await readBody(req, limit);
    params = text ? JSON.parse(text) : [];
  } catch (err) {
    if (err instanceof BodyTooLarge) {
      sendJson(res, 413, { error: err.message });
      req.destroy();
    } else sendJson(res, 400, { error: "The request isn't valid JSON." });
    return;
  }
  try {
    sendJson(res, 200, await fn(...(Array.isArray(params) ? params : [params])));
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Names this run of nimis, so a page can tell, when its event stream comes back, that nimis was restarted or relaunched since. */
export const INSTANCE = randomUUID();

/**
 * Starts a stream of server-sent events on `res`; `onClose` runs when the client goes. It opens with
 * a `hello` event carrying INSTANCE.
 */
export function openEventStream(req: IncomingMessage, res: ServerResponse, onClose: () => void): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-store", connection: "keep-alive" });
  res.write(`event: hello\ndata: ${INSTANCE}\n\n`);
  req.on("close", onClose);
}

/** One event as written to an event stream. */
export function eventData(event: SentEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
