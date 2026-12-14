import { isNimisNote, NIMIS_NOTE } from "@shared/watchNote";

// Conversation events don't carry provenance. Require the generated envelope and
// recognizable content throughout, never just the prefix.
export interface Notice {
  heading: string;
  rows: string[];
  warning?: boolean;
}

export function parseNotice(text: string): Notice | null {
  if (!isNimisNote(text) || text[NIMIS_NOTE.length] !== " ") return null;
  const body = text.slice(NIMIS_NOTE.length + 1);
  if (/^the user is starting a new session for you(?:, running on [^.\n]+)?\. It won't have this conversation, only your files\. .* Commit them, then end your turn; Nimis starts the new session when it ends\.$/.test(body)) {
    return { heading: "Preparing new session", rows: [] };
  }
  if (body.startsWith("this is a new session for you; the last one's conversation isn't carried over. Read your notes in notes/") &&
      body.endsWith("\n\nOnce you're up to speed, wait for the user: a line saying you're ready is enough.")) {
    return { heading: "New session", rows: ["Normal mode"] };
  }

  const [first, ...parts] = body.split("\n\n");
  if (parts.length === 1 && parts[0].startsWith("For this turn only, review the listed heads using read operations.") &&
      parts[0].endsWith("If nothing material changed, say so briefly.")) {
    const [header, ...pushes] = first.split("\n");
    if (header !== "Read-only re-review of new pushes (previous -> current head):" || !pushes.length) return null;
    const rows: string[] = [];
    for (const push of pushes) {
      const match = /^- ([\w.-]+\/[\w.-]+)#(\d+): ([\da-f]+) -> ([\da-f]+)$/.exec(push);
      if (!match) return null;
      rows.push(`https://github.com/${match[1]}/pull/${match[2]} · ${match[3].slice(0, 7)} → ${match[4].slice(0, 7)}`);
    }
    return { heading: "Read-only re-review", rows };
  }

  if (parts.pop() !== "If you can't sort this out yourself, say why and stop, so the user can step in.") return null;
  const rows: string[] = [];
  let url = "";
  const sections = [first, ...parts];
  while (sections.length) {
    const section = sections.shift()!;
    const ref = /^(?:Checks failed on |New review comments on )?PR ([\w.-]+\/[\w.-]+)#(\d+)/.exec(section);
    if (!ref) return null;
    const current = `https://github.com/${ref[1]}/pull/${ref[2]}`;
    if (url && url !== current) return null;
    url = current;
    const detail = section.slice(ref[0].length);
    if (section.startsWith("Checks failed on ") && detail.startsWith(":\n- `")) {
      const checks = detail.slice(2).split("\n");
      const instructions = sections.shift();
      if (!instructions?.startsWith("Find out why (") || !instructions.endsWith("fix it and push.") ||
          checks.some(line => !/^- `.+`/.test(line))) return null;
      rows.push("Failed checks · " + checks.map(line => line.split("`")[1]).join(", "));
    } else if (section.startsWith("New review comments on ") && detail.includes(". Read them (") && detail.endsWith("address them and push.")) {
      rows.push(detail.slice(2, detail.indexOf(". Read them (")));
    } else if (detail.startsWith(" now conflicts with its base branch (") && detail.endsWith("checks again and push.")) {
      rows.push("Merge conflict");
    } else return null;
  }
  return { heading: "PR activity", rows: [url, ...rows], warning: true };
}
