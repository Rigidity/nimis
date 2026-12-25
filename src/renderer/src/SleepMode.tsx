import { Moon } from "lucide-react";
import { useId, useState } from "react";
import type { BypassAsks, Settings } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { showError } from "./errors";
import { SettingRow } from "./FormParts";
import { TONE } from "./status";
import { sinceLabel } from "./time";
import { TopBarHoverCard } from "./TopBarHoverCard";

export type SetSleep = (on: boolean) => Promise<void>;

/** Turns sleep mode on or off. Nimis sets the time by its own clock. */
export const sleepSetter = (save: (patch: Partial<Settings>) => Promise<unknown>): SetSleep => async (on) => {
  await save({ sleepingSince: on ? Date.now() : null }).catch(showError);
};
/** Lets notifications through sleep mode, or holds them. */
export const sleepAlertsSetter = (save: (patch: Partial<Settings>) => Promise<unknown>): SetSleep => async (on) => {
  await save({ sleepAlerts: on }).catch(showError);
};

const WHILE_ON = "Questions go to the dashboard and ordinary approvals in Auto threads are allowed without you.";

/** What sleep mode does with the calls a safety or sandbox check asks about in Auto. */
const CHECKS: Record<BypassAsks, string> = {
  ask: "Safety and sandbox checks wait for you.",
  approve: "Safety and sandbox checks are approved, as in Bypass.",
  reject: "Safety and sandbox checks are refused, as in Bypass.",
};

/** What an alarm does: it gets through even while notifications don't, unless it's off. */
const alarmText = (settings: Pick<Settings, "wakeAlarms">): string =>
  settings.wakeAlarms ? "Wake-up alarms still ring." : "Wake-up alarms are off in Settings → Notifications, so nothing will wake you.";

/** The moon in the top bar, which says so while sleep mode is on. Its card turns it on or off. */
export function SleepButton({ settings, setSleep, setAlerts }: { settings: Settings; setSleep: SetSleep; setAlerts: SetSleep }) {
  const [open, setOpen] = useState(false);
  const alerts = useId();
  const since = settings.sleepingSince;
  const on = since !== null;
  return (
    <TopBarHoverCard
      label={on ? "Sleep mode is on" : "Sleep mode"}
      open={open}
      onOpenChange={setOpen}
      contentClassName="w-72 p-3"
      triggerClassName={cn(on && [TONE.info.badge, "font-medium hover:bg-info/15 hover:text-info hover:opacity-80"])}
      trigger={<><Moon className="size-3.5" />{on && "Sleep mode"}</>}
    >
      <div className="flex flex-col gap-2 text-xs">
        <p className="text-sm font-medium">{on ? `Sleep mode, on since ${sinceLabel(since)}` : "Sleep mode"}</p>
        <p className="text-muted-foreground">{!on && "For when you're asleep or out. "}{WHILE_ON} <span className={cn(settings.bypassAsks === "approve" && TONE.warning.text)}>{CHECKS[settings.bypassAsks]}</span></p>
        <p className={settings.wakeAlarms ? "text-muted-foreground" : TONE.warning.text}>{alarmText(settings)}</p>
        <label htmlFor={alerts} className="flex items-center gap-2 py-1">
          <Checkbox id={alerts} checked={settings.sleepAlerts} onCheckedChange={(checked) => void setAlerts(checked === true)} />
          Let notifications through
        </label>
        <Button size="sm" onClick={() => { setOpen(false); void setSleep(!on); }}>{on ? "Turn off" : "Turn on"}</Button>
      </div>
    </TopBarHoverCard>
  );
}

/** On the dashboard while sleep mode is on, as only the user ends it. */
export function SleepBanner({ settings, setSleep }: { settings: Settings; setSleep: SetSleep }) {
  if (settings.sleepingSince === null) return null;
  return (
    <div role="status" className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-card-foreground max-md:flex-wrap">
      <Moon aria-hidden className="size-4 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-sm max-md:basis-[calc(100%-2rem)]">
        <span className="font-medium">Sleep mode has been on since {sinceLabel(settings.sleepingSince)}.</span>
        {!settings.sleepAlerts && " Notifications wait until you turn it off."}
        {!settings.wakeAlarms && <span className={TONE.warning.text}> {alarmText(settings)}</span>}
      </p>
      <Button size="sm" className="max-md:w-full" onClick={() => void setSleep(false)}>Turn off</Button>
    </div>
  );
}

/** Settings → Notifications. Saved at once, unlike the page's drafts. */
export function SleepSetting({ settings, setSleep, setAlerts }: { settings: Settings; setSleep: SetSleep; setAlerts: SetSleep }) {
  return (
    <>
      <SettingRow
        id="sleep-mode"
        title="Sleep mode"
        description={`For when you're asleep or out. ${WHILE_ON} ${alarmText(settings)}`}
        details={
          <>
            <p>It stays on until you turn it off.</p>
            <p>Safety and sandbox checks in Auto threads are answered as you chose for Bypass in Settings → Usage and limits. Your own ask rules, calls Claude keeps blocking, schedule changes and relaunches still wait for you. So does everything in Plan mode, and in threads that were already waiting when you turned this on.</p>
          </>
        }
        compact
      >
        <Checkbox id="sleep-mode" checked={settings.sleepingSince !== null} onCheckedChange={(on) => void setSleep(on === true)} />
      </SettingRow>
      <SettingRow id="sleep-alerts" title="Let notifications through sleep mode" description="Otherwise alerts and phone messages wait, then arrive as one catch-up when you turn it off." compact>
        <Checkbox id="sleep-alerts" checked={settings.sleepAlerts} onCheckedChange={(on) => void setAlerts(on === true)} />
      </SettingRow>
    </>
  );
}
