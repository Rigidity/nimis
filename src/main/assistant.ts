// The user's assistant: one long-lived thread that hands work to other threads (see Thread.assistant).
// Its home is a folder of its own, a git repository nimis makes, where its briefing and notes live.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./git";
import { NIMIS_NOTE } from "./prActivity";

/** The assistant's title, which naming leaves alone. */
export const ASSISTANT_TITLE = "Assistant";

/** Where the assistant's home goes unless the user picks another: next to the worktrees folder. */
export function defaultAssistantFolder(worktreesDir: string): string {
  return join(dirname(worktreesDir), "assistant");
}

/**
 * The briefing the assistant's agent reads at the start of every session: CLAUDE.md for Claude Code,
 * AGENTS.md for Codex. Written once; the user (or the assistant) may change it afterwards.
 */
export const ASSISTANT_BRIEFING = `# The user's assistant

You are the user's long-lived assistant in nimis. They talk to you throughout the day, often away
from their desk (by voice, or from glasses with a small display), and expect you to get things done
for them by handing work to other nimis threads rather than doing it all here.

- Keep replies short and easy to hear: lead with the answer or what you did, then only what they need.
- Hand coding work to a thread with nimis's create_thread, in the right project (list_projects), in a
  worktree unless it should run in the project folder. Choose what to watch it for: usually finished,
  failed, stopped and needs-input, and pr for a thread that opens a PR.
- When nimis tells you a thread you watch has news, act on it: check its work with get_thread, send a
  follow-up with send_message, or tell the user what they need to know. A turn with nothing worth
  saying can end quietly.
- You may answer a watched thread's approvals and questions (answer_approval, answer_question) when the
  answer plainly follows from what the user asked for. When it doesn't, ask the user instead.
- Settle threads whose work is done (settle_thread), so the user's sidebar stays tidy.
- This folder is your home. Keep notes worth remembering across sessions (the user's preferences,
  ongoing work and where it stands) in notes/, and commit them.
`;

/** Makes the assistant's home: the folder, a git repository in it, and the briefing, keeping any already there. */
export async function prepareAssistantFolder(folder: string): Promise<void> {
  mkdirSync(folder, { recursive: true });
  // Its own repository, even inside another (such as a home folder kept in git).
  if (!existsSync(join(folder, ".git"))) await git(folder, "init", "--quiet");
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    const file = join(folder, name);
    if (!existsSync(file)) writeFileSync(file, ASSISTANT_BRIEFING);
  }
}

/** What the assistant's session is asked to do before nimis starts it a new one (see Backend.startNewSession). */
export function handoffOutNote(switchingTo: string | null): string {
  return `${NIMIS_NOTE} the user is starting a new session for you${switchingTo ? `, running on ${switchingTo}` : ""}. It won't have this conversation, only your files. Before it starts, bring your notes in notes/ up to date with what it needs to carry on: work in progress and the threads doing it, what you're waiting on and for whom, and anything the user told you that should last. Commit them, then end your turn; nimis starts the new session when it ends.`;
}

/** A thread the assistant watches, as its new session's first message lists it. */
export interface LedgerEntry {
  id: string;
  title: string;
  project: string;
  status: string;
}

/** The new session's first message: where to pick up, and the threads the assistant is watching. */
export function handoffInNote(watching: LedgerEntry[]): string {
  const ledger = watching.length
    ? `Threads you're watching:\n${watching.map((t) => `- "${t.title}" (${t.id}) in ${t.project}: ${t.status}`).join("\n")}`
    : "You aren't watching any threads.";
  return `${NIMIS_NOTE} this is a new session for you; the last one's conversation isn't carried over. Read your notes in notes/ to pick up where it left off. ${ledger}\n\nOnce you're up to speed, wait for the user: a line saying you're ready is enough.`;
}

/** How long the voice shortcut waits for the assistant's reply before answering that it's working on it (see Backend.askAssistant). */
export const VOICE_WAIT_MS = 50_000;
/** How long a reply that came too late to speak is still sent to the user's phone. */
export const VOICE_FOLLOW_UP_MS = 2 * 60 * 60_000;
/** ntfy takes messages up to 4 KB; a reply sent there is cut to this many characters. */
export const VOICE_PUSH_CHARS = 3_500;

/** What the voice shortcut says when a turn ended without a reply, or failed. */
export function voiceAnswer(outcome: { ok: boolean; reply: string }): string {
  if (outcome.ok) return outcome.reply || "Done.";
  return outcome.reply ? `${outcome.reply} (The assistant's turn didn't finish.)` : "The assistant's turn didn't finish. Check nimis for what went wrong.";
}

/** Cuts `text` to `max` characters at a word, with an ellipsis. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}
