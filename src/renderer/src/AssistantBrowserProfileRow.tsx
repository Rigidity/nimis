import { useEffect, useState } from "react";
import { browserProfileOptions, type AssistantBrowserProfile, type AssistantBrowserSettings } from "@shared/assistantBrowser";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { errorText } from "./errors";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";

// The parent keys this row by both identities. A reply for an old selection
// can only update that unmounted row.
export function AssistantBrowserProfileRow({ assistantId, primaryId }: { assistantId: string; primaryId: string }) {
  const [settings, setSettings] = useState<AssistantBrowserSettings>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  // A profile to switch to, waiting for confirmation. Turning it off needs none.
  const [pending, setPending] = useState<AssistantBrowserProfile>();
  const apply = (value: AssistantBrowserSettings) =>
    setSettings(previous => previous && previous.revision > value.revision ? previous : value);

  useEffect(() => {
    let active = true;
    const load = () => window.nimis.getAssistantBrowserProfile(assistantId, primaryId).then(
      value => { if (active) apply(value); },
      err => { if (active) setError(errorText(err)); },
    );
    void load();
    const off = window.nimis.onEvent(event => {
      if (event.type === "resync" || (event.type === "thread-updated" && event.thread.id === primaryId)) void load();
    });
    return () => { active = false; off(); };
  }, [assistantId, primaryId, reload]);

  function choose(profile: AssistantBrowserProfile) {
    if (profile === "off") void save(profile);
    else if (settings?.profile !== profile) setPending(profile);
  }

  async function save(profile: AssistantBrowserProfile) {
    if (!settings || saving || settings.profile === profile) return;
    setSaving(true);
    try {
      apply(await window.nimis.setAssistantBrowserProfile(assistantId, primaryId, settings.revision, profile));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingRow id="assistant-browser" title="Embedded browser"
      description="Each desktop profile keeps separate logins for this assistant. Switching or turning it off closes the page and keeps saved logins."
      details={<p>The assistant loses access to the previous profile immediately. The assistant can use the new profile on the next message after its turn, approvals and background tasks finish. This setting does not control workers, provider tools or other browsers.</p>}>
      {error ? <div className="space-y-2">
        <p role="alert" className="text-xs text-destructive">{error}</p>
        <Button size="sm" variant="outline" onClick={() => { setError(""); setSettings(undefined); setReload(n => n + 1); }}>Reload</Button>
      </div> : settings ? (
        <OptionSelect id="assistant-browser" label="Embedded browser profile" options={browserProfileOptions}
          value={settings.profile} onChange={choose} disabled={saving} />
      ) : <span className="text-sm text-muted-foreground">Loading…</span>}
      <AlertDialog open={!!pending} onOpenChange={open => { if (!open) setPending(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Switch to the {browserProfileOptions.find(o => o.value === pending)?.label.toLowerCase()}?</AlertDialogTitle>
            <AlertDialogDescription>
              {settings?.profile === "off"
                ? "The assistant can use this profile’s saved logins on its next message after its turn, approvals and background tasks finish."
                : "The assistant loses the current profile at once and can use this one’s saved logins on its next message after its turn, approvals and background tasks finish. The current page closes."}
              {" "}Other threads and workers are unaffected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (pending) void save(pending); setPending(undefined); }}>Switch profile</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingRow>
  );
}
