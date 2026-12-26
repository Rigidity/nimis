/** What a turn's error means, for the ones that come from the provider and say little to most people. */
export function explained(error: string): string | null {
  if (!/^(API error|exceeded retry limit|unexpected status)\b/i.test(error)) return null;
  const status = /\b[45]\d\d\b/.exec(error)?.[0];
  if (status === "529" || /overloaded/i.test(error)) return "The AI provider was overloaded.";
  if (status === "429") return "The AI provider wasn't taking more requests for now.";
  if (status === "401") return "The AI provider needs you to sign in again.";
  if (status?.startsWith("5")) return "The AI provider had a problem.";
  return /connection|network|timed? ?out/i.test(error) ? "The AI provider couldn't be reached." : null;
}

/** Why a turn failed: what that means, where it's known, over the error itself. */
export function Failure({ error }: { error: string }) {
  const meaning = explained(error);
  return (
    <div className="text-sm wrap-anywhere">
      {meaning && <p>{meaning}</p>}
      <p className={meaning ? "text-xs text-muted-foreground" : "whitespace-pre-wrap"}>{error}</p>
    </div>
  );
}
