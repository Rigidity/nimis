import { toast } from "sonner";
import { useState } from "react";
import { desktopName, type DesktopState, type LinkedQuestion } from "@shared/desktop";
import type { CardItem } from "../cardAnswer";
import type { DraftStore } from "../drafts";
import { QuestionCard } from "../QuestionCard";
import { Card, Section } from "./parts";

export function linkedQuestions(peers: readonly DesktopState[], failed: boolean, refresh: () => void, draftsFor: (peer: DesktopState) => DraftStore) {
  const available = peers.filter(p => !failed && p.online && p.questions && p.trustId && p.device);
  const items = available.flatMap(p => p.questions!);
  const missing = peers.filter(p => !p.online || !p.questions).map(p => desktopName(p) + (!p.online ? " (offline)" : " (check version, control and privacy)"));
  return {
    waiting: items.filter(q => !q.body.decided).length,
    decided: items.filter(q => q.body.decided).length,
    needs: items.filter(q => !q.body.decided || q.stage === "soon").length,
    unavailable: failed ? "linked computers" : missing.join(", "),
    cards: available.map(peer => peer.questions!.length > 0 && (
      <Section key={peer.trustId} title={"Questions from " + desktopName(peer)} count={peer.questions!.length}>
        <Card>{peer.questions!.map(q => <LinkedCard key={q.id} peer={peer} question={q} drafts={draftsFor(peer)} refresh={refresh} />)}</Card>
      </Section>
    )),
  };
}

function LinkedCard({ peer, question, drafts, refresh }: { peer: DesktopState; drafts: DraftStore; question: LinkedQuestion; refresh: () => void }) {
  const [sent, setSent] = useState<string>();
  const { receipt, unanswered, ...row } = question;
  const item: CardItem = {
    ...row, state: { is: "open" }, threadId: null, projectId: null, toolUseId: null, leadId: null,
    answer: null, closed: null, held: null, unconfirmed: false, updatedAt: row.createdAt, reply: unanswered || row.body.reply ? { asked: "", answer: row.body.reply ?? null } : null,
  };
  const submit = async (response: { choice: string | null; note: string } | { askBack: string }) => {
    try {
      const { answerDelivery } = await window.nimis.desktop({ op: "answerLinked", device: peer.device!, trustId: peer.trustId!, answer: { receipt, response } });
      const saved = "askBack" in response ? "Question saved" : "Answer saved";
      if (answerDelivery === "saved") toast.warning(`${saved} on ${desktopName(peer)}. Resume the thread there to send it.`, { duration: Infinity, closeButton: true });
      if (answerDelivery === "unsent") toast.warning(`${saved} on ${desktopName(peer)} but the thread couldn’t receive it. Open the dashboard there to resend it.`, { duration: Infinity, closeButton: true });
      setSent(receipt);
      return true;
    } finally {
      refresh();
    }
  };
  if (sent === receipt) return <p role="status" className="p-4 text-sm">Saved on {desktopName(peer)}.</p>;
  return <QuestionCard item={item} store={drafts} actions={{
    answer: (_, response) => submit(response), askBack: (_, askBack) => submit({ askBack }),
  }} />;
}
