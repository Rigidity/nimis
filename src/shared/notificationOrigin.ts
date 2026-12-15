/** A bare topic is hosted by ntfy.sh. Invalid and empty destinations carry no credentials. */
export function notificationOrigin(topic: string): string | null {
  if (/^[\w-]{1,64}$/.test(topic.trim())) return "https://ntfy.sh";
  try { return new URL(topic.trim()).origin; }
  catch { return null; }
}
