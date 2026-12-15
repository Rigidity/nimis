import { clipHeadline, replyHeadline, SENTENCE_END } from "./headline";
import { parseReply, type SpeechContext, speakableText } from "./speakable";

const PRIORITY =
  /\b(?:urgent|blockers?|blocked|blocking issue|action required|decision (?:needed|required)|needs? your (?:approval|decision|input)|please (?:choose|decide|confirm|approve))\b/i;

/** Full is always the original markdown. A null brief means show and speak everything.
 * Select whole spoken sentences so continuation never skips text after a clipped headline. */
export function replyBrief(full: string, headline?: string, context?: SpeechContext) {
  const root = parseReply(full);
  const spoken = speakableText(root, context, true);
  const whole = { full, brief: null, rest: spoken };
  if (full.trim().length <= 160 || !spoken) return whole;

  const lines = spoken
    .split(/\n+/)
    .flatMap((block) => block.split(SENTENCE_END))
    .filter(Boolean);
  const priority = lines.filter(
    (line) => PRIORITY.test(line) && !/^(?:blockers?|urgent|action required|blocking issue|decision (?:needed|required))[.:]?$|\b(?:no blockers?|not blocked)\b/i.test(line),
  );
  const questions = lines.filter((line) => /[?？؟]/.test(line));
  const important = new Set([...priority.slice(0, 1), ...questions]);
  if (important.size) {
    const rest = lines.filter((line) => !important.has(line)).join("\n");
    return { full, brief: [...important].join("\n"), rest };
  }

  const lead = headline || replyHeadline(root);
  // A table can have rows to say but no headline. A rewritten model headline may
  // have no exact counterpart in the original, in which case retain every detail.
  let index = lead ? lines.findIndex((line) => clipHeadline(line) === lead) : 0;
  if (index < 0) {
    const normalized = speakableText(lead, context);
    index = normalized.endsWith("…") ? lines.findIndex((line) => line.startsWith(normalized.slice(0, -1))) : lines.indexOf(normalized);
    if (index < 0 && headline) return { full, brief: lead, rest: spoken };
    // Link targets and inline code can change the words. If the rule's plain
    // headline no longer maps to speech, take the first spoken sentence.
    if (index < 0) index = 0;
  }
  const line = lines[index]!;
  if (line.length <= 160) {
    lines.splice(index, 1);
    return lines.length ? { full, brief: line, rest: lines.join("\n") } : whole;
  }
  const brief = clipHeadline(line);
  lines[index] = line.slice(brief.length - 1).trim();
  return { full, brief, rest: lines.join("\n") };
}
