import { useEffect, useState } from "react";
import type { AssistantBrowserProfile, AssistantBrowserSettings } from "@shared/assistantBrowser";
import { Button } from "@/components/ui/button";
import { errorText } from "./errors";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";

const options: { value: AssistantBrowserProfile; label: string }[] = [
  { value: "home", label: "Main profile" },
  { value: "alternate", label: "Second profile" },
  { value: "off", label: "Off" },
];

// The parent keys this row by both identities. A reply for an old selection
// can only update that unmounted row.
export function AssistantBrowserProfileRow({ assistantId, primaryId }: { assistantId: string; primaryId: string }) {
  const [settings, setSettings] = useState<AssistantBrowserSettings>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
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
        <OptionSelect id="assistant-browser" label="Embedded browser profile" options={options}
          value={settings.profile} onChange={save} disabled={saving} />
      ) : <span className="text-sm text-muted-foreground">Loading…</span>}
    </SettingRow>
  );
}
