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
  inheritedTools: "unrestricted";
}

/** Local IPC only. The token is never returned or saved. */
export interface CalendarConnection {
  server: string;
  accountId: string;
  token: string;
}
