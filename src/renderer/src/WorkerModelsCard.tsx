import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { modelLabel, modelOptions, providerOfModel, type ProviderId } from "@shared/providers";
import { EFFORT_LEVELS, type EffortLevel, type ProviderUsage, usageStopFor } from "@shared/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import {
  choiceModels,
  chooseWorkerModel,
  MAX_WORKER_CHOICES,
  nextChoice,
  providerUnavailable,
  type TaskComplexity,
  turnedOn,
  type ChoiceState,
  choiceStateLabel,
  withAllowedModel,
  withChoice,
  withChoiceMoved,
  withEffortRange,
  withoutChoice,
  WORKER_CAP_PERCENTS,
  type WorkerModels,
} from "@shared/workerModels";
import { useCodexModels } from "./codexModels";
import { EffortSelect, ModelSelect, SettingRow } from "./FormParts";
import { OptionSelect, withCurrent } from "./OptionSelect";

/**
 * Settings for how threads pick the models and efforts of workers they start (Settings.workerModels):
 * ranked choices for simple and complex tasks, with where each stands and what they'd pick right now,
 * and why.
 */
export function WorkerModelsCard({
  rules,
  providers,
  usage,
  stopPercent,
  onChange,
}: {
  rules: WorkerModels;
  /** The providers that are on. */
  providers: readonly ProviderId[];
  usage: ProviderUsage;
  stopPercent: number | null;
  onChange: (rules: WorkerModels) => void;
}) {
  const codexModels = useCodexModels();
  const set = (patch: Partial<WorkerModels>) => onChange({ ...rules, ...patch });
  // Allowed models of providers that are off stay listed, so none restricts out of sight.
  const models = [...modelOptions(null, providers, codexModels)];
  for (const m of rules.allowedModels) if (!models.some((o) => o.value === m)) models.push({ value: m, label: modelLabel(m, codexModels) });
  const locked = rules.allowedModels.length ? choiceModels(rules) : [];
  const caps = withCurrent(WORKER_CAP_PERCENTS, rules.capPercent);
  const now = Date.now();
  // Installed or not is the backend's to check when a worker starts; this shows what's known here.
  const unavailable = (provider: ProviderId) => providerUnavailable(provider, { providers, stopped: (p) => usageStopFor(p, usage[p], stopPercent, now) !== null });

  const choicesRow = (complexity: TaskComplexity, title: string, description: string) => {
    const choices = rules[complexity];
    // With no override, the decision weighs the task's choices in order.
    const decision = chooseWorkerModel(rules, { complexity }, { usage, now, unavailable });
    const picked = decision.ok && decision.rank !== null ? decision.rank - 1 : -1;
    const added = nextChoice(rules, complexity, providers);
    return (
      <SettingRow title={title} description={description} stacked>
        {/* The stacked slot is a plain block, so the list, the add button and the pick need their own spacing. */}
        <div className="flex flex-col gap-3">
          <ol className="flex flex-col gap-3" aria-label={`${title} choices, in order`}>
            {choices.map((choice, i) => {
              const nameOf = (place: number) => `${title} choice ${place + 1}`;
              const name = nameOf(i);
              const state = decision.weighed[i].state;
              const move = (by: -1 | 1) => {
                onChange(withChoiceMoved(rules, complexity, i, by));
                // Rows are kept by place, and a move changes no row's buttons, so focus can follow the moved choice now.
                focusMove(nameOf(i + by), by);
              };
              return (
                // Keyed by place, so editing a row's model or effort keeps it, and its focus.
                <li key={i} className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-2 max-md:flex-wrap">
                    <span className="w-4 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <ModelSelect label={`${name} model`} value={choice.model} onChange={(model) => onChange(withChoice(rules, complexity, i, { ...choice, model }))} providers={withProvider(providers, choice.model)} />
                    </div>
                    <div className="w-32 shrink-0">
                      <EffortSelect label={`${name} effort`} value={choice.effort} onChange={(effort) => onChange(withChoice(rules, complexity, i, { ...choice, effort }))} />
                    </div>
                    <ChoiceStatus state={state} picked={i === picked} />
                    <div className="flex shrink-0">
                      <Button variant="ghost" size="icon-xs" aria-label={`Move ${name} up`} disabled={i === 0} onClick={() => move(-1)}>
                        <ArrowUp />
                      </Button>
                      <Button variant="ghost" size="icon-xs" aria-label={`Move ${name} down`} disabled={i === choices.length - 1} onClick={() => move(1)}>
                        <ArrowDown />
                      </Button>
                      <Button variant="ghost" size="icon-xs" aria-label={`Remove ${name}`} disabled={choices.length === 1} onClick={() => onChange(withoutChoice(rules, complexity, i))}>
                        <X />
                      </Button>
                    </div>
                  </div>
                  <p className="pl-6 text-xs text-muted-foreground">{state.why}</p>
                </li>
              );
            })}
          </ol>
          {choices.length < MAX_WORKER_CHOICES && added && (
            <Button variant="outline" size="sm" className="self-start" aria-label={`Add a choice to ${title.toLowerCase()}`} onClick={() => onChange(withChoice(rules, complexity, choices.length, added))}>
              <Plus />
              Add a choice
            </Button>
          )}
          <p className="text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Right now: </span>
            {decision.why}
          </p>
        </div>
      </SettingRow>
    );
  };

  return (
    <Card className="gap-0 py-0">
      <SettingRow
        id="worker-models"
        title="Choose workers' models by task"
        description="Threads that start workers say whether the task is simple or complex, and why. Nimis picks the model and effort, and keeps to these limits."
        details={
          <>
            <p>
              Applies to threads the assistant or another thread starts directly, not ones you start, schedules or desktop delegation. A thread may ask for another allowed model or effort when you tell it to; anything outside these limits is
              refused.
            </p>
            <p>
              Each task tries its choices in order and takes the first whose provider has room: every limit under the cap, and weekly use less than 5 points ahead of the share of the week gone. Usage a provider hasn't reported (an API key never does), or reported hours ago, keeps
              the order. When every choice is over, the closest runs: one under the cap first, then the most headroom. A complex task never gets a simple choice. A model-specific limit, such as weekly Opus, only counts for that model. No worker starts on a model whose limit is used up, or on a provider that is
              stopped at its usage limit, turned off or not installed. A worker's permissions never change with its model.
            </p>
          </>
        }
        compact
      >
        <Checkbox id="worker-models" checked={rules.enabled} onCheckedChange={(v) => onChange(v === true ? turnedOn(rules, providers) : { ...rules, enabled: false })} />
      </SettingRow>
      {rules.enabled && (
        <>
          {choicesRow("simple", "Simple tasks", "Tried in order: a worker gets the first whose provider has room.")}
          {choicesRow("complex", "Complex tasks", "Work that needs the stronger model, tried in order the same way. Add another provider's model to move work there when one runs ahead.")}
          <SettingRow
            title="Allowed models"
            description={rules.allowedModels.length ? "Workers may only use these. The models of the choices stay allowed." : "Any model. Tick some to allow only those."}
            stacked
          >
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-x-4 gap-y-2 max-md:grid-cols-1">
                {models.map((m) => {
                  const id = `worker-model-${m.value}`;
                  const checked = rules.allowedModels.includes(m.value);
                  return (
                    <div key={m.value} className="flex items-center gap-2">
                      <Checkbox
                        id={id}
                        checked={checked}
                        disabled={locked.includes(m.value)}
                        onCheckedChange={(v) => onChange(withAllowedModel(rules, m.value, v === true))}
                      />
                      <Label htmlFor={id} className="font-normal">
                        {m.label}
                      </Label>
                    </div>
                  );
                })}
              </div>
              {rules.allowedModels.length > 0 && (
                <Button variant="outline" size="sm" className="self-start" onClick={() => set({ allowedModels: [] })}>
                  Allow any model
                </Button>
              )}
            </div>
          </SettingRow>
          <SettingRow title="Allowed efforts" description="From the lowest to the highest a worker may run at. The choices' efforts move to fit.">
            <div className="flex gap-2">
              <OptionSelect label="Lowest effort" options={EFFORT_LEVELS} value={rules.minEffort} onChange={(e: EffortLevel) => onChange(withEffortRange(rules, "minEffort", e))} />
              <OptionSelect label="Highest effort" options={EFFORT_LEVELS} value={rules.maxEffort} onChange={(e: EffortLevel) => onChange(withEffortRange(rules, "maxEffort", e))} />
            </div>
          </SettingRow>
          <SettingRow id="worker-cap" title="Cap" description="A choice is passed over once a limit for its model reaches this, even when on pace.">
            <OptionSelect
              id="worker-cap"
              label="Worker cap"
              options={caps.map((p) => ({
                value: String(p),
                label: `${p}% of a limit`,
              }))}
              value={String(rules.capPercent)}
              onChange={(v) => set({ capPercent: Number(v) })}
            />
          </SettingRow>
        </>
      )}
    </Card>
  );
}

/** `providers` with `model`'s, so a choice on a provider that's off still shows its model. */
function withProvider(providers: readonly ProviderId[], model: string): readonly ProviderId[] {
  const provider = providerOfModel(model);
  return providers.includes(provider) ? providers : [...providers, provider];
}

/** Where a choice stands now, in a few words: picked, has room, usage unknown, over pace or the cap, or can't run. */
function ChoiceStatus({ state, picked }: { state: ChoiceState; picked: boolean }) {
  const tone = picked ? "font-medium text-foreground" : state.kind === "over" ? "text-warning" : state.kind === "blocked" ? "text-destructive" : "text-muted-foreground";
  return <span className={cn("w-24 shrink-0 text-xs", tone)}>{picked ? "Picked now" : choiceStateLabel(state)}</span>;
}

/** Focuses the move button of the choice named `name` in direction `by`, or the other one at an end. */
function focusMove(name: string, by: -1 | 1) {
  const button = (dir: -1 | 1) => document.querySelector<HTMLButtonElement>(`[aria-label="Move ${name} ${dir < 0 ? "up" : "down"}"]`);
  const target = button(by);
  (target && !target.disabled ? target : button(by < 0 ? 1 : -1))?.focus();
}
