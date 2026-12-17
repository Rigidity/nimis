export type PrivateRequest =
  | { action: "list" }
  | { action: "open"; id: string }
  | { action: "delete"; id: string; messageCount: number }
  | { action: "send"; id: string | null; model: string; text: string; messageCount: number };

export type PrivateMessage = { role: "user" | "assistant"; text: string };

export interface PrivateView {
  lastSendFailed: boolean;
  threads: { id: string; title: string }[];
  current: { id: string; originalModel: string | null; messages: PrivateMessage[] } | null;
  model: string | null;
}
