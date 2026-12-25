import { Moon, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { Settings } from "@shared/types";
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
  try {
    await save({ sleepingSince: on ? Date.now() : null });
  } catch (err) {
    showError(err);
  }
};

const WHILE_ON = "Alerts wait, questions go to the dashboard and ordinary approvals in Auto threads are allowed without you.";
const STILL_WAITS = "Safety checks, requests to leave the sandbox, your own ask rules, calls Claude keeps blocking, schedule changes and relaunches still wait for you.";

/** What an alarm does tonight: the one thing that gets through, unless it's off. */
export const alarmText = (settings: Pick<Settings, "wakeAlarms">): string =>
  settings.wakeAlarms ? "Wake-up alarms still ring." : "Wake-up alarms are off in Settings → Notifications, so nothing will wake you.";

/** The moon in the top bar, which says so while sleep mode is on. Its card turns it on or off. */
export function SleepButton({ settings, setSleep }: { settings: Settings; setSleep: SetSleep }) {
  const [open, setOpen] = useState(false);
  const since = settings.sleepingSince;
  const asleep = since !== null;
  useEndNotice(asleep);
  return (
    <TopBarHoverCard
      label={asleep ? "Sleep mode is on" : "Sleep mode"}
      open={open}
      onOpenChange={setOpen}
      contentClassName="w-72 p-3"
      triggerClassName={cn(asleep && [TONE.info.badge, "font-medium hover:bg-info/15 hover:text-info hover:opacity-80"])}
      trigger={<><Moon className="size-3.5" />{asleep && "Asleep"}</>}
    >
      <div className="flex flex-col gap-2 text-xs">
        <p className="text-sm font-medium">{asleep ? `Asleep since ${sinceLabel(since)}` : "Going to sleep?"}</p>
        <p className="text-muted-foreground">{WHILE_ON} {STILL_WAITS}</p>
        <p className={settings.wakeAlarms ? "text-muted-foreground" : TONE.warning.text}>{alarmText(settings)}</p>
        <Button size="sm" className="mt-1" onClick={() => { setOpen(false); void setSleep(!asleep); }}>
          {asleep ? <><Sun /> I'm awake</> : <><Moon /> Turn on sleep mode</>}
        </Button>
      </div>
    </TopBarHoverCard>
  );
}

/** Says when sleep mode ends, since a message or a stopped alarm ends it too. */
function useEndNotice(asleep: boolean) {
  const was = useRef(asleep);
  useEffect(() => {
    if (was.current && !asleep) toast.info("Sleep mode is off. Alerts, questions and approvals are back to normal.", { id: "sleep-mode" });
    was.current = asleep;
  }, [asleep]);
}

/** On the dashboard while sleep mode is on. */
export function SleepBanner({ settings, setSleep }: { settings: Settings; setSleep: SetSleep }) {
  if (settings.sleepingSince === null) return null;
  return (
    <div role="status" className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-card-foreground max-md:flex-wrap">
      <Moon aria-hidden className="size-4 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-sm max-md:basis-[calc(100%-2rem)]">
        <span className="font-medium">Sleep mode has been on since {sinceLabel(settings.sleepingSince)}.</span>
        {!settings.wakeAlarms && <span className={TONE.warning.text}> {alarmText(settings)}</span>}
      </p>
      <Button size="sm" className="max-md:w-full" onClick={() => void setSleep(false)}><Sun /> I'm awake</Button>
    </div>
  );
}

/** Settings → Notifications. Saved at once, unlike the page's drafts. */
export function SleepSetting({ settings, setSleep }: { settings: Settings; setSleep: SetSleep }) {
  return (
    <SettingRow
      id="sleep-mode"
      title="Sleep mode"
      description={`${WHILE_ON} ${alarmText(settings)}`}
      details={
        <>
          <p>{STILL_WAITS} So does everything in Plan mode, and what was already waiting when you turned this on.</p>
          <p>It ends when you turn it off, stop a wake-up alarm, or send a message or an answer more than an hour after turning it on. What was held then arrives as one catch-up.</p>
        </>
      }
      compact
    >
      <Checkbox id="sleep-mode" checked={settings.sleepingSince !== null} onCheckedChange={(on) => void setSleep(on === true)} />
    </SettingRow>
  );
}
