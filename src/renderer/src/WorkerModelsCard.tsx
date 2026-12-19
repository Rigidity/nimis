import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { modelLabel, modelOptions, type ProviderId } from "@shared/providers";
import { EFFORT_LEVELS, type EffortLevel, type ProviderUsage, usageStopFor } from "@shared/types";
import { Button } from "@/components/ui/button";
import { choiceModels, chooseWorkerModel, providerUnavailable, type TaskComplexity, turnedOn, withAllowedModel, withChoice, withEffortRange, WORKER_BUDGET_PERCENTS, type WorkerChoice, type WorkerModels } from "@shared/workerModels";
import { useCodexModels } from "./codexModels";
import { EffortSelect, ModelSelect, SettingRow } from "./FormParts";
import { OptionSelect, withCurrent } from "./OptionSelect";

/**
 * Settings for how threads pick the models and efforts of workers they start (Settings.workerModels),
 * with what they'd pick right now for a simple and a complex task, and why.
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
  const budgets = withCurrent(WORKER_BUDGET_PERCENTS, rules.budgetPercent);
  const now = Date.now();
  // Installed or not is the backend's to check when a worker starts; this shows what's known here.
  const unavailable = (provider: ProviderId) => providerUnavailable(provider, { providers, stopped: (p) => usageStopFor(p, usage[p], stopPercent, now) !== null });
  const preview = (complexity: TaskComplexity) => chooseWorkerModel(rules, { complexity }, { usage, now, unavailable }).why;

  const choiceRow = (complexity: TaskComplexity, title: string, description: string) => {
    const choice: WorkerChoice = rules[complexity];
    const change = (patch: Partial<WorkerChoice>) => onChange(withChoice(rules, complexity, { ...choice, ...patch }));
    return (
      <SettingRow title={title} description={description}>
        <div className="flex gap-2">
          <ModelSelect label={`${title} model`} value={choice.model} onChange={(model) => change({ model })} providers={providers} />
          <EffortSelect label={`${title} effort`} value={choice.effort} onChange={(effort) => change({ effort })} />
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
              Past the budget, or before a provider has reported its usage (an API key never does), workers get the simple-task choice. A model-specific limit, such as weekly Opus, only counts for that model. No worker starts on a model whose limit is used up, or on a provider that is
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
          {choiceRow("simple", "Simple tasks", "Also the fallback when the budget runs low.")}
          {choiceRow("complex", "Complex tasks", "Work that needs the stronger model.")}
          <SettingRow
            title="Allowed models"
            description={rules.allowedModels.length ? "Workers may only use these. The simple and complex models stay allowed." : "Any model. Tick some to allow only those."}
            stacked
          >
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
          </SettingRow>
          <SettingRow title="Allowed efforts" description="From the lowest to the highest a worker may run at. The simple and complex efforts move to fit.">
            <div className="flex gap-2">
              <OptionSelect label="Lowest effort" options={EFFORT_LEVELS} value={rules.minEffort} onChange={(e: EffortLevel) => onChange(withEffortRange(rules, "minEffort", e))} />
              <OptionSelect label="Highest effort" options={EFFORT_LEVELS} value={rules.maxEffort} onChange={(e: EffortLevel) => onChange(withEffortRange(rules, "maxEffort", e))} />
            </div>
          </SettingRow>
          <SettingRow id="worker-budget" title="Budget" description="Once a limit that applies to a worker's model reaches this, it gets the simple-task choice.">
            <OptionSelect
              id="worker-budget"
              label="Worker budget"
              options={budgets.map((p) => ({
                value: String(p),
                label: `${p}% of a limit`,
              }))}
              value={String(rules.budgetPercent)}
              onChange={(v) => set({ budgetPercent: Number(v) })}
            />
          </SettingRow>
          <SettingRow title="Right now" description="What a new worker would get, from the usage last reported." stacked>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="font-medium">Simple</dt>
              <dd className="text-muted-foreground">{preview("simple")}</dd>
              <dt className="font-medium">Complex</dt>
              <dd className="text-muted-foreground">{preview("complex")}</dd>
            </dl>
          </SettingRow>
        </>
      )}
    </Card>
  );
}
