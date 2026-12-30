import { realPath } from "../git";
import { type AccountLogin, confirmAccount, identityOf, NotSubscription, type SignedIn } from "../accounts";
import { isObj, type Json } from "./events";
import type { CodexConnection } from "./rpc";

/** Where Codex sends a ChatGPT subscription's requests, unless it's told otherwise. */
const CHATGPT_URL = "https://chatgpt.com/backend-api/";

/**
 * Who an app server is signed in as, `server` being what it said it is. With `home`, it has to be using
 * that folder and keeping its sign-in in a file there. Throws unless requests go to a ChatGPT
 * subscription's own login, as an API key or another model provider would be billed instead.
 */
export async function codexSignedIn(conn: CodexConnection, server: Record<string, unknown>, home: string | null, cwd?: string): Promise<SignedIn> {
  if (home !== null) {
    if (typeof server.codexHome !== "string" || realPath(server.codexHome) !== realPath(home)) throw new Error("Codex didn't confirm this account's folder. Update Codex and try again.");
    const read = await conn.request<Json>("config/read", { includeLayers: false, ...(cwd && { cwd }) });
    if (!isObj(read) || !isObj(read.config) || read.config.cli_auth_credentials_store !== "file") {
      throw new NotSubscription("Codex isn't set to keep this account's sign-in in its own folder, so Nimis can't tell it from others. Its config.toml has to say cli_auth_credentials_store = \"file\", which your organization's settings may not allow.", true);
    }
    // Any other server would be sent the account's sign-in, and Codex can still say it's on the subscription.
    const { model_provider: provider, openai_base_url: api, chatgpt_base_url: chatgpt } = read.config;
    if ((provider ?? "openai") !== "openai" || api || (chatgpt ?? CHATGPT_URL) !== CHATGPT_URL) {
      throw new NotSubscription("Codex is set up to send requests somewhere other than ChatGPT. Remove that from its settings to use the account.");
    }
  }
  const answer = await conn.request<Json>("account/read", { refreshToken: false });
  const account = isObj(answer) && isObj(answer.account) ? answer.account : null;
  if (!isObj(answer) || answer.requiresOpenaiAuth !== true) throw new NotSubscription("Codex is set up to use another model provider here, not a ChatGPT subscription.");
  if (!account) throw new NotSubscription("Codex isn't signed in here.");
  if (account.type !== "chatgpt") throw new NotSubscription("Codex uses an API key or cloud provider here, not a ChatGPT subscription, so its use would be billed there.");
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const user = text(answer.userId);
  if (!user) throw new Error("Codex didn't say who is signed in. Update Codex and try again.");
  // Codex can still be finding out which workspace it uses. Its usage answer says too.
  const workspace = (isObj(answer.workspaceRouting) ? text(answer.workspaceRouting.chatgptAccountId) : null)
    ?? await conn.request<Json>("account/rateLimits/read").then((r) => (isObj(r) ? text(r.accountId) : null), () => null);
  if (!workspace) throw new Error("Codex didn't say which ChatGPT workspace it uses. Update Codex or try again.");
  return { identity: identityOf(user, workspace), email: text(account.email), plan: text(account.planType), workspace: text(account.workspaceName) };
}

/** Throws unless the app server runs on the account it was started for. */
export async function confirmCodexAccount(conn: CodexConnection, server: Record<string, unknown>, login: AccountLogin | undefined, cwd?: string): Promise<void> {
  if (login) await confirmAccount(login, () => codexSignedIn(conn, server, login.home, cwd), cwd !== undefined);
}
