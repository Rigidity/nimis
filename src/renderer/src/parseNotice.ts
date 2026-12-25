import { githubLink } from "@shared/links";
import { handoffInNote, handoffOutNote, historicalReviewPushMessages, parsePrReport, reviewPushMessage, type LedgerEntry } from "@shared/notices";
import { isNimisNote, NIMIS_NOTE } from "@shared/watchNote";

export interface Notice {
  heading: string;
  rows: string[];
  warning?: boolean;
}

// Older history has no provenance flag (see ThreadEvent "user" fromNimis). Rebuild the complete
// message from the variable fields so even edits in the middle of the instructions stay in a user bubble.
export function parseNotice(text: string): Notice | null {
  if (!isNimisNote(text)) return null;
  const note = NIMIS_NOTE + text.slice(NIMIS_NOTE.length);
  const body = note.slice(NIMIS_NOTE.length + 1);
  if (body.startsWith("the user is starting")) {
    const provider = /, running on (Claude|Codex)\./.exec(body)?.[1] ?? null;
    if (note !== handoffOutNote(provider)) return null;
    return { heading: "Preparing new session", rows: provider ? [provider] : [] };
  }
  if (body.startsWith("this is a new session")) {
    const watching: LedgerEntry[] = [];
    let checks: string[] = [];
    for (const line of body.split("\n\n")[0].split("\n").slice(1)) {
      const watched = /^Checks you're watching: (.+)\.$/.exec(line);
      if (watched) {
        checks = watched[1].split(", ");
        continue;
      }
      const match = /^- "(.+)" \(([^()\s]+)\) in (.+): ([a-z-]+)$/.exec(line);
      if (!match) return null;
      const [, title, id, project, status] = match;
      watching.push({ title, id, project, status });
    }
    if (note !== handoffInNote(watching, false, checks) && note !== handoffInNote(watching, true)) return null;
    return { heading: "New session", rows: ["Normal mode"] };
  }
  const posting = body.startsWith("Re-review to post");
  if (posting || body.startsWith("Read-only re-review")) {
    const pushes = body.split("\n\n")[0].split("\n").slice(1);
    if (!pushes.length || (note !== reviewPushMessage(pushes, posting) && (posting || !historicalReviewPushMessages(pushes).includes(note)))) return null;
    const rows: string[] = [];
    for (const push of pushes) {
      const match = /^- ([\w.-]+\/[\w.-]+)#(\d+): ([\da-f]+) -> ([\da-f]+)$/.exec(push);
      if (!match) return null;
      rows.push(`${githubLink(match[1], "github-pr", match[2]).url} · ${match[3].slice(0, 7)} → ${match[4].slice(0, 7)}`);
    }
    return { heading: posting ? "Re-review posting on the PR" : "Read-only re-review", rows };
  }

  const report = parsePrReport(note);
  return report && { heading: "PR activity", rows: report.rows, warning: true };
}
