import { modelPickerOpen, useCodexModels } from "./codexModels";
import { Brain, Info, Shield, TriangleAlert, UserRound } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { EFFORT_LEVELS, type EffortLevel, modelOptions, permissionModes, type PermissionMode } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { accountLabel, type AccountKey, accountsOf, automaticChoices, isExisting, problemOf, type ProviderAccount, usable } from "@shared/accounts";
import { agentName, type ProviderId, providerLabel } from "@shared/providers";
import { OptionSelect, type PendingOption } from "./OptionSelect";

// Form pieces and buttons shared by the new-thread page, Settings, the sidebar and Schedules.

export function PermissionSelect({ provider, ...props }: { provider: ProviderId | undefined; value: PermissionMode; onChange: (mode: PermissionMode) => void; pill?: boolean; pending?: PendingOption; disabled?: boolean }) {
  return <OptionSelect label="Permission mode" icon={<Shield className="size-3.5" />} options={permissionModes(provider)} {...props} />;
}

export function EffortSelect(props: { value: EffortLevel; onChange: (effort: EffortLevel) => void; pill?: boolean; pending?: PendingOption; label?: string }) {
  return <OptionSelect label="Reasoning effort" icon={<Brain className="size-3.5" />} options={EFFORT_LEVELS} {...props} />;
}

/** The models of `providers` (the ones the user has turned on), by provider when there's more than one. */
export function ModelSelect({ label = "Model", providers, ...props }: { value: string; onChange: (model: string) => void; label?: string; providers: readonly ProviderId[] }) {
  return <OptionSelect onOpenChange={providers.includes("codex") ? modelPickerOpen : undefined} label={label} options={modelOptions(props.value, providers, useCodexModels())} {...props} />;
}

/** Which account of a provider runs a new thread: Automatic, or one of its own. Nothing while there's only one. */
export function AccountSelect({ provider, accounts, stopped = () => false, staysOn, value, onChange, ...props }: {
  provider: ProviderId;
  accounts: readonly ProviderAccount[] | undefined;
  /** Whether the user's own usage limit has stopped an account, for work that starts now. */
  stopped?: (account: AccountKey) => boolean;
  /** The account it stays on unless the user picks one (see Schedule.staysOn). */
  staysOn?: AccountKey;
  value: AccountKey | undefined;
  onChange: (account: AccountKey | undefined) => void;
  pill?: boolean;
  disabled?: boolean;
}) {
  const own = accountsOf(provider, accounts);
  // One that's gone has to be changed, even with a single account left.
  const gone = !!staysOn && !own.some((a) => a.key === staysOn);
  if (own.length < 2 && !value && !gone) return null;
  const ticked = automaticChoices(own).filter((a) => !stopped(a.key)).map((a) => a.label);
  return (
    <OptionSelect<AccountKey | "automatic">
      {...props}
      explain
      icon={<UserRound className="size-3.5" />}
      label={`${providerLabel(provider)} account`}
      options={[
        { value: "automatic", label: staysOn ? `Automatic (stays on ${accountLabel(staysOn, accounts)})` : "Automatic account", description: gone ? "Won't run on an account that was removed. Pick another."
          : staysOn ? `Stays on ${accountLabel(staysOn, accounts)}, like other work of the thread that set this up.`
          : !ticked.length ? `None is ready now.${own.some((a) => !problemOf(a, stopped(a.key))) ? " Pick an account." : ""}`
          : ticked.length === 1 ? `Uses ${ticked[0]}, the only one it can use now. The thread then stays on it.`
          : `Picks the one with the fewest threads working, of: ${ticked.join(", ")}. The thread then stays on it.` },
        ...own.map((a) => ({ value: a.key, label: a.label, description: problemOf(a, stopped(a.key)) ?? `${isExisting(a.key) ? `Whoever ${agentName(provider)} is signed in as in your terminal. ` : ""}The thread, and the ones it starts, stay on this account.`, disabled: !usable(a) })),
        ...(value && !own.some((a) => a.key === value) ? [{ value, label: accountLabel(value, accounts), disabled: true }] : []),
      ]}
      value={value ?? "automatic"}
      onChange={(v) => onChange(v === "automatic" ? undefined : v)}
    />
  );
}

export function FormPage({ title, subtitle, children }: { title: string; subtitle: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-y-auto pointer-coarse:overscroll-none">
      <div className="mx-auto flex w-full max-w-170 flex-col gap-5 px-6 pt-13 pb-10 max-md:px-4 max-md:pt-4">
        <header>
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-1 text-muted-foreground">{subtitle}</p>
        </header>
        {children}
      </div>
    </div>
  );
}

/**
 * One labelled setting inside a card. `description` is a line or two; `details`, the fine print,
 * opens from an info button beside the title, so it doesn't take up the page.
 */
export function SettingRow({
  id,
  title,
  description,
  details,
  children,
  stacked,
  compact,
  setting = title,
}: {
  id?: string;
  title: string;
  /** Its `row` in settingsIndex.ts, by which a search shows it, when the title says more than that. */
  setting?: string;
  description?: ReactNode;
  details?: ReactNode;
  children: ReactNode;
  /** The control goes under the title and description, full width. */
  stacked?: boolean;
  /** The control is small (a checkbox), so it stays beside the title on a phone too, at the right. */
  compact?: boolean;
}) {
  return (
    // The row's own width decides whether the control fits beside the text: a card can be narrow in a wide window.
    <div data-setting={setting} className="@container not-first:border-t">
      <div
        className={cn(
          "flex gap-6 px-4.5 py-3.5",
          stacked ? "flex-col gap-2.5" : "items-center",
          !stacked && !compact && "@max-lg:flex-col @max-lg:items-stretch @max-lg:gap-2.5",
          compact && "@max-lg:gap-4",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <Label htmlFor={id} className="font-medium">
              {title}
            </Label>
            {details && <SettingDetails title={title}>{details}</SettingDetails>}
          </div>
          {description && <div className="mt-0.5 text-xs text-muted-foreground">{description}</div>}
        </div>
        <div className={stacked ? "w-full" : compact ? "shrink-0" : "w-70 shrink-0 @max-lg:w-full"}>{children}</div>
      </div>
    </div>
  );
}

/** The info button that shows a setting's fine print. A popover, not a tooltip, so it opens with a tap on a phone too. */
function SettingDetails({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="touch-target relative size-5 text-muted-foreground" aria-label={`More about ${title}`}>
          <Info className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-(--radix-popover-content-available-height) w-80 overflow-y-auto text-xs leading-relaxed text-muted-foreground [&_p+p]:mt-1.5">
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** A warning under a setting's description, for a choice with a cost. */
export function SettingWarning({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn("mt-1 flex gap-1.5 text-warning", className)}>
      <TriangleAlert className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </span>
  );
}

/** An icon-only button with a tooltip. */
export function IconButton({
  label,
  onClick,
  children,
  className,
  disabled,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={label} className={cn("text-muted-foreground", className)} onClick={onClick} disabled={disabled}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
