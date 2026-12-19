export interface LinkedAccount {
  id: string;
  service: "calendar" | "custom";
  accountId: string;
  serverId: string;
}

export interface AssistantIntegrationAccess {
  revision: number;
  available: LinkedAccount[];
}

/** From the Mac or a paired phone. The token is never returned or saved. */
export interface CalendarConnection {
  server: string;
  accountId: string;
  token: string;
  /** For servers with a dedicated account token and no calendar identity tool. */
  tokenScoped?: boolean;
  /** The user confirmed sending the token to this server in Nimis. Nothing is sent without it. */
  confirmed?: true;
}
