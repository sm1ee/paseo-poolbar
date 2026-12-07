import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Pressable, Text, View } from "react-native";
import { Dashboard } from "./client/dashboard";
import { PoolDashboard } from "./client/pool-dashboard";
import { SettingsScreen } from "./client/settings-screen";
import { usePoolSnapshot } from "./client/pool-data";
import { quotaColor } from "./client/components";
import { lowestWindow, providerName, type PoolAccount } from "./shared/pool";

const MAX_BARS = 6;
const shortName = (a: PoolAccount) => (a.name.split("@")[0] || a.name).slice(0, 12);

function PoolItem({ currentScreen, openScreen, theme, host }: PluginSidebarItemProps) {
  const data = usePoolSnapshot(host.id);
  const snapshot = data.snapshot;
  const active = currentScreen?.screenId === "overview";
  const needsLogin = snapshot?.sources.some((s) => s.state === "sign-in") ?? false;
  const label = data.settings.status !== "ready" && data.settings.status !== "loading" ? "Settings"
    : data.query.error ? "Offline" : data.stale ? "Stale" : needsLogin ? "Sign in" : null;
  const accounts = (snapshot?.accounts ?? []).filter((a) => a.status !== "paused" && (a.windows.some((w) => w.remaining !== null) || a.source !== "direct"));
  if (!accounts.length) return <SidebarRow icon="Gauge" label="PoolBar" active={active}
    trailing={label ? <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>{label}</Text> : undefined}
    onPress={() => openScreen({ screenId: "overview" })} />;
  const hidden = data.values?.hideAccountNames ?? false;
  const groups = new Map<string, PoolAccount[]>();
  for (const a of accounts) groups.set(a.provider, [...(groups.get(a.provider) ?? []), a]);
  return <View style={{ gap: 4, paddingHorizontal: 12, paddingVertical: 5, borderRadius: 6, backgroundColor: active ? theme.colors.surface1 : undefined, opacity: data.stale ? 0.6 : 1 }}>
    {[...groups.entries()].map(([provider, list], g) => <View key={provider} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Open PoolBar. ${providerName(provider)}${label ? `. ${label}` : ""}`} onPress={() => openScreen({ screenId: "overview" })}
        style={{ width: 52, flexDirection: "row", alignItems: "center", gap: 4 }}>
        {g === 0 ? <Icon name={label ? "CircleAlert" : "Gauge"} size={13} color={label ? theme.colors.statusWarning : theme.colors.foregroundMuted} /> : <View style={{ width: 13 }} />}
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 10, flexShrink: 1 }}>{providerName(provider)}</Text>
      </Pressable>
      {list.slice(0, MAX_BARS).map((account, index) => {
        const window = lowestWindow(account);
        const remaining = window?.remaining ?? null;
        const color = quotaColor(remaining, theme);
        return <Pressable key={account.id} accessibilityRole="button"
          accessibilityLabel={`Open ${hidden ? "account" : account.name}. ${window ? `${window.label}: ${Math.round(remaining!)} percent remaining` : "Quota unknown"}`}
          onPress={() => openScreen({ screenId: "overview" })} style={{ flex: 1, minWidth: 25, gap: 3, alignItems: "center" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3, width: "100%", justifyContent: "center" }}>
            <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: theme.colors.foregroundMuted, fontSize: 9, flexShrink: 1 }}>{hidden ? String(index + 1) : shortName(account)}</Text>
            <Text style={{ color, fontSize: 10, flexShrink: 0, fontVariant: ["tabular-nums"] }}>{remaining == null ? "—" : `${Math.round(remaining)}%`}</Text>
          </View>
          {(() => {
            const session = account.windows.find((w) => w.label === "5h")?.remaining ?? null;
            const weekly = account.windows.find((w) => w.label === "Weekly")?.remaining ?? null;
            // A short window cannot be spent once the weekly window is exhausted.
            const effective = session !== null && weekly !== null ? Math.min(session, weekly) : session;
            const values = session === null && weekly === null ? [remaining] : [effective, weekly];
            return values.map((value, k) => <View key={k} style={{ height: 3, width: "100%", backgroundColor: theme.colors.surface2, borderRadius: 2, overflow: "hidden" }}>
              <View style={{ height: 3, width: `${value ?? 0}%`, backgroundColor: quotaColor(value, theme), borderRadius: 2 }} />
            </View>);
          })()}
        </Pressable>;
      })}
      {list.length > MAX_BARS ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>+{list.length - MAX_BARS}</Text> : null}
    </View>)}
  </View>;
}

export default function contribute(client: PluginClientContext) {
  const remove = [
    client.addScreen({ id: "overview", title: "PoolBar", Component: (props) => <PoolDashboard {...props} onSettings={() => client.openSettings("connection")}
      onOpenCodexLb={(accountId) => client.openScreen({ screenId: "codex-lb", ...(accountId ? { params: { accountId } } : {}) })} /> }),
    client.addScreen({ id: "codex-lb", title: "codex-lb", Component: (props) => <Dashboard {...props} onSettings={() => client.openSettings("connection")}
      onCloseAccount={() => client.openScreen({ screenId: "codex-lb" })} /> }),
    client.addSidebarFooterItem({ id: "poolbar", title: "PoolBar", Component: PoolItem }),
    client.addSettingsScreen({ id: "connection", title: "PoolBar", icon: "Gauge", Component: SettingsScreen }),
    client.addCommandCenterItem({ id: "open-poolbar", title: "Open PoolBar", icon: "Gauge", context: "global", keywords: ["pool", "poolbar", "quota", "usage", "codex", "claude", "cliproxyapi"], onSelect: ({ openScreen }) => openScreen({ screenId: "overview" }) }),
  ];
  return () => { for (const dispose of remove.reverse()) dispose(); };
}
