export type PrivateRequest =
  | { action: "list" }
  | { action: "open" | "delete"; id: string }
  | { action: "send"; id: string | null; model: string; text: string };

export type PrivateMessage = { role: "user" | "assistant"; text: string };

export interface PrivateView {
  lastSendFailed: boolean;
  threads: { id: string; title: string }[];
  current: { id: string; originalModel: string | null; messages: PrivateMessage[] } | null;
  model: string | null;
}
