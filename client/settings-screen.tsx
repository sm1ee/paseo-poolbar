import { useEffect, useState } from "react";
import type { PluginSurfaceProps, SettingsState } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { preferences } from "../shared/contracts";

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  if (settings.status !== "ready") return <View style={{ gap: 12 }}>
    <Text style={{ color: theme.colors.foreground }}>{settings.status === "loading" ? "Loading settings…" : settings.error}</Text>
    {settings.status === "invalid" ? <SettingsAction label="Restore default connection" actionLabel="Reset" onPress={() => void settings.reset()} /> : null}
  </View>;
  return <ConnectionSettings settings={settings} theme={theme} />;
}

function ConnectionSettings({ settings, theme }: { settings: Extract<SettingsState<typeof preferences.schema>, { status: "ready" }>; theme: PluginSurfaceProps["theme"] }) {
  const [base, setBase] = useState({ values: settings.values, revision: settings.revision });
  const [draft, setDraft] = useState(settings.values);
  const [saved, setSaved] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(base.values);
  const conflict = settings.revision !== base.revision;
  useEffect(() => {
    if (!dirty || JSON.stringify(settings.values) === JSON.stringify(draft)) {
      setBase({ values: settings.values, revision: settings.revision });
      setDraft(settings.values);
    }
  }, [settings.revision]);
  return <View style={{ gap: 20 }}>
    <SettingsSection title="codex-lb">
      <SettingsCard>
        <SettingsSwitch label="Enable codex-lb" hint="Pooled Codex accounts, with routing and reset-credit controls."
          value={draft.codexLbEnabled} disabled={settings.saving} onValueChange={(codexLbEnabled) => { setDraft({ ...draft, codexLbEnabled }); setSaved(false); }} />
        <SettingsInput label="Server URL" hint="Connects from the Paseo daemon, so localhost means the daemon's machine."
          key={`lb-${base.revision}`} initialValue={draft.serverUrl} onChangeText={(serverUrl) => { setDraft({ ...draft, serverUrl }); setSaved(false); }} placeholder="http://127.0.0.1:2455" />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="CLIProxyAPI">
      <SettingsCard>
        <SettingsInput label="Server URL" hint="EasyCLIProxyAPI / CLIProxyAPI management URL, e.g. http://127.0.0.1:9317 or https://host/cpa. Leave empty to turn it off. Sign in from the PoolBar screen."
          key={`cpa-${base.revision}`} initialValue={draft.cpaUrl} onChangeText={(cpaUrl) => { setDraft({ ...draft, cpaUrl }); setSaved(false); }} placeholder="http://127.0.0.1:9317" />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Local CLI logins (Paseo host)">
      <SettingsCard>
        <SettingsSwitch label="Codex CLI" hint="Reads ~/.codex/auth.json. Tokens are read-only and never refreshed by PoolBar."
          value={draft.directCodex} disabled={settings.saving} onValueChange={(directCodex) => { setDraft({ ...draft, directCodex }); setSaved(false); }} />
        <SettingsSwitch label="Claude Code (credentials file)" hint="Reads ~/.claude/.credentials.json when present."
          value={draft.directClaudeFile} disabled={settings.saving} onValueChange={(directClaudeFile) => { setDraft({ ...draft, directClaudeFile }); setSaved(false); }} />
        <SettingsSwitch label="Claude Code (macOS Keychain)" hint="Reads the 'Claude Code-credentials' Keychain item. macOS asks for permission."
          value={draft.directClaudeKeychain} disabled={settings.saving} onValueChange={(directClaudeKeychain) => { setDraft({ ...draft, directClaudeKeychain }); setSaved(false); }} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Refresh">
      <SettingsCard>
        <SettingsSelect label="Refresh every" value={String(draft.refreshSeconds)}
          options={[15, 30, 60, 120, 300].map((n) => ({ label: `${n} seconds`, value: String(n) }))} disabled={settings.saving}
          onValueChange={(value) => { setDraft({ ...draft, refreshSeconds: Number(value) }); setSaved(false); }} />
        <SettingsSelect label="codex-lb usage period" value={draft.timeframe} disabled={settings.saving}
          options={[{ label: "Last 24 hours", value: "1d" }, { label: "Last 7 days", value: "7d" }, { label: "Last 30 days", value: "30d" }]}
          onValueChange={(timeframe) => { setDraft({ ...draft, timeframe }); setSaved(false); }} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="Privacy">
      <SettingsCard><SettingsSwitch label="Hide account names" hint="Hide email prefixes in the sidebar and show numbered labels on the screen."
        value={draft.hideAccountNames} disabled={settings.saving}
        onValueChange={(hideAccountNames) => { setDraft({ ...draft, hideAccountNames }); setSaved(false); }} /></SettingsCard>
    </SettingsSection>
    <SettingsCard><SettingsAction label="Save settings" hint="Changing a server URL ends that source's session." actionLabel="Save"
      disabled={settings.saving || !dirty || conflict}
      onPress={() => void settings.save({ ...draft, serverUrl: draft.serverUrl.trim(), cpaUrl: draft.cpaUrl.trim() }, base.revision).then(setSaved)} /></SettingsCard>
    {conflict ? <SettingsCard><SettingsAction label="Settings changed on another client" hint="Your draft has been kept. Load the latest settings to discard it." actionLabel="Load latest"
      onPress={() => { setBase({ values: settings.values, revision: settings.revision }); setDraft(settings.values); setSaved(false); }} /></SettingsCard> : null}
    {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
    {saved ? <Text style={{ color: theme.colors.statusSuccess }}>Settings saved.</Text> : null}
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
      Sign in to codex-lb from its controls screen and to CLIProxyAPI from the PoolBar screen.
    </Text>
  </View>;
}
