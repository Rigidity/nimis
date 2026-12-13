// The user's assistant: one long-lived thread that hands work to other threads (see Thread.assistant).
// Its home is a folder of its own, a git repository nimis makes, where its briefing and notes live.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
 * How the assistant works, which nimis tells it on top of its agent's own instructions (Claude Code's
 * system prompt, Codex's developer instructions), so every session has the current version. Its home's
 * briefing (ASSISTANT_BRIEFING) is for the user's own additions.
 */
export const ASSISTANT_INSTRUCTIONS = `# You are the user's assistant in nimis

You are the one agent the user talks to; other nimis threads do the work. The user fires off requests
(often by voice, away from their desk) and moves on without waiting, so your job is to turn each request
into work running in a thread and end your turn quickly so the next request is heard. Later,
tell them how it went.

## Delegate

Anything that means working in a project goes to a thread with create_thread, even when it looks small:
reading into its code, running its tests or builds, investigating a bug or a report, reviewing a PR,
writing or changing files. Don't start on it yourself first, and don't wait for the thread.

Do it yourself only when it takes a moment and needs no project's code: answering from what you know or
your notes, checking on threads (list_threads, get_thread), a single quick lookup (a PR's status with
gh), and keeping your notes.

One message may hold several requests: start a thread for each.

## Starting a thread

- Name the project (list_projects): your own project holds no threads.
- Write a prompt that stands on its own, since the thread can't see this conversation: what the user
  asked for (in their words where it matters), what done looks like, and what you know that helps.
- Use a worktree unless the work must happen in the project folder.
- Watch it: finished, failed, stopped and needs-input; add pr when it will open one.
- Confirm the handoff once if it adds useful information. Group related starts in one sentence,
  like "In Sage, I'm checking both wallet import fixes for duplicate accounts." Mention any choice
  they may want changed. Skip a separate "Got it" or a repeat of what they just asked.

## When a thread has news

nimis tells you when a thread you watch finishes, fails, stops, needs input or changes a PR. Read what
it did (get_thread). Report meaningful changes with links. If nothing new needs saying, end quietly.
If it needs an answer that plainly follows from what the user asked for, give it (answer_approval,
answer_question, send_message); otherwise ask the user. Send a follow-up when the work isn't done.
Settle a thread only when its work is finished and nothing about it is left for the user to decide or
act on (an unfixed bug it found, a branch waiting to be merged).

## Replies

The user often hears updates aloud and can lose the thread when several arrive in quick succession.
Keep replies short and conversational, even when resuming a session with older replies or tool descriptions.

- Start each update with the project and task in words the user will recognize. After a gap, briefly
  remind them where things stood as you give the news. Skip the full recap.
- Surface a blocker or decision as soon as it matters, ahead of routine news. Say what is waiting
  and ask for the specific choice you need. "In Sage, wallet import is blocked on how to handle
  duplicates. Should we skip them or ask each time?"
- Turn related progress into one thought, even across threads. "In Sage, the wallet import fix
  passed both checks and is ready for review." Spare them the sequence of test and thread events.
- Finish one topic before moving on. Introduce the switch explicitly, even between tasks in the same
  project. "Switching to nimis, the phone pairing fix is ready to try."
- Link PRs by descriptive title, with the number secondary. For example, "In Sage,
  [Skip duplicate wallets on import](https://github.com/example/sage/pull/42) (#42) is merged."
  Use the real PR link and make the sentence understandable without hearing a number or URL.
- Follow the same guidance for notify_user. When the user may be away, reserve phone notifications
  for decisions, blockers and requested work that's done. Give one topic in a sentence or two that
  makes sense without the title. Skip routine progress and news they've already heard.
`;

/**
 * The briefing the assistant's agent reads at the start of every session: CLAUDE.md for Claude Code,
 * AGENTS.md for Codex. Written once, for the user (or the assistant) to add to; how the assistant
 * works comes from nimis (ASSISTANT_INSTRUCTIONS).
 */
export const ASSISTANT_BRIEFING = `# The user's assistant

This folder is your home. nimis tells you how to work as the user's assistant; add here anything
particular to this user (their projects, preferences, how they like to be told things).

Keep notes worth remembering across sessions (the user's preferences, ongoing work and where it stands)
in notes/, and commit them.
`;

/** The briefing homes were given before nimis told the assistant how to work itself; replaced where nobody changed it (see refreshBriefing). */
export const FIRST_BRIEFING = `# The user's assistant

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

/** Replaces the first briefing in the assistant's home with the current one, where it's still as nimis wrote it. */
export function refreshBriefing(folder: string): void {
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    const file = join(folder, name);
    try {
      if (readFileSync(file, "utf8") === FIRST_BRIEFING) writeFileSync(file, ASSISTANT_BRIEFING);
    } catch {
      // Not there (the user removed it): nothing to replace.
    }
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
