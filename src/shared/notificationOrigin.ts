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

export function notificationOrigin(topic: string): string | null {
  const address = normalizeNtfyTopic(topic);
  return address ? new URL(address).origin : null;
}
