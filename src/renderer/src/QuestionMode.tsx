import { MessageCircleQuestion } from "lucide-react";
import { createContext, useContext } from "react";
import { chosenQuestionMode, DEFAULT_QUESTION_MODES, type QuestionMode, type QuestionModes } from "@shared/dashboard";
import type { Thread } from "@shared/types";
import { Card } from "@/components/ui/card";
import { ContextMenuRadioGroup, ContextMenuRadioItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { showError } from "./errors";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";

const STEPS: { value: QuestionMode; label: string; description: string }[] = [
  { value: "ask", label: "Stop and ask", description: "The thread waits until you answer." },
  { value: "dashboard", label: "Ask on the dashboard", description: "Only the work that needs the answer waits." },
  { value: "decide", label: "Decide cheap ones for now", description: "The agent makes choices that are easy to change and lists them on the dashboard. It asks about the rest there." },
];
const step = (mode: QuestionMode) => STEPS.find((s) => s.value === mode)!;

const GROUPS: { key: keyof QuestionModes; title: string; description: string }[] = [
  { key: "agents", title: "Assistant, agents and schedules", description: "The assistant, and threads that agents or schedules start." },
  { key: "own", title: "Threads you start", description: "Work you're usually there for." },
];

/** What agents do with a question for the user, for each group of threads. */
export function QuestionSettings({ value, onChange }: { value: QuestionModes; onChange: (value: QuestionModes) => void }) {
  return (
    <>
      <p className="-mt-1 text-xs text-muted-foreground">What an agent does when it has a question. To choose for one thread, open its menu and pick “When it has a question”. Permission requests, and threads in Plan mode, always stop and ask.</p>
      <Card className="gap-0 py-0">
        {GROUPS.map(({ key, title, description }) => (
          <SettingRow key={key} id={`questions-${key}`} title={title} description={<><p>{description}</p><p className="mt-0.5">{step(value[key]).description}</p></>}>
            <OptionSelect id={`questions-${key}`} label={title} options={STEPS} value={value[key]} onChange={(mode) => onChange({ ...value, [key]: mode })} />
          </SettingRow>
        ))}
      </Card>
    </>
  );
}

/** The questionModes setting, for QuestionSubmenu. */
export const QuestionDefaults = createContext<QuestionModes>(DEFAULT_QUESTION_MODES);

/** A thread's own choice, in a sidebar row's right-click menu or the thread header's More menu. Only where the thread lives. */
export function QuestionSubmenu({ thread, menu = "context", disabled }: { thread: Thread; menu?: "context" | "dropdown"; disabled?: boolean }) {
  const modes = useContext(QuestionDefaults);
  const [Sub, Trigger, Content, Group, Item] = menu === "context"
    ? [ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent, ContextMenuRadioGroup, ContextMenuRadioItem]
    : [DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuRadioGroup, DropdownMenuRadioItem];
  const fallback = step(chosenQuestionMode({ ...thread, questionMode: null }, { questionModes: modes }));
  const choose = (value: string) => void window.nimis.setQuestionMode(thread.id, value === "default" ? null : value as QuestionMode).catch(showError);
  return (
    <Sub>
      <Trigger className="gap-2" disabled={disabled}>
        <MessageCircleQuestion /> When it has a question
      </Trigger>
      <Content className="w-60">
        <Group value={thread.questionMode ?? "default"} onValueChange={choose}>
          <Item value="default">
            <span className="flex flex-col">Use the setting<span className="text-xs text-muted-foreground">{fallback.label}</span></span>
          </Item>
          {STEPS.map(({ value, label }) => <Item key={value} value={value}>{label}</Item>)}
        </Group>
        {thread.permissionMode === "plan"
          ? <p className="px-2 py-1.5 text-xs text-muted-foreground">In Plan mode it always stops and asks.</p>
          : chosenQuestionMode(thread, { questionModes: modes }) !== "ask" && (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">Work started from another computer stops and asks in chat while questions can’t be shared.</p>
          )}
      </Content>
    </Sub>
  );
}
