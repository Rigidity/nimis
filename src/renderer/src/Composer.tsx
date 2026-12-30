import { ComposerSend } from "./ComposerSend";
import { ALTERNATIVE, runningActions } from "./composerActions";
import { ComposerOptions, type ComposerSettings } from "./PendingSettings";
import { checkCommand } from "./slashCommands";
import { CommandTextarea } from "./CommandTextarea";
import { memo, type RefObject, useMemo } from "react";
import { PromptInput, PromptInputBody, PromptInputFooter, type PromptInputMessage } from "@/components/ai-elements/prompt-input";
import { joinMessage, trimMessage } from "@shared/plainNames";
import { type DiffQuote, quoteBlock, quoteLabel } from "./diffQuotes";
import { splitReply } from "@shared/messageRefs";
import { isSlashCommand, type ComposerAction, type ThreadQueue } from "@shared/types";
import { ReplyQuote, useQuoteCheck } from "./MessageRefs";
import { readDraft, drafts, replyDraftKey, threadDraftKey, useDraft } from "./drafts";
import { AttachedFile } from "./Attachments";
import { showSendFailure } from "./attachmentFiles";
import { AttachButton, COMPOSER_ATTACHMENT_PROPS, ComposerAttachments, ComposerDropZone, sendWithComposerFiles, useComposerSend, useOpenRef } from "./ComposerAttachments";
import { insertIntoDraft, VoiceInput } from "./VoiceInput";
import { useInConversation, VoiceConversationControl } from "./VoiceConversation";
import { AutoReadButton } from "./ReadAloud";
import { setModel } from "./threadActions";
import { Lockable } from "./Lockable";

export const composerClass = "rounded-xl bg-card shadow-lg [&_[data-slot=input-group]]:rounded-xl";

/**
 * The reply box under a thread. It holds the draft itself, so a keystroke re-renders only the
 * composer, not the thread view and its timeline. The draft is saved as it's typed (see drafts.ts).
 */
export const Composer = memo(function Composer({
  model, provider, sessionId, activeSettings, permissionChange,
  threadId,
  turnBoundary, turn,
  queue,
  permissionMode,
  effort,
  busy,
  joinsTurn,
  preferred,
  settingUp,
  waiting,
  canSend,
  held = false,
  locked = false,
  placeholder,
  suggestion,
  textareaRef,
  voice,
  readAloud,
  assistant,
  dropZone,
  quotes,
  removeQuotes,
}: ComposerSettings & {
  quotes: DiffQuote[];
  removeQuotes: (quotes: DiffQuote[]) => void;
  sessionId: string | null;
  threadId: string;
  turnBoundary?: number;
  /** Changes with each turn, but not as messages join one. */
  turn?: number;
  queue: ThreadQueue | null;
  busy: boolean;
  /** The running turn can take input, subject to the draft and a final check on delivery. */
  joinsTurn: boolean;
  preferred: ComposerAction;
  settingUp: boolean;
  /** Whether the thread is waiting on the user: an approval or a question. */
  waiting: boolean;
  canSend: boolean;
  /** It can be typed in but not sent yet. */
  held?: boolean;
  /** Nothing else can be done to the thread now either, like stopping it. */
  locked?: boolean;
  placeholder: string;
  suggestion?: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Whether voice input is on in Settings. */
  voice: boolean;
  /** Whether Read aloud is on in Settings. */
  readAloud: boolean;
  assistant: boolean;
  /** Where files can be dropped to attach them (see ComposerDropZone). */
  dropZone: RefObject<HTMLElement | null>;
}) {
  const [draft, setDraft, snapshot] = useDraft(threadDraftKey(threadId));
  /** The message being replied to, as the block the message will start with. */
  const [replyDraft, setReplyDraft] = useDraft(replyDraftKey(threadId));
  const { block, reply } = useMemo(() => splitReply(replyDraft), [replyDraft]);
  const quoteCheck = useQuoteCheck();
  const guard = useComposerSend(threadDraftKey(threadId));
  const open = useOpenRef();
  /** In a hands-free conversation with the assistant, which takes the microphone from dictation meanwhile. */
  const conversing = useInConversation(threadId);

  const actions = busy ? runningActions(preferred, joinsTurn && (quotes.length > 0 || !!reply || !isSlashCommand(draft.trim()))) : null;

  // Rejects when it fails, so the composer keeps the attachments to try again.
  const send = async (files: PromptInputMessage["files"], later: boolean | undefined) => {
    try {
      const key = threadDraftKey(threadId);
      const body = joinMessage([...quotes.map(quoteBlock), trimMessage(readDraft(snapshot))]);
      if (!body.text && !files.length) return;
      const { text, plainNames } = joinMessage([block, body]);
      // Rejected, so the attachments stay too.
      if (!(await quoteCheck.check(text))) throw new Error("Not sent.");
      const signal = guard.signal();
      try {
        checkCommand(text, provider, !!sessionId, files.length > 0);
        await sendWithComposerFiles(files, { about: threadId, onProgress: guard.onProgress, signal, commit: guard.commit }, (uploads) => window.nimis.sendMessage(threadId, text, uploads, settingUp, plainNames, later));
      } catch (err) {
        // The text and quotes are still in the draft to send again.
        showSendFailure(err, signal, files, open);
        throw err;
      }
      // Kept (read-only) until it's sent, so closing the window while big files copy doesn't lose the text.
      drafts.clearSent(key, snapshot);
      if (drafts.get(replyDraftKey(threadId)) === replyDraft) setReplyDraft("");
      removeQuotes(quotes);
    } finally {
      guard.done();
    }
  };

  return (
    <>
      {quoteCheck.dialog}
      <PromptInput
        className={composerClass}
        onSubmitCapture={guard.onSubmitCapture}
        onSubmit={(message, event) => {
          // Capture the displayed action before checking quotes or copying files. Idle Send leaves delivery up to the host.
          const alternate = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === ALTERNATIVE;
          const action = alternate ? actions?.alternative : actions?.primary;
          return send(message.files, action === undefined ? undefined : action === "queue");
        }}
        {...COMPOSER_ATTACHMENT_PROPS}
      >
        <ComposerDropZone zone={dropZone} disabled={!canSend || guard.sending} />
        <ComposerAttachments progress={guard.progress} cancelState={guard.cancelState} onCancel={guard.cancel} />
        {reply && <ReplyQuote reply={reply} className="px-3 pt-3 pb-1" onRemove={guard.sending ? undefined : () => setReplyDraft("")} />}
        {quotes.length > 0 && (
          <div className="flex max-h-28 w-full flex-wrap gap-2 overflow-y-auto px-3 pt-3 pb-1">
            {quotes.map((quote, index) => (
              <AttachedFile
                key={index}
                name={quoteLabel(quote)}
                title={quoteBlock(quote)}
                onRemove={guard.sending ? undefined : () => removeQuotes([quote])}
              />
            ))}
          </div>
        )}
        <PromptInputBody>
          <CommandTextarea textareaRef={textareaRef} placeholder={placeholder} suggestion={suggestion} value={draft} setValue={setDraft}
            threadId={threadId} sessionId={sessionId} providers={[provider]} model={model} onModel={m => void setModel(threadId, m)}
            canClear={assistant && !busy} quoted={quotes.length > 0 || !!reply} disabled={!canSend} readOnly={guard.sending} />
        </PromptInputBody>
        {/* The buttons take a second row when the settings' labels wouldn't fit beside them. */}
        <PromptInputFooter className="@container/composer flex-wrap">
          <Lockable locked={locked}>
            <ComposerOptions model={model} activeSettings={activeSettings} permissionChange={permissionChange} provider={provider} threadId={threadId} permissionMode={permissionMode} effort={effort} />
          </Lockable>
          <div className="ml-auto flex min-w-0 flex-wrap justify-end items-center gap-1">
            {readAloud && !conversing && <AutoReadButton />}
            {assistant && voice && <VoiceConversationControl threadId={threadId} busy={busy} waiting={waiting} readAloud={readAloud} disabled={!canSend} held={held} />}
            <VoiceInput assistant={assistant} enabled={voice && !conversing} disabled={!canSend || guard.sending} context={{ threadId }} draftKey={threadDraftKey(threadId)} onText={insertIntoDraft(textareaRef, draft, setDraft)} />
            <AttachButton disabled={!canSend || guard.sending} />
            <Lockable locked={locked}><ComposerSend key={turn} turnBoundary={turnBoundary} queue={queue} keepStop={!!activeSettings && activeSettings.permissionMode !== permissionMode} threadId={threadId} actions={actions} sending={guard.sending} canSend={canSend && !guard.sending && !held} hasText={!!draft.trim() || quotes.length > 0} /></Lockable>
          </div>
        </PromptInputFooter>
      </PromptInput>
    </>
  );
});
