import { githubLink } from "@shared/links";
import { handoffInNote, handoffOutNote, prActivityMessage, reviewPushMessage, type LedgerEntry, type PrActivity } from "@shared/notices";
import { isNimisNote, NIMIS_NOTE } from "@shared/watchNote";

export interface Notice {
  heading: string;
  rows: string[];
  warning?: boolean;
}

// History has no provenance flag. Rebuild the complete message from the variable
// fields so even edits in the middle of the instructions stay in a user bubble.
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
    for (const line of body.split("\n\n")[0].split("\n").slice(1)) {
      const match = /^- "(.+)" \(([^()\s]+)\) in (.+): ([a-z-]+)$/.exec(line);
      if (!match) return null;
      const [, title, id, project, status] = match;
      watching.push({ title, id, project, status });
    }
    if (note !== handoffInNote(watching)) return null;
    return { heading: "New session", rows: ["Normal mode"] };
  }
  if (body.startsWith("Read-only re-review")) {
    const pushes = body.split("\n\n")[0].split("\n").slice(1);
    if (!pushes.length || (note !== reviewPushMessage(pushes) && note !== reviewPushMessage(pushes, true))) return null;
    const rows: string[] = [];
    for (const push of pushes) {
      const match = /^- ([\w.-]+\/[\w.-]+)#(\d+): ([\da-f]+) -> ([\da-f]+)$/.exec(push);
      if (!match) return null;
      rows.push(`${githubLink(match[1], "github-pr", match[2]).url} · ${match[3].slice(0, 7)} → ${match[4].slice(0, 7)}`);
    }
    return { heading: "Read-only re-review", rows };
  }

  const ref = /^(?:Checks failed on |New review comments on )?PR ([\w.-]+\/[\w.-]+)#(\d+)/.exec(body);
  if (!ref) return null;
  const [, repo, number] = ref;
  const activity: PrActivity = { failed: [], newThreads: 0, changesRequested: false, conflicts: false };
  const rows = [githubLink(repo, "github-pr", number).url];
  // Keep paragraphs in check summaries together. Only the final paragraph
  // contains the fixed notice footer, in both versions.
  const sections = body.slice(0, body.lastIndexOf("\n\n")).split(/\n\n(?=Find out why \(|New review comments on PR |PR )/);
  for (const section of sections) {
    if (section.startsWith("Checks failed on ")) {
      const indented = section.startsWith(`Checks failed on PR ${repo}#${number}:\n  - `);
      const checks = section.split(indented ? /\n(?=  - `)/ : /\n(?=- `)/).slice(1);
      // Legacy summaries can contain list markers. Leave ambiguous lists
      // as plain text rather than attributing extra failures to GitHub.
      if (!indented && checks.length > 1) return null;
      for (const item of checks) {
        const line = indented ? item.slice(2).replaceAll("\n    ", "\n") : item;
        const check = /^- `([^`]+)`(?:: (.+))?(?: \((.+)\))?$/s.exec(line);
        if (!check) return null;
        activity.failed.push({ name: check[1], summary: check[2] ?? null, url: check[3] ?? null });
      }
      rows.push("Failed checks · " + activity.failed.map(c => c.name).join(", "));
    } else if (section.startsWith("New review comments on ")) {
      const detail = section.slice(section.indexOf(": ") + 2).split(". Read them (")[0].replace(/\.$/, "");
      activity.changesRequested = detail.includes("a reviewer requested changes");
      activity.newThreads = Number(/(\d+) new unresolved/.exec(detail)?.[1] ?? 0);
      rows.push(detail);
    } else if (section.startsWith("PR ")) {
      activity.conflicts = true;
      rows.push("Merge conflict");
    }
  }
  if (note !== prActivityMessage(repo, Number(number), activity) && note !== prActivityMessage(repo, Number(number), activity, true)) return null;
  return { heading: "PR activity", rows, warning: true };
}
