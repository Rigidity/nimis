import { clipHeadline, replyHeadline } from "./headline";
import { type SpeechContext, speakableText } from "./speakable";

const PRIORITY = /\b(?:urgent|blockers?|blocked|blocking issue|action required|decision (?:needed|required)|needs? your (?:approval|decision|input)|please (?:choose|decide|confirm|approve))\b/i;

/** Full is always the original markdown. A null brief means show and speak everything.
 * Select whole spoken sentences so continuation never skips text after a clipped headline. */
export function replyBrief(full: string, headline?: string, context?: SpeechContext) {
  const spoken = speakableText(full, context, true);
  const whole = { full, brief: null, rest: spoken };
  if (full.trim().length <= 160 || !spoken) return whole;

  const lines = spoken.split(/\n+|(?<=[.!?…]["')\]]*)\s+/).filter(Boolean);
  const priority = lines.filter(line => PRIORITY.test(line));
  const questions = lines.filter(line => /[?？؟]/.test(line));
  const important = new Set([...priority.slice(0, 1), ...questions]);
  if (important.size) {
    const rest = lines.filter(line => !important.has(line)).join("\n");
    return { full, brief: [...important].join("\n"), rest };
  }

  const lead = headline || replyHeadline(full);
  if (!lead) return whole;
  const index = lines.findIndex(line => clipHeadline(line) === lead);
  if (index < 0) return { full, brief: lead, rest: spoken };
  const line = lines[index]!;
  if (line.length <= 160) {
    lines.splice(index, 1);
    return lines.length ? { full, brief: line, rest: lines.join("\n") } : whole;
  }
  lines[index] = line.slice(lead.length - 1).trim();
  return { full, brief: lead, rest: lines.join("\n") };
}
