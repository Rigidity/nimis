// The panel for a thread's side chat: questions about the thread, answered beside it without adding to it.

import { ArrowUp, MessageCircleQuestion, Reply, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { plain } from "@shared/messageRefs";
import { type SideExchange, SIDE_QUESTION_MAX } from "@shared/sideChat";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { endsInDiagram } from "@/lib/mermaid";
import { parseChatBlocks } from "@/lib/markdownPlugins";
import { useLocked } from "./decisionOwner";
import { drafts, sideDraftKey, useDraft } from "./drafts";
import { showError } from "./errors";
import { type Missing, useFirstLoad } from "./firstLoad";
import { LoadFailure } from "./LoadFailure";
import { RESPONSE_COMPONENTS } from "./Links";
import { TextWithRefs } from "./MessageRefs";
import { touchScreen } from "./narrow";
import { shouldSubmitOnEnter } from "./promptEnter";
import { PanelNotice, PlacementButtons, SidePanel } from "./SidePanel";

interface SideChatState {
  exchanges: SideExchange[];
  ended?: string;
}

/** The chat after an update. One with `from` brings only the exchanges from there on, while an answer is written. */
export function withUpdate(chat: SideChatState, { from, exchanges, ended }: SideChatState & { from?: number }): SideChatState {
  if (!from) return { exchanges, ended };
  // Until the ones before it have loaded, there's nowhere to put it. A later update brings it again.
  return chat.exchanges.length < from ? chat : { exchanges: [...chat.exchanges.slice(0, from), ...exchanges] };
}

/** The chat so far, kept current. `missing` says why it couldn't be loaded, so that it isn't taken for a new one. */
export function useSideChat(threadId: string): SideChatState & { missing: Missing | null } {
  const [chat, setChat] = useState<SideChatState>({ exchanges: [] });
  const { missing, first } = useFirstLoad();
  useEffect(() => {
    let latest = 0;
    let had = false;
    const got = () => {
      had = true;
      first.clear();
    };
    const load = () => {
      const mine = ++latest;
      window.nimis.sideChat(threadId).then(
        (exchanges) => {
          if (mine !== latest) return;
          setChat({ exchanges });
          got();
        },
        (err) => {
          if (mine !== latest) return;
          if (had) showError(err);
          else first.failed(err);
        },
      );
    };
    first.clear();
    first.load = load;
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync") load();
      if (e.type !== "side-chat-updated" || e.threadId !== threadId) return;
      // A whole chat is newer than whatever is being loaded.
      if (!e.from) {
        latest++;
        got();
      }
      setChat((c) => withUpdate(c, e));
    });
    load();
    return () => {
      latest = -1;
      off();
    };
  }, [threadId]);
  return { ...chat, missing };
}

export function SideChatPanel({ threadId, agent, tab, focus, onSend, onPlacement, onClose }: {
  threadId: string;
  /** What the thread's agent is called. */
  agent: string;
  tab: boolean;
  /** Whether it takes the cursor as it opens, rather than leaving it in the thread's composer. */
  focus: boolean;
  /** Puts an answer in the thread's composer, unless it can't take one now. */
  onSend?: (text: string) => void;
  onPlacement?: (tab: boolean) => void;
  /** Hides the panel and discards the chat. */
  onClose: () => void;
}) {
  const { exchanges, ended, missing } = useSideChat(threadId);
  const [question, setQuestion] = useDraft(sideDraftKey(threadId));
  const [asking, setAsking] = useState(false);
  const composing = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const running = exchanges.at(-1)?.status === "running";
  const held = useLocked();
  const canAsk = !!question.trim() && !running && !asking && !held;
  const focusInput = () => {
    if (!touchScreen()) input.current?.focus();
  };
  useEffect(() => {
    if (focus) focusInput();
  }, []);

  const ask = async () => {
    if (!canAsk) return;
    // The button is disabled while the question is sent, which would drop the focus.
    focusInput();
    setAsking(true);
    try {
      await window.nimis.askSideChat(threadId, question);
      // Unless something else was typed meanwhile.
      if (drafts.get(sideDraftKey(threadId)) === question) setQuestion("");
    } catch (err) {
      showError(err);
    } finally {
      setAsking(false);
    }
  };

  return (
    <SidePanel widthKey="nimis.sideChatWidth" label="Resize the side chat" tab={tab}>
      {/* Typing in here goes to its own box (see typeToFocus.ts). */}
      <div data-side-chat className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b py-1.5 pr-2 pl-3">
          <span className="min-w-0 flex-1 truncate text-sm font-medium">Side chat</span>
          <span className="flex shrink-0 items-center">
            <PlacementButtons tab={tab} name="side chat" hide="Close" onPlacement={onPlacement} onHide={onClose} />
          </span>
        </div>
        {missing ? (
          <div className="flex min-h-0 flex-1 flex-col justify-center p-6 text-sm">
            <LoadFailure text={`Couldn't load this side chat. ${missing.reason}`} retry={missing.retry} />
          </div>
        ) : exchanges.length === 0 ? (
          <PanelNotice icon={<MessageCircleQuestion />} title="Ask about this thread" className="min-h-0 flex-1 p-6">
            <span className="max-w-72">{ended ?? `${agent} answers from the conversation so far, even mid-turn. Nothing here is added to the thread, and closing this discards it.`}</span>
          </PanelNotice>
        ) : (
          <Conversation className="min-h-0 flex-1">
            <ConversationContent className="gap-5 p-4">
              {exchanges.map((e, i) => <Exchange key={i} exchange={e} onSend={onSend} />)}
            </ConversationContent>
            <ConversationScrollButton />
          </Conversation>
        )}
        <form
          className="flex items-end gap-2 border-t p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void ask();
          }}
        >
          <Textarea
            ref={input}
            aria-label="Side question"
            placeholder="Ask a side question…"
            className="max-h-40 min-h-9 flex-1 resize-none py-1.5"
            rows={1}
            maxLength={SIDE_QUESTION_MAX}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={() => (composing.current = false)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !shouldSubmitOnEnter(e.nativeEvent, touchScreen(), composing.current)) return;
              e.preventDefault();
              void ask();
            }}
          />
          {running ? (
            <Button type="button" size="icon" variant="secondary" aria-label="Stop answering" title="Stop answering" disabled={held} onClick={() => {
              focusInput();
              void window.nimis.stopSideChat(threadId).catch(showError);
            }}>
              <Square />
            </Button>
          ) : (
            <Button type="submit" size="icon" aria-label="Ask" title="Ask" disabled={!canAsk}>
              <ArrowUp />
            </Button>
          )}
        </form>
      </div>
    </SidePanel>
  );
}

/** An answer for the thread's message box, as plain text. The box trims what it sends, so words go before a leading / rather than a space. */
export const answerToSend = (answer: string) => plain(answer).replace(/^\//, "From the side chat: /");

export function Exchange({ exchange: { question, answer, status, activity, error }, onSend }: { exchange: SideExchange; onSend?: (text: string) => void }) {
  return (
    <>
      <Message from="user">
        <MessageContent className="wrap-anywhere whitespace-pre-wrap"><TextWithRefs text={question} /></MessageContent>
      </Message>
      <Message from="assistant" className="max-w-full">
        {answer && (
          <MessageContent className="w-full">
            {/* Drawn anew once finished: a diagram whose end can't be drawn would keep the drawing of its start. */}
            <MessageResponse key={status === "running" ? "running" : "ended"} isAnimating={status === "running" && endsInDiagram(answer)} parseMarkdownIntoBlocksFn={parseChatBlocks} components={RESPONSE_COMPONENTS}>{answer}</MessageResponse>
          </MessageContent>
        )}
        {status === "running" && <Shimmer className="text-sm" duration={1.6}>{`${activity ?? "Working"}…`}</Shimmer>}
        {status === "stopped" && <span className="text-sm text-muted-foreground">Stopped. {error}</span>}
        {status === "failed" && <span role="alert" className="text-sm wrap-anywhere text-destructive">{error}</span>}
        {status === "done" && answer && onSend && (
          <Button variant="ghost" size="sm" className="-ml-2 w-fit text-muted-foreground" title="Put this in the thread's message box, to edit before sending" onClick={() => onSend(answerToSend(answer))}>
            <Reply />
            Send to thread
          </Button>
        )}
      </Message>
    </>
  );
}
