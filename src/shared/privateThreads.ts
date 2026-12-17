export type PrivateRequest =
  | { action: "list" }
  | { action: "open" | "delete"; id: string }
  | { action: "send"; id: string | null; model: string; text: string };

export type PrivateMessage = { role: "user" | "assistant"; text: string };

export interface PrivateView {
  threads: { id: string; title: string }[];
  current: { id: string; messages: PrivateMessage[] } | null;
  model: string | null;
}
