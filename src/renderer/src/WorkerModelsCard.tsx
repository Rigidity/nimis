import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { modelOptions, type ProviderId } from "@shared/providers";
import { EFFORT_LEVELS, type EffortLevel, providerLabel, type ProviderUsage, usageStopFor } from "@shared/types";
import { chooseWorkerModel, type TaskComplexity, WORKER_BUDGET_PERCENTS, type WorkerChoice, type WorkerModels } from "@shared/workerModels";
import { useCodexModels } from "./codexModels";
import { EffortSelect, ModelSelect, SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";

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
  const models = modelOptions(null, providers, codexModels);
  const budgets = WORKER_BUDGET_PERCENTS.includes(rules.budgetPercent) ? WORKER_BUDGET_PERCENTS : [...WORKER_BUDGET_PERCENTS, rules.budgetPercent].sort((a, b) => a - b);
  const now = Date.now();
  // Installed or not is the backend's to check when a worker starts; this shows what's known here.
  const unavailable = (provider: ProviderId) =>
    !providers.includes(provider)
      ? `${providerLabel(provider)} is turned off`
      : usageStopFor(provider, usage[provider], stopPercent, now)
        ? `${providerLabel(provider)}'s work is stopped at its usage limit`
        : null;
  const preview = (complexity: TaskComplexity) => chooseWorkerModel(rules, { complexity }, { usage, now, unavailable }).why;

  const choiceRow = (complexity: TaskComplexity, title: string, description: string) => {
    const choice: WorkerChoice = rules[complexity];
    const change = (patch: Partial<WorkerChoice>) => set({ [complexity]: { ...choice, ...patch } });
    return (
      <SettingRow title={title} description={description}>
        <div className="flex gap-2">
          <ModelSelect label={`${title} model`} value={choice.model} onChange={(model) => change({ model })} providers={providers} />
          <EffortSelect value={choice.effort} onChange={(effort) => change({ effort })} />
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
              Applies to threads the assistant or another thread starts, not ones you start. A thread may ask for another allowed model or effort when you tell it to; anything outside these limits is
              refused.
            </p>
            <p>
              Past the budget, or before a provider has reported its usage (an API key never does), workers get the simple-task choice. No worker starts on a provider whose limit is used up, that is
              stopped at its usage limit, turned off or not installed. A worker's permissions never change with its model.
            </p>
          </>
        }
        compact
      >
        <Checkbox id="worker-models" checked={rules.enabled} onCheckedChange={(v) => set({ enabled: v === true })} />
      </SettingRow>
      {rules.enabled && (
        <>
          {choiceRow("simple", "Simple tasks", "Also the fallback when the budget runs low.")}
          {choiceRow("complex", "Complex tasks", "Work that needs the stronger model.")}
          <SettingRow title="Allowed models" description="Workers may only use these. None ticked allows any." stacked>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 max-md:grid-cols-1">
              {models.map((m) => {
                const id = `worker-model-${m.value}`;
                const checked = rules.allowedModels.includes(m.value);
                return (
                  <div key={m.value} className="flex items-center gap-2">
                    <Checkbox
                      id={id}
                      checked={checked}
                      onCheckedChange={(v) =>
                        set({
                          allowedModels: v === true ? [...rules.allowedModels, m.value] : rules.allowedModels.filter((x) => x !== m.value),
                        })
                      }
                    />
                    <Label htmlFor={id} className="font-normal">
                      {m.label}
                    </Label>
                  </div>
                );
              })}
            </div>
          </SettingRow>
          <SettingRow title="Allowed efforts" description="From the lowest to the highest a worker may run at.">
            <div className="flex gap-2">
              <OptionSelect label="Lowest effort" options={EFFORT_LEVELS} value={rules.minEffort} onChange={(minEffort: EffortLevel) => set({ minEffort })} />
              <OptionSelect label="Highest effort" options={EFFORT_LEVELS} value={rules.maxEffort} onChange={(maxEffort: EffortLevel) => set({ maxEffort })} />
            </div>
          </SettingRow>
          <SettingRow id="worker-budget" title="Budget" description="Once any of a provider's limits reaches this, its workers get the simple-task choice.">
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
