/**
 * GitHub's callouts (alerts): a quote whose first line is only a marker like `[!NOTE]`. The chat draws
 * them as boxes, and speech and headlines say its name instead of the marker.
 */
export const CALLOUT_LABELS = { note: "Note", tip: "Tip", important: "Important", warning: "Warning", caution: "Caution" };
export type CalloutKind = keyof typeof CALLOUT_LABELS;

const MARKER = new RegExp(`^\\[!(${Object.keys(CALLOUT_LABELS).join("|")})\\][ \\t]*(\\r?\\n|$)`, "i");

/**
 * Takes the marker off a quote's first paragraph, given what's in it (as Markdown or HTML nodes), and says
 * which callout it opens. Null, changing nothing, for an ordinary quote or a marker with text after it on
 * its line, which GitHub shows as written too.
 */
export function takeCalloutMarker(children: { type: string; value?: string; tagName?: string }[]): CalloutKind | null {
  const [first, next] = children;
  const match = first?.type === "text" ? MARKER.exec(first.value ?? "") : null;
  if (!match) return null;
  const hardBreak = next?.type === "break" || next?.tagName === "br";
  if (!match[2] && next && !hardBreak) return null;
  first.value = first.value!.slice(match[0].length);
  if (!first.value) children.splice(0, !match[2] && hardBreak ? 2 : 1);
  return match[1].toLowerCase() as CalloutKind;
}

const NAME = new RegExp(`^(?:${Object.values(CALLOUT_LABELS).join("|")}): `);
/** A callout's first sentence as speech has it ("Important: Decision needed."), without the callout's name. */
export const withoutCalloutName = (sentence: string) => sentence.replace(NAME, "");
