import { ComposerSend } from "./ComposerSend";
import { ComposerOptions, type ComposerSettings } from "./PendingSettings";
import { checkCommand } from "./slashCommands";
import { CommandTextarea } from "./CommandTextarea";
import { memo, type RefObject, useMemo } from "react";
import { PromptInput, PromptInputBody, PromptInputFooter, type PromptInputMessage } from "@/components/ai-elements/prompt-input";
import { joinMessage, trimMessage } from "@shared/plainNames";
import { type DiffQuote, quoteBlock, quoteLabel } from "./diffQuotes";
import { splitReply } from "@shared/messageRefs";
import { ReplyQuote, useQuoteCheck } from "./MessageRefs";
import { readDraft, drafts, replyDraftKey, threadDraftKey, useDraft } from "./drafts";
import { AttachedFile } from "./Attachments";
import { showSendFailure } from "./attachmentFiles";
import { AttachButton, COMPOSER_ATTACHMENT_PROPS, ComposerAttachments, ComposerDropZone, sendWithComposerFiles, useComposerSend, useOpenRef } from "./ComposerAttachments";
import { insertAt, type PromptTemplate } from "@shared/templates";
import { SnippetMenu, useTemplateFill } from "./Templates";
import { insertIntoDraft, VoiceInput } from "./VoiceInput";
import { useInConversation, VoiceConversationControl } from "./VoiceConversation";
import { AutoReadButton } from "./ReadAloud";
import { setModel } from "./threadActions";

export const composerClass = "rounded-xl bg-card shadow-lg [&_[data-slot=input-group]]:rounded-xl";

/**
 * The reply box under a thread. It holds the draft itself, so a keystroke re-renders only the
 * composer, not the thread view and its timeline. The draft is saved as it's typed (see drafts.ts).
 */
export const Composer = memo(function Composer({
  model, provider, sessionId, activeSettings, permissionChange,
  threadId,
  permissionMode,
  effort,
  busy,
  settingUp,
  waiting,
  canSend,
  placeholder,
  textareaRef,
  voice,
  readAloud,
  assistant,
  snippets,
  dropZone,
  quotes,
  removeQuotes,
}: ComposerSettings & {
  quotes: DiffQuote[];
  removeQuotes: (quotes: DiffQuote[]) => void;
  sessionId: string | null;
  threadId: string;
  busy: boolean;
  settingUp: boolean;
  /** Whether the thread is waiting on the user: an approval or a question. */
  waiting: boolean;
  canSend: boolean;
  placeholder: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Whether voice input is on in Settings. */
  voice: boolean;
  /** Whether Read aloud is on in Settings. */
  readAloud: boolean;
  assistant: boolean;
  /** The snippets offered in the thread's project. */
  snippets: PromptTemplate[];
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
  const focusComposer = () => textareaRef.current?.focus({ preventScroll: true });
  const { fill, dialog: fillDialog } = useTemplateFill(focusComposer);

  // Puts a snippet where the cursor was (replacing what was selected), and the cursor after it.
  const insertSnippet = (snippet: PromptTemplate) => {
    // Read now: the fill dialog, if the snippet has blanks, takes the focus but leaves the selection.
    const el = textareaRef.current;
    const start = el?.selectionStart ?? draft.length;
    const end = el?.selectionEnd ?? draft.length;
    fill(snippet, (text) => {
      const inserted = insertAt(draft, start, end, text);
      setDraft(inserted.draft, undefined, inserted.cursor);
      // Once React has put the text in. The menu or dialog then hands the focus back here (focusComposer), keeping the cursor.
      setTimeout(() => {
        el?.focus({ preventScroll: true });
        el?.setSelectionRange(inserted.cursor, inserted.cursor);
      }, 0);
    });
  };

  // Rejects when it fails, so the composer keeps the attachments to try again.
  const send = async (files: PromptInputMessage["files"]) => {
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
        await sendWithComposerFiles(files, { onProgress: guard.onProgress, signal, commit: guard.commit }, (uploads) => window.nimis.sendMessage(threadId, text, uploads, settingUp, plainNames));
      } catch (err) {
        // The text and quotes are still there to send again, unless the thread was opened again
        // meanwhile: its quotes went with the old view, so they go back into the text instead.
        if (!open.current && quotes.length) drafts.save(key, joinMessage([...quotes.map(quoteBlock), drafts.trimmed(key)]));
        showSendFailure(err, signal, files, open);
        throw err;
      }
      // Kept (read-only) until it's sent, so closing the window while big files copy doesn't lose the text.
      if (drafts.snapshot(key) === snapshot) setDraft("");
      if (drafts.get(replyDraftKey(threadId)) === replyDraft) setReplyDraft("");
      removeQuotes(quotes);
    } finally {
      guard.done();
    }
  };

  // The fill dialog sits outside the composer's form: React events bubble through portals, so
  // submitting it from inside would send the message too.
  return (
    <>
      {fillDialog}
      {quoteCheck.dialog}
      <PromptInput className={composerClass} onSubmitCapture={guard.onSubmitCapture} onSubmit={(message) => send(message.files)} {...COMPOSER_ATTACHMENT_PROPS}>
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
          <CommandTextarea textareaRef={textareaRef} placeholder={placeholder} value={draft} setValue={setDraft}
            threadId={threadId} sessionId={sessionId} providers={[provider]} model={model} onModel={m => void setModel(threadId, m)}
            canClear={assistant && !busy} quoted={quotes.length > 0 || !!reply} disabled={!canSend} readOnly={guard.sending} />
        </PromptInputBody>
        {/* The buttons take a second row when the settings' labels wouldn't fit beside them. */}
        <PromptInputFooter className="@container/composer flex-wrap">
          <ComposerOptions model={model} activeSettings={activeSettings} permissionChange={permissionChange} provider={provider} threadId={threadId} permissionMode={permissionMode} effort={effort} />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {readAloud && !conversing && <AutoReadButton />}
            {assistant && voice && <VoiceConversationControl threadId={threadId} busy={busy} waiting={waiting} readAloud={readAloud} disabled={!canSend} />}
            <VoiceInput assistant={assistant} enabled={voice && !conversing} disabled={!canSend || guard.sending} context={{ threadId }} onText={insertIntoDraft(textareaRef, draft, setDraft)} />
            <SnippetMenu snippets={snippets} onPick={insertSnippet} returnFocus={focusComposer} disabled={!canSend || guard.sending} />
            <AttachButton disabled={!canSend || guard.sending} />
            <ComposerSend keepStop={!!activeSettings && activeSettings.permissionMode !== permissionMode} threadId={threadId} busy={busy} sending={guard.sending} canSend={canSend && !guard.sending} hasText={!!draft.trim() || quotes.length > 0} />
          </div>
        </PromptInputFooter>
      </PromptInput>
    </>
  );
});
