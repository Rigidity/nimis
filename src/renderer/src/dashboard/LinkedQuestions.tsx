import { toast } from "sonner";
import { useState } from "react";
import { desktopName, type DesktopState, type LinkedQuestion } from "@shared/desktop";
import type { CardItem } from "../cardAnswer";
import type { DraftStore } from "../drafts";
import { useOpenCard } from "../QuestionCard";
import { useKept } from "./keep";
import { SavedQuestion } from "./Questions";
import { Card, Section } from "./parts";

export function linkedQuestions(knownPeers: readonly DesktopState[] | undefined, failed: boolean, refresh: () => void, draftsFor: (peer: DesktopState) => DraftStore) {
  const peers = knownPeers ?? [];
  const available = peers.filter(p => !failed && p.online && p.questions && p.trustId && p.device);
  const items = available.flatMap(p => p.questions!);
  const missing = peers.filter(p => !p.online || !p.questions).map(p => desktopName(p) + (!p.online ? " (offline)" : " (check version and control)"));
  return {
    pending: !knownPeers && !failed,
    waiting: items.filter(q => !q.body.decided).length,
    decided: items.filter(q => q.body.decided).length,
    needs: items.filter(q => !q.body.decided || q.stage === "soon").length,
    unavailable: failed ? "linked computers" : missing.join(", "),
    cards: available.map(peer => peer.questions!.length > 0 && (
      <LinkedSection key={peer.trustId} peer={peer} drafts={draftsFor(peer)} refresh={refresh} />
    )),
  };
}

type LinkedProps = { peer: DesktopState; drafts: DraftStore; refresh: () => void };

function LinkedSection(props: LinkedProps) {
  const { peer } = props;
  const questions = peer.questions!;
  const kept = useKept<string | null>(`linked:${peer.trustId}:open`, null);
  const open = useOpenCard(questions.map(q => q.id), kept);
  return (
    <Section title={"Questions from " + desktopName(peer)} count={questions.length}>
      <Card>{questions.map(q => <LinkedCard key={q.id} {...props} question={q} open={open === q.id}
        onToggle={() => kept[1](open === q.id ? "" : q.id)} />)}</Card>
    </Section>
  );
}

function LinkedCard({ peer, question, drafts, refresh, open, onToggle }: LinkedProps & {
  question: LinkedQuestion; open: boolean; onToggle: () => void;
}) {
  const [sent, setSent] = useState<string>();
  const { receipt, unanswered, ...row } = question;
  const item: CardItem = {
    ...row, state: { is: "open" }, threadId: null, projectId: null, toolUseId: null, leadId: null,
    answer: null, closed: null, unconfirmed: false, updatedAt: row.createdAt, reply: unanswered || row.body.reply ? { asked: "", answer: row.body.reply ?? null } : null,
  };
  const submit = async (response: { choice: string | null; note: string }) => {
    try {
      const { answerDelivery } = await window.nimis.desktop({ op: "answerLinked", device: peer.device!, trustId: peer.trustId!, answer: { receipt, response } });
      if (answerDelivery === "saved") toast.warning(`Reply saved on ${desktopName(peer)}. Resume the thread there to send it.`, { duration: Infinity, closeButton: true });
      if (answerDelivery === "unsent") toast.warning(`Reply saved on ${desktopName(peer)} but the thread couldn’t receive it. Open the dashboard there to resend it.`, { duration: Infinity, closeButton: true });
      setSent(receipt);
      return true;
    } finally {
      refresh();
    }
  };
  if (sent === receipt) return <p role="status" className="p-4 text-sm wrap-anywhere">Saved on {desktopName(peer)}.</p>;
  return <SavedQuestion item={item} store={drafts} open={open} onToggle={onToggle} actions={{ answer: (_, response) => submit(response) }} />;
}
