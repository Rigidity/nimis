import { insertAt } from "@shared/templates";
import { touchScreen } from "./narrow";
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { PromptInputTextarea } from "@/components/ai-elements/prompt-input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { capabilities, modelOptions, providerLabel, providerOfModel, type ProviderId } from "@shared/providers";
import type { ProviderCommand } from "@shared/types";
import { useHasAttachments } from "./ComposerAttachments";
import { boxEntered } from "./insertion";
import { ALTERNATIVE } from "./composerActions";
import { modelPickerOpen, useCodexModels } from "./codexModels";
import { startNewSession } from "./threadActions";
import { choiceIndex, commandChoices, commandToken, type Choice } from "./slashCommands";

interface Props {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  setValue: (text: string, picked?: number, cursor?: number) => void;
  model: string | null;
  providers: readonly ProviderId[];
  onModel: (model: string) => void;
  threadId?: string;
  sessionId?: string | null;
  canClear?: boolean;
  quoted?: boolean;
  disabled?: boolean;
  readOnly: boolean;
  placeholder: string;
  /** What the user might say next, shown dimmed in the empty box until it's used or they write something else. */
  suggestion?: string;
}

export function CommandTextarea({ textareaRef, value, setValue, model, providers, onModel, threadId,
  sessionId, canClear, quoted, disabled, readOnly, placeholder, suggestion }: Props) {
  const id = useId();
  const codexModels = useCodexModels();
  const files = useHasAttachments();
  const [cursor, setCursor] = useState<number | null>(null);
  const [selection, setSelection] = useState<number | string>(0);
  const [page, setPage] = useState<Choice["action"]>();
  const [commands, setCommands] = useState<ProviderCommand[]>([]);
  const token = cursor === null || disabled || readOnly ? null : commandToken(value, cursor);
  const discover = !!token && !!threadId;
  const pickingCodex = !!token && page === "model" && providers.includes("codex");
  useEffect(() => modelPickerOpen(pickingCodex), [pickingCodex]);
  useEffect(() => {
    setCommands([]);
    if (!discover || !threadId) return;
    let current = true;
    window.nimis.composerCommands(threadId).then(items => {
      if (current) setCommands(items);
    }).catch(() => {}); // Built-in actions still work if the agent went away.
    return () => { current = false; };
  }, [discover, threadId, sessionId]);

  const standalone = !files && !quoted;
  const alone = token?.start === 0 && value.trimEnd().length === token.end;
  const allowClear = !!(canClear && standalone && sessionId && alone);
  function choices(): Choice[] {
    if (!token) return [];
    if (page === "model") return modelOptions(model, providers, codexModels).map(m => ({
      label: m.label, description: providerLabel(providerOfModel(m.value)) + (model === m.value ? " · selected" : ""), model: m.value,
    }));
    if (page === "clear") return allowClear ? [{
      label: "Start new session", description: "Keeps history and holds. Clears temporary defaults and prior merge instructions.",
    }] : [];
    return commandChoices(token, commands, { standalone, compact: !!sessionId && capabilities(providers[0]).compact && (providers[0] !== "codex" || alone),
      clear: allowClear, codex: providers[0] === "codex" });
  }
  const rows = choices();
  const selected = choiceIndex(rows, selection);
  useEffect(() => {
    document.getElementById(id + selected)?.scrollIntoView({ block: "nearest" });
  }, [id, selected, page, token?.query, token?.skillsOnly]);

  function reset(position: number | null) {
    setCursor(position);
    setSelection(0);
    setPage(undefined);
  }

  function reopen(el: HTMLTextAreaElement) {
    if (el.selectionStart === el.selectionEnd) reset(el.selectionStart);
  }

  const pendingCursor = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    const position = pendingCursor.current;
    pendingCursor.current = null;
    if (position !== null && el && document.activeElement === el) el.setSelectionRange(position, position);
  });

  function pick(row: Choice) {
    const el = textareaRef.current;
    if (!el || !token || el.value !== value) return;
    el.focus({ preventScroll: true });
    if (row.action) {
      setSelection(row.action === "model" ? modelOptions(model, providers, codexModels)[0]?.value ?? 0 : 0);
      setPage(row.action);
      return;
    }
    let replacement = "";
    if (row.model) onModel(row.model);
    else if (page === "clear" && threadId && allowClear) void startNewSession(threadId);
    else replacement = row.label + " ";
    reset(null);
    const inserted = insertAt(value, token.start, token.end, replacement);
    pendingCursor.current = inserted.cursor;
    setValue(inserted.draft, replacement.startsWith("$") ? token.start : undefined, inserted.cursor);
  }

  // With files or a quote, the message is already about something else.
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => setDismissed(false), [suggestion, threadId]);
  const suggested = !dismissed && !value && standalone && !disabled && !readOnly && !rows.length ? suggestion : undefined;
  function takeSuggestion() {
    if (!suggested || textareaRef.current?.value) return;
    textareaRef.current?.focus({ preventScroll: true });
    reset(null);
    pendingCursor.current = suggested.length;
    setValue(suggested, undefined, suggested.length);
  }

  return <>
    {rows.length > 0 && <div id={id} role="listbox" aria-label={page === "model" ? "Models" : "Commands"}
      className="max-h-[min(30dvh,16rem)] w-full shrink-0 overflow-y-auto overscroll-contain border-b bg-popover p-1 text-popover-foreground">
      {rows.map((row, i) => <button key={row.model ?? row.label} type="button" tabIndex={-1} role="option"
        id={id + i} aria-selected={selected === i} onMouseDown={e => e.preventDefault()}
        aria-label={row.stackDescription ? `${row.label} ${row.description}` : undefined}
        title={row.stackDescription ? row.description : undefined}
        onClick={() => pick(row)}
        className="flex min-h-11 w-full flex-wrap items-center gap-x-3 rounded-lg px-3 py-1.5 text-left text-sm hover:bg-muted aria-selected:bg-accent aria-selected:text-accent-foreground">
        <span className="font-medium break-all">{row.label}</span>
        <span className={cn("text-xs text-muted-foreground", row.stackDescription
          ? "mt-0.5 line-clamp-2 min-w-0 basis-full wrap-anywhere"
          : "min-w-32 flex-1 break-words")}>{row.description}</span>
      </button>)}
    </div>}
    <PromptInputTextarea ref={textareaRef} autoFocus={!threadId} className={threadId ? "min-h-13" : "min-h-30"}
      value={value} disabled={disabled} readOnly={readOnly} placeholder={suggested ?? placeholder}
      aria-label={suggested && placeholder} aria-describedby={suggested && `${id}suggestion ${id}dismiss`}
      aria-autocomplete="list" aria-controls={rows.length ? id : undefined}
      aria-activedescendant={selected >= 0 ? id + selected : undefined}
      onFocus={e => {
        boxEntered(e.currentTarget);
        reopen(e.currentTarget);
      }}
      onClick={e => reopen(e.currentTarget)}
      onBlur={() => reset(null)}
      onChange={e => {
        setValue(e.target.value, undefined, e.target.selectionStart);
        reset(e.target.selectionStart);
      }}
      onSelect={e => {
        const el = e.currentTarget;
        if (el.selectionStart !== el.selectionEnd) reset(null);
        else if (cursor !== null && el.selectionStart !== cursor) reset(el.selectionStart);
      }}
      onKeyDownCapture={e => {
        if (e.nativeEvent.isComposing || e.shiftKey) return;
        if (e.key === "Tab" && page === "clear") return;
        if (e.key === "Enter") {
          if (touchScreen() && !e.metaKey && !e.ctrlKey && !e.altKey) return;
          // Selection can close the menu before the key is released.
          if (e.repeat) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          const alternative = e.altKey && !e.metaKey && !e.ctrlKey && e.currentTarget.form?.querySelector<HTMLButtonElement>(`button[name="${ALTERNATIVE}"]`);
          if (alternative) {
            alternative.click();
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        }
        if (suggested && (e.key === "Tab" || e.key === "ArrowRight" || e.key === "Escape") && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") setDismissed(true);
          else takeSuggestion();
          return;
        }
        if (!rows.length || e.ctrlKey || e.metaKey || e.altKey) return;
        if (!["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") reset(null);
        else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          const next = (e.key === "ArrowUp" ? Math.max(selected, 0) + rows.length - 1 : selected + 1) % rows.length;
          setSelection(rows[next].model ?? next);
        } else if (!e.repeat && selected >= 0) pick(rows[selected]);
      }} />
    {suggested && <div className="flex w-full px-2">
      <Button id={id + "suggestion"} aria-label={`Use suggestion: ${suggested}`} type="button" variant="ghost" size="sm" className="touch-target relative h-7 gap-1.5 px-2 text-xs text-muted-foreground"
        onMouseDown={e => e.preventDefault()} onClick={takeSuggestion}>
        Use suggestion
        <kbd className="rounded border px-1 font-sans text-[10px] pointer-coarse:hidden">Tab</kbd>
      </Button>
      <span className="sr-only" id={id + "dismiss"}>Press Tab or Right Arrow to accept, or Escape to dismiss.</span>
    </div>}
  </>;
}
