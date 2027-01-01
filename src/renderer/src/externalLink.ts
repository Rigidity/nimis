import { itemAtUrl } from "@shared/links";
import { sendsInFlight } from "./attachmentFiles";
import { submissions } from "./dashboard/submissions";
import { hasUnsentReply } from "./dashboard/keep";
import type { QuestionChoice } from "@shared/questions";
import { type DraftStore, drafts } from "./drafts";
import { hasEditorDraft } from "./reloadDrafts";
import { dictating, pendingTranscripts } from "./voice";

/** Let mobile browsers hand a PR to GitHub without first requesting a new window.
 * If it stays on the web, Back returns to Nimis. Electron needs _blank for its system browser handler. */
export function externalTarget(href: string) {
  const nav = globalThis.navigator;
  if (!nav || /Electron\//i.test(nav.userAgent)) return "_blank";
  // iPadOS can report a desktop Mac user agent.
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
  if (mobile && URL.canParse(href)) {
    const url = new URL(href);
    if (url.protocol === "https:" && itemAtUrl(url.href)?.kind === "github-pr") return "_self";
  }
  return "_blank";
}

type Answers = Map<string, Map<string, QuestionChoice>>;
type PeerBuffer = { drafts: DraftStore; questions: Answers };

// These stores belong to the app, including while a question or linked thread is off screen.
let pendingAnswers: (() => boolean) | undefined;
export function watchAnswerDrafts(local: Answers, peers: Map<string, PeerBuffer>, approvals?: readonly { id: string }[]) {
  const answered = (questions: Answers) => {
    for (const [id, choices] of questions) {
      // Local answers can outlive requests resolved on another device.
      if (questions === local && approvals && !approvals.some(a => a.id === id)) continue;
      for (const choice of choices.values()) if (choice.other || choice.picked.length) return true;
    }
    return false;
  };
  pendingAnswers = () => {
    if (answered(local)) return true;
    for (const peer of peers.values()) {
      if (peer.drafts.hasMemoryOnlyDraft() || answered(peer.questions)) return true;
    }
    return false;
  };
  return () => { pendingAnswers = undefined; };
}

// Back can reload Nimis. Check at activation, even if the link rendered before the
// user started a reply or attached files. Keep these in-memory drafts in this tab.
function mobilePrTarget() {
  if (hasEditorDraft() || dictating() || pendingTranscripts.size || pendingAnswers?.() || drafts.hasMemoryOnlyDraft()) return "_blank";
  // A send can outlive its composer or dashboard row.
  if (sendsInFlight.hasPending() || submissions().some(action => action.status === "sending")) return "_blank";
  return hasUnsentReply() || document.querySelector("[data-composer-files], [data-queue-editor]") ? "_blank" : "_self";
}

export function externalLinkProps(href: string) {
  const target = externalTarget(href);
  return target === "_blank" ? { target } : {
    target,
    onClickCapture: ({ currentTarget }: { currentTarget: HTMLAnchorElement }) => {
      currentTarget.target = mobilePrTarget();
    },
  };
}

/** Sidebar buttons and toast actions can't contain a link. Follow one during the tap,
 * keeping the same referrer protection as the visible anchors. */
export function openExternalLink(href: string) {
  if (externalTarget(href) === "_blank" || mobilePrTarget() === "_blank") {
    window.open(href, "_blank", "noreferrer");
    return;
  }
  const link = document.createElement("a");
  link.href = href;
  link.target = "_self";
  link.rel = "noreferrer";
  link.click();
}
