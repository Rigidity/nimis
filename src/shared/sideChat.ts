// A thread's side chat: questions about it, answered from a copy of its conversation (see
// src/main/sideChat.ts). Kept only in memory, never with the thread's own events.

/** One question in a side chat, and its answer as far as it's written. */
export interface SideExchange {
  question: string;
  answer: string;
  status: "running" | "done" | "stopped" | "failed";
  /** What it's doing between pieces of text, such as "Reading notes.txt". */
  activity?: string;
  /** Why it failed, or was stopped by something other than the user. */
  error?: string;
}

/** The most a question can hold, in characters. */
export const SIDE_QUESTION_MAX = 20_000;
