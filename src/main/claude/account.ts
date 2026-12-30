import type { AccountInfo, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { type AccountLogin, confirmAccount, identityOf, NotSubscription, REDIRECTS, type SignedIn } from "../accounts";

/**
 * Who a Claude Code session is signed in as. Throws unless requests go to a claude.ai subscription's own
 * login: an API key, a token from the environment, a cloud provider or a gateway takes its place, and would
 * be billed instead.
 */
export function claudeSignedIn(info: AccountInfo): SignedIn {
  const { email, organization, subscriptionType, tokenSource, apiKeySource, apiProvider } = info;
  if (!apiProvider) throw new Error("Claude Code didn't say where its requests go. Update Claude Code and try again.");
  if (apiProvider !== "firstParty") throw new NotSubscription("Claude Code is set up to use a cloud provider or gateway here, not a claude.ai subscription.", true);
  if (apiKeySource) throw new NotSubscription(`An API key (${apiKeySource}) takes the place of this account's sign-in, so its use would be billed to the key. Remove the key to use the account. If it's in your environment, relaunch Nimis after that.`, true);
  if (tokenSource && tokenSource !== "claude.ai" && tokenSource !== "none") throw new NotSubscription(`A token from its environment or settings (${tokenSource}) takes the place of this account's sign-in. Remove it to use the account. If it's in your environment, relaunch Nimis after that.`, true);
  if (!email || !subscriptionType) throw new NotSubscription("Claude Code isn't signed in to a subscription here.");
  return { identity: identityOf(email, organization), email, plan: subscriptionType, workspace: organization ?? null };
}

/**
 * What a session on an added account is started with beside its folder: no settings file, the account's or a
 * repository's, can send its requests to another server, add headers that take the place of its sign-in, or
 * point it at another folder's. Claude Code doesn't say when one does. An empty value counts as none.
 */
export const accountSettings = (login: Pick<AccountLogin, "home"> | undefined) => (login ? { customHeadersHelper: "", env: {
  ...Object.fromEntries(REDIRECTS.claude.map((name) => [name, ""])),
  ANTHROPIC_BASE_URL: "https://api.anthropic.com", CLAUDE_CODE_API_BASE_URL: "https://api.anthropic.com", CLAUDE_CONFIG_DIR: login.home, CLAUDE_SECURESTORAGE_CONFIG_DIR: login.home,
} } : {});

/** Throws unless the session is signed in as the account it was started for (see confirmAccount). */
export const confirmClaudeAccount = (q: Pick<Query, "accountInfo">, login: AccountLogin, inProject = false): Promise<void> =>
  confirmAccount(login, async () => claudeSignedIn(await q.accountInfo()), inProject);

/**
 * Asks Claude Code `prompt` with `ask`. On an added account, the prompt isn't sent until the session
 * says it's signed in as that account, and the answer fails if it isn't.
 */
export function confirmed(login: AccountLogin | undefined, prompt: string, ask: (prompt: string | AsyncIterable<SDKUserMessage>) => Query): AsyncIterable<SDKMessage> {
  if (!login) return ask(prompt);
  let answer!: (ok: boolean) => void;
  const ready = new Promise<boolean>((resolve) => (answer = resolve));
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  async function* input(): AsyncGenerator<SDKUserMessage> {
    if (!(await ready)) return;
    yield { type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null };
    await ended;
  }
  const q = ask(input());
  let refused: unknown = null;
  confirmClaudeAccount(q, login).then(() => answer(true), (err: unknown) => {
    refused = err;
    answer(false);
    q.close();
  });
  return (async function* () {
    try {
      for await (const message of q) {
        yield message;
        // One question, one answer: with streaming input, the session would wait for more.
        if (message.type === "result") return;
      }
    } catch (err) {
      throw refused ?? err;
    } finally {
      answer(false);
      end();
      q.close();
    }
    if (refused) throw refused;
  })();
}
