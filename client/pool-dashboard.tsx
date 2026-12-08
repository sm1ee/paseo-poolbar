import { useMemo, useState } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { ScrollView, Text, TextInput, View } from "react-native";
import { cpaActionRpc, cpaForgetRpc, cpaLoginRpc, cpaResetRpc, lowestWindow, paceText, providerName, worstFirst, type PoolAccount, type PoolSource } from "../shared/pool";
import { ageLabel } from "../shared/quota";
import { Button, QuotaBar } from "./components";

const compactNumber = (n: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);

function Sparkline({ points, theme }: { points: { t: string; v: number }[]; theme: PluginTheme }) {
  const max = Math.max(...points.map((p) => p.v), 0);
  if (points.length < 2 || max <= 0) return null;
  return <View accessible accessibilityLabel={`Token usage over ${points.length} buckets`} style={{ flexDirection: "row", alignItems: "flex-end", height: 28, gap: 1 }}>
    {points.map((p) => <View key={p.t} style={{ flex: 1, height: Math.max(1, (p.v / max) * 28), backgroundColor: theme.colors.accent, opacity: 0.75, borderRadius: 1 }} />)}
  </View>;
}
import { usePoolSnapshot, type PoolData } from "./pool-data";

const statusText: Record<PoolAccount["status"], string> = { ok: "Active", paused: "Paused", cooling: "Cooling down", reauth: "Sign-in needed", limited: "Limited", error: "Error" };
const sourceText: Record<PoolSource["state"], string> = { ok: "Connected", "sign-in": "Sign-in required", offline: "Offline", error: "Error", disabled: "Off" };

function statusColor(status: PoolAccount["status"], theme: PluginTheme) {
  return status === "ok" ? theme.colors.statusSuccess : status === "paused" ? theme.colors.foregroundMuted
    : status === "error" || status === "reauth" ? theme.colors.statusDanger : theme.colors.statusWarning;
}

function CpaLogin({ data, theme }: { data: PoolData; theme: PluginTheme }) {
  const login = useRpc(cpaLoginRpc);
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit() {
    setBusy(true); setError(null);
    try {
      const result = await login({ password, remember });
      data.setSnapshot(result.snapshot);
      if (result.ok) setPassword(""); else setError(result.error);
    } catch { setError("Could not complete sign-in. Check your Paseo connection and try again."); }
    finally { setBusy(false); }
  }
  return <View style={{ gap: 8 }}>
    <TextInput accessibilityLabel="CLIProxyAPI management password" placeholder="Management password" placeholderTextColor={theme.colors.foregroundMuted}
      secureTextEntry value={password} onChangeText={setPassword} autoCapitalize="none" autoCorrect={false} editable={!busy} onSubmitEditing={() => void submit()}
      style={{ color: theme.colors.foreground, backgroundColor: theme.colors.surface2, padding: 12, borderRadius: 8, fontSize: 14 }} />
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <Button theme={theme} disabled={busy || !password} onPress={() => void submit()}>{busy ? "Signing in…" : "Sign in"}</Button>
      <Button theme={theme} secondary onPress={() => setRemember(!remember)}>{remember ? "✓ Save in Keychain" : "Don't save"}</Button>
    </View>
    {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text> : null}
  </View>;
}

function SourceCard({ source, data, theme, onOpenCodexLb }: { source: PoolSource; data: PoolData; theme: PluginTheme; onOpenCodexLb: () => void }) {
  const forget = useRpc(cpaForgetRpc);
  const color = source.state === "ok" ? theme.colors.statusSuccess : source.state === "disabled" ? theme.colors.foregroundMuted
    : source.state === "sign-in" || source.state === "offline" ? theme.colors.statusWarning : theme.colors.statusDanger;
  return <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 12, padding: 14, gap: 8, flexGrow: 1, minWidth: 220, flexBasis: 220 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>{source.name}</Text>
      <Text style={{ color, fontSize: 12 }}>{sourceText[source.state]}</Text>
    </View>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} numberOfLines={2}>
      {source.state === "ok" ? `${source.accountCount} account${source.accountCount === 1 ? "" : "s"}` : ""}{source.version ? ` · v${source.version}` : ""}{source.detail ? `${source.state === "ok" ? " · " : ""}${source.detail}` : ""}
    </Text>
    {source.overview ? <View style={{ gap: 6 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontVariant: ["tabular-nums"] }}>
        {[`${compactNumber(source.overview.requests)} req`, `${compactNumber(source.overview.tokens)} tokens`,
          source.overview.failures ? `${compactNumber(source.overview.failures)} failed` : "",
          source.overview.cost != null ? `$${source.overview.cost.toFixed(2)}` : ""].filter(Boolean).join(" · ")}
      </Text>
      <Sparkline points={source.overview.timeline} theme={theme} />
    </View> : null}
    {source.kind === "codex-lb" && source.state !== "disabled" ? <View style={{ alignItems: "flex-start" }}>
      <Button theme={theme} secondary onPress={onOpenCodexLb}>{source.state === "sign-in" ? "Sign in" : "Open controls"}</Button></View> : null}
    {source.kind === "cpa" && source.state === "sign-in" ? <CpaLogin data={data} theme={theme} /> : null}
    {source.kind === "cpa" && source.state === "ok" ? <View style={{ alignItems: "flex-start" }}>
      <Button theme={theme} secondary onPress={() => void forget({}).then(data.setSnapshot).catch(() => undefined)}>Forget saved login</Button></View> : null}
    {source.url ? <ExternalLink href={source.url}><Text style={{ color: theme.colors.accent, fontSize: 11 }}>Open dashboard ↗</Text></ExternalLink> : null}
  </View>;
}

function AccountCard({ account, theme, now, compact, hidden, index, onManage, data }: {
  account: PoolAccount; theme: PluginTheme; now: number; compact: boolean; hidden: boolean; index: number; onManage: () => void; data: PoolData;
}) {
  const act = useRpc(cpaActionRpc);
  const reset = useRpc(cpaResetRpc);
  // The request id survives a failed attempt, so retrying a lost response cannot spend a second credit.
  const [pending, setPending] = useState<{ optionId: string; requestId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  async function run(action: "pause" | "resume" | "reset-cooldown") {
    setBusy(true); setMessage(null);
    try { const result = await act({ accountId: account.ref!, action }); data.setSnapshot(result.snapshot); setMessage(result.message); }
    catch { setMessage("Could not complete the request."); }
    finally { setBusy(false); }
  }
  async function redeem() {
    if (!pending) return;
    setBusy(true); setMessage(null);
    try {
      const result = await reset({ accountId: account.ref!, ...pending });
      data.setSnapshot(result.snapshot); setMessage(result.message);
      if (result.ok) setPending(null);
    } catch { setMessage("Could not confirm the reset. Retry to reuse the same request."); }
    finally { setBusy(false); }
  }
  const isCpa = account.source === "cpa" && account.ref;
  const options = isCpa && account.status !== "paused" ? account.resetOptions ?? [] : [];
  const chosen = pending ? options.find((o) => o.id === pending.optionId) ?? null : null;
  return <View style={{ backgroundColor: theme.colors.surface1, padding: compact ? 14 : 18, borderRadius: 12, gap: 14 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
      <View style={{ flex: 1, gap: 3 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{hidden ? `Account ${index + 1}` : account.name}</Text>
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {[account.plan, account.sourceName, !hidden ? account.subtitle : null].filter(Boolean).join(" · ")}
        </Text>
      </View>
      <Text style={{ color: statusColor(account.status, theme), fontSize: 12 }}>{statusText[account.status]}</Text>
    </View>
    {account.windows.length ? <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: compact ? 14 : 24 }}>
      {account.windows.map((w, i) => <QuotaBar key={`${w.label}-${i}`} theme={theme} now={now} pace={paceText(w, now)}
        window={{ id: w.label, label: w.label, shortLabel: w.label, minutes: w.minutes, remaining: w.remaining, resetsAt: w.resetsAt, capacityCredits: null, remainingCredits: null }} />)}
    </View> : <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{account.statusDetail ?? "No quota reported."}</Text>}
    {account.windows.length && account.statusDetail ? <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>{account.statusDetail}</Text> : null}
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {[account.resetCredits == null ? "" : `↺ ${account.resetCredits} reset${account.resetCredits === 1 ? "" : "s"}`,
          account.creditBalance ? `${account.windows.some((w) => w.remaining !== null && w.remaining <= 0) ? "Using credits" : "Credits"} · ${account.creditBalance}` : "",
          account.balanceLabel ? `Spend ${account.balanceLabel}` : "",
          account.usage ? `${compactNumber(account.usage.requests)} req · ${compactNumber(account.usage.tokens)} tokens${account.usage.failures ? ` · ${account.usage.failures} failed` : ""}` : ""]
          .filter(Boolean).join("  ")}
      </Text>
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        {account.source === "codex-lb" ? <Button theme={theme} secondary onPress={onManage}>Manage</Button> : null}
        {isCpa && account.status !== "paused" ? <Button theme={theme} secondary disabled={busy} onPress={() => void run("pause")}>Pause</Button> : null}
        {isCpa && account.status === "paused" ? <Button theme={theme} secondary disabled={busy} onPress={() => void run("resume")}>Resume</Button> : null}
        {isCpa && (account.status === "cooling" || account.status === "error") ?<Button theme={theme} secondary disabled={busy} onPress={() => void run("reset-cooldown")}>Reset cooldown</Button> : null}
      </View>
    </View>
    {options.length ? <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
      {options.map((o) => <Button key={o.id} theme={theme} secondary disabled={busy}
        onPress={() => { setMessage(null); setPending({ optionId: o.id, requestId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}` }); }}>
        {`↺ ${o.title} (${o.count})`}</Button>)}
    </View> : null}
    {chosen ? <View style={{ gap: 8, padding: 12, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{chosen.title}: {chosen.detail}</Text>
      <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>This spends a reset credit and cannot be undone.</Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Button theme={theme} disabled={busy} onPress={() => void redeem()}>{busy ? "Using…" : "Confirm reset"}</Button>
        <Button theme={theme} secondary disabled={busy} onPress={() => { setPending(null); setMessage(null); }}>Cancel</Button>
      </View>
    </View> : null}
    {message ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{message}</Text> : null}
  </View>;
}

export function PoolDashboard(props: PluginScreenProps & { onSettings: () => void; onOpenCodexLb: (accountId?: string) => void }) {
  const { theme, layout, host } = props;
  const data = usePoolSnapshot(host.id);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<"all" | "attention">("all");
  const [search, setSearch] = useState("");
  const [worst, setWorst] = useState(true);
  const snapshot = data.snapshot;
  const hidden = data.values?.hideAccountNames ?? false;
  const accounts = snapshot?.accounts ?? [];
  const attention = accounts.filter((a) => a.status !== "ok" && a.status !== "paused").length;
  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const map = new Map<string, { account: PoolAccount; index: number }[]>();
    accounts.forEach((account, index) => {
      if (filter === "attention" && (account.status === "ok" || account.status === "paused")) return;
      if (q && !`${account.name} ${account.provider} ${account.plan ?? ""} ${account.sourceName}`.toLowerCase().includes(q)) return;
      map.set(account.provider, [...(map.get(account.provider) ?? []), { account, index }]);
    });
    for (const [key, list] of map) if (worst) map.set(key, [...list].sort((a, b) => worstFirst(a.account, b.account)));
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [accounts, filter, search, worst]);
  const colors = theme.colors;
  async function refresh() { setBusy(true); try { await data.refresh(); } catch { /* shown via query error */ } finally { setBusy(false); } }

  return <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 16 : 28, paddingBottom: 40 }}>
    <View style={{ width: "100%", maxWidth: 960, alignSelf: "center", gap: 20 }}>
      <View style={{ flexDirection: layout.compact ? "column" : "row", justifyContent: "space-between", gap: 14 }}>
        <View style={{ gap: 6, flex: 1 }}>
          <Text style={{ color: colors.foreground, fontSize: 26, fontWeight: "700" }}>PoolBar</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {snapshot ? `${data.stale ? "Stale data" : "Up to date"} · ${ageLabel(snapshot.fetchedAt, data.now)}` : data.query.error ? "Unavailable" : "Loading…"}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <Button theme={theme} secondary onPress={props.onSettings}>Sources</Button>
          <Button theme={theme} disabled={busy || data.query.isFetching || data.settings.status !== "ready"} onPress={() => void refresh()}>{busy || data.query.isFetching ? "Refreshing…" : "Refresh"}</Button>
        </View>
      </View>
      {data.settings.status !== "ready" && data.settings.status !== "loading" ? <Text style={{ color: colors.statusDanger }}>Settings could not be loaded. Open Sources to fix them.</Text> : null}
      {data.query.error ? <Text style={{ color: colors.statusDanger }}>Could not reach the plugin on your Paseo host. Last fetched data may be out of date.</Text> : null}

      {snapshot?.incidents.map((incident) => <ExternalLink key={`${incident.provider}-${incident.title}`} href={incident.url}>
        <View style={{ backgroundColor: colors.surface1, borderRadius: 10, padding: 12, borderLeftWidth: 3, borderLeftColor: incident.impact === "major" ? colors.statusDanger : colors.statusWarning }}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>{incident.service} incident: {incident.title}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>Open status page ↗</Text>
        </View></ExternalLink>)}

      {snapshot ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        {snapshot.sources.map((source) => <SourceCard key={source.id} source={source} data={data} theme={theme} onOpenCodexLb={() => props.onOpenCodexLb()} />)}
      </View> : null}

      {snapshot ? <View style={{ gap: 12 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <Text style={{ color: colors.foreground, fontSize: 17, fontWeight: "600" }}>Accounts</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button theme={theme} secondary={filter !== "all"} onPress={() => setFilter("all")}>All ({accounts.length})</Button>
            <Button theme={theme} secondary={filter !== "attention"} onPress={() => setFilter("attention")}>Needs attention ({attention})</Button>
            <Button theme={theme} secondary onPress={() => setWorst(!worst)}>{worst ? "Worst first" : "Source order"}</Button>
          </View>
        </View>
        <TextInput accessibilityLabel="Filter accounts" placeholder="Filter accounts…" placeholderTextColor={colors.foregroundMuted} value={search} onChangeText={setSearch}
          autoCapitalize="none" autoCorrect={false} style={{ color: colors.foreground, backgroundColor: colors.surface1, borderRadius: 8, padding: 12, fontSize: 13 }} />
        <View style={{ gap: 20, opacity: data.stale ? 0.6 : 1 }}>
          {groups.map(([provider, list]) => {
            const lows = list.map(({ account }) => lowestWindow(account)?.remaining).filter((v): v is number => v != null);
            const avg = lows.length ? Math.round(lows.reduce((n, v) => n + v, 0) / lows.length) : null;
            return <View key={provider} style={{ gap: 10 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>{providerName(provider)}</Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{list.length} account{list.length === 1 ? "" : "s"}{avg == null ? "" : ` · avg ${avg}% left`}</Text>
              </View>
              {list.map(({ account, index }) => <AccountCard key={account.id} account={account} theme={theme} now={data.now} compact={layout.compact} hidden={hidden} index={index}
                data={data} onManage={() => props.onOpenCodexLb(account.ref ?? undefined)} />)}
            </View>;
          })}
          {!groups.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{accounts.length ? "No accounts match this filter." : "No accounts yet. Add a source under Sources."}</Text> : null}
        </View>
      </View> : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>Quota comes from each provider via the source that holds the login. Tokens from local CLIs are read-only and never refreshed here.</Text>
    </View>
  </ScrollView>;
}
