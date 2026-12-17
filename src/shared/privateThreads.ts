// Enable only in the offline, disposable desktop fixture until release verification.
export const DESKTOP_PRIVATE_THREADS = false;
export const TRACE_IN_PROGRESS = "Wait for performance recording to finish, then close and reopen this dialog. If recording failed, restart Nimis.";

type AssistantTarget = { assistantId?: string; version?: string };
export type PrivateRequest =
  | { action: "list" }
  | { action: "createAssistant"; name: string; model: string }
  | { action: "open"; id: string; assistantId?: string }
  | { action: "saveMemory"; id: string; assistantId: string; version: string; text: string }
  | { action: "reset"; id: string; assistantId: string; version: string; messageCount: number }
  | ({ action: "delete"; id: string; messageCount: number } & AssistantTarget)
  | ({ action: "send"; id: string | null; model: string; text: string; messageCount: number } & AssistantTarget);

export type PrivateMessage = { role: "user" | "assistant"; text: string };

export interface PrivateView {
  lastSendFailed: boolean;
  threads: { id: string; title: string }[];
  assistants: { id: string; title: string; assistantId: string }[];
  current: { id: string; originalModel: string | null; messages: PrivateMessage[];
    assistant?: { assistantId: string; title: string; version: string; text: string } } | null;
  model: string | null;
}
