/**
 * Text from elsewhere, to send as plain text: an @ that starts a word gets a space after it, so it isn't
 * taken for one of the user's own @-mentions. One right after other ASCII text (an email, "@types/node"
 * in quotes) doesn't read as a mention.
 */
export const withoutMentions = (text: string) => text.replace(/(?<![!-~])@+(?=[^\s@])/g, "$& ");

/**
 * A whole message or prompt from elsewhere, to send as plain text. Claude Code runs a message as a command
 * only when it starts with the /, so a space goes before it, and its @-mentions get one after (see withoutMentions).
 */
export const asPlainText = (text: string) => withoutMentions(text).replace(/^\//, " /");
