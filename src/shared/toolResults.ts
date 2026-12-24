import { importedMessage, type StoredEvent, type ToolResult } from "./types";

/** The event with each of its tool results changed; the same one if none is, or if it holds none. */
export function changeToolResults(stored: StoredEvent, change: (result: ToolResult) => ToolResult): StoredEvent {
  const event = importedMessage(stored.event);
  if (event.kind !== "tool-results") return stored;
  const results = event.results.map(change);
  if (results.every((result, i) => result === event.results[i])) return stored;
  const changed = { ...event, results };
  return { ...stored, event: stored.event.kind === "imported" ? { ...stored.event, message: changed } : changed };
}
