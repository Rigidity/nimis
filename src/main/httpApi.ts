// Serving `window.nimis` over HTTP: POST /api/call/<name> with the arguments as a JSON array, and the
// backend's events as server-sent events. Shared by the browser sandbox (src/sandbox/server.ts) and
// remote access (remote.ts), whose bridge in the page is src/renderer/src/httpBridge.ts.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { BackendEvent } from "@shared/types";

export class BodyTooLarge extends Error {}

/** The request's body as text; throws BodyTooLarge past `limit` bytes. */
export async function readBody(req: IncomingMessage, limit = Infinity): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new BodyTooLarge(`The request is larger than ${limit} bytes.`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString();
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body ?? null));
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
export function eventData(event: BackendEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
