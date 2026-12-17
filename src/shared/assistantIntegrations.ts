/** Each ID selects one operation of one live account registration. */
export interface IntegrationChoice {
  id: string;
  service: string;
  accountId: string;
  serverId: string;
  tool: string;
  operation: "availability" | "read" | "write";
}

export interface AssistantIntegrationAccess {
  revision: number;
  available: IntegrationChoice[];
  grants: string[];
  /** Saved choices that need reconnection and fresh approval. */
  unavailable: number;
  /** Snapshot for a new worker without a role. Absent when unavailable. */
  workerChoices?: string[];
  inheritedTools: "unrestricted";
}

/** Local IPC only. The token is never returned or saved. */
export interface CalendarConnection {
  server: string;
  accountId: string;
  token: string;
  /** Omit for the built-in calendar adapter. Custom tools are always write-capable. */
  customTools?: string[];
}

export function validCustomTools(names: string[]): boolean {
  return names.length >= 1 && names.length <= 20 && new Set(names).size === names.length &&
    names.every(name => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) && name !== "account_info");
}
