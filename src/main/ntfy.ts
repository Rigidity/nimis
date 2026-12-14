// Notifications to the user's phone through ntfy (https://ntfy.sh): nimis publishes to a topic, and
// the ntfy app on the phone shows it, even while the phone is locked. The topic is on ntfy.sh or the
// user's own server; anyone who knows its name can read it, so it should be hard to guess.

/** How urgent a notification is: ntfy shows a high one more insistently, and a low one quietly. */
export type NotifyPriority = "low" | "default" | "high";

export const NOTIFY_PRIORITIES: readonly NotifyPriority[] = ["low", "default", "high"];

const PRIORITY: Record<NotifyPriority, number> = { low: 2, default: 3, high: 4 };

/** How long nimis waits for ntfy to take a notification. */
const NTFY_TIMEOUT_MS = 10_000;

export interface Notification {
  title?: string;
  message: string;
  priority?: NotifyPriority;
}

/**
 * The topic's full address, from what the user typed: a URL (`https://ntfy.example.com/topic`), or a
 * bare topic name, which is on ntfy.sh. Empty for none; null for something that isn't a topic.
 */
export function normalizeNtfyTopic(input: string): string | null {
  const typed = input.trim();
  if (!typed) return "";
  if (/^[\w-]{1,64}$/.test(typed)) return `https://ntfy.sh/${typed}`;
  let url: URL;
  try {
    url = new URL(typed);
  } catch {
    return null;
  }
  const topic = url.pathname.split("/").filter(Boolean).at(-1);
  // A user name and password in the address would be dropped from it: they go in the access token instead.
  if (url.username || url.password) return null;
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !topic || !/^[\w-]{1,64}$/.test(topic) || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Whether `token` can go in an Authorization header: printable ASCII with no spaces (empty for none). */
export function validNtfyToken(token: string): boolean {
  return /^[\x21-\x7e]*$/.test(token.trim());
}

/** Why a token won't do, without repeating it: it would end up in error messages an agent reads. */
export const INVALID_TOKEN = "The ntfy access token has spaces or characters a token can't have. Paste it again.";

/**
 * Publishes `n` to the topic at `topicUrl` (see normalizeNtfyTopic), as JSON so titles and messages
 * can be any text. `token` is an access token for a topic that needs one.
 */
export async function sendNtfy(topicUrl: string, token: string, n: Notification, fetchImpl: typeof fetch = fetch, redirect: RequestInit["redirect"] = "follow"): Promise<void> {
  const url = new URL(topicUrl);
  const parts = url.pathname.split("/").filter(Boolean);
  const topic = parts.pop()!;
  // JSON goes to the server's root (under any path it's served from), naming the topic in the body.
  const root = `${url.origin}/${parts.map((p) => `${p}/`).join("")}`;
  const body = { topic, message: n.message, ...(n.title ? { title: n.title } : {}), priority: PRIORITY[n.priority ?? "default"] };
  // Checked here, before the request, so the token never shows up in an error from it.
  if (!validNtfyToken(token)) throw new Error(INVALID_TOKEN);
  let res: Response;
  try {
    res = await fetchImpl(root, {
      method: "POST",
      redirect,
      headers: { "content-type": "application/json", ...(token.trim() ? { authorization: `Bearer ${token.trim()}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Couldn't reach ntfy at ${url.origin}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).trim().slice(0, 300);
    throw new Error(`ntfy didn't take the notification (HTTP ${res.status})${text ? `: ${text}` : "."}`);
  }
}
