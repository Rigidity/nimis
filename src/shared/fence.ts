/** Text in a Markdown code fence it can't close. */
export function fence(text: string, info = ""): string {
  let length = 3;
  for (const [run] of text.matchAll(/`+/g)) length = Math.max(length, run.length + 1);
  const ticks = "`".repeat(length);
  return `${ticks}${info}\n${text}\n${ticks}`;
}

/**
 * Text from elsewhere, to send as plain text: an @ that starts a word gets a space after it, so it isn't
 * taken for one of the user's own @-mentions. One right after other ASCII text (an email, "@types/node"
 * in quotes) doesn't read as a mention.
 */
export const withoutMentions = (text: string) => text.replace(/(?<![!-~])@+(?=[^\s@])/g, "$& ");
