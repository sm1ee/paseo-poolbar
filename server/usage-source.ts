import { z } from "zod";
import { hashAccountKey, windowFromReportedDuration, type UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { providerName, type PoolAccount } from "../shared/pool";
import type { PoolService } from "./pool";

const inputSchema = z.object({ provider: z.string() });
const counts = (a: PoolAccount) => a.status === "ok" || a.status === "limited" || a.status === "cooling";

/** One Paseo Usage card per provider, pooled across every source (codex-lb, CLIProxyAPI, this host). */
export function usageSource(pool: PoolService): UsageSourceRegistration {
  return {
    id: "poolbar", label: "PoolBar", input: inputSchema,
    async discover(scope) {
      if (scope.kind !== "global") return [];
      const snapshot = await pool.snapshot();
      const providers = [...new Set(snapshot.accounts.filter((a) => a.windows.length).map((a) => a.provider))];
      return providers.map((provider) => ({ key: hashAccountKey(`poolbar:${provider}`), label: `${providerName(provider)} pool`, harness: "PoolBar", input: { provider } }));
    },
    async fetch(raw) {
      const { provider } = inputSchema.parse(raw);
      const snapshot = await pool.snapshot();
      const accounts = snapshot.accounts.filter((a) => a.provider === provider);
      const usable = accounts.filter(counts);
      const groups = new Map<string, { label: string; minutes: number | null; values: number[] }>();
      for (const account of usable) {
        const seen = new Set<string>();
        for (const w of account.windows) {
          if (w.remaining === null) continue;
          const key = w.minutes ? `m${w.minutes}` : w.label;
          if (seen.has(key)) continue;
          seen.add(key);
          const g = groups.get(key) ?? { label: w.label, minutes: w.minutes, values: [] };
          g.values.push(w.remaining); groups.set(key, g);
        }
      }
      if (!groups.size) return { status: "unavailable", problem: { kind: "no_quota", detail: `No ${providerName(provider)} account reports quota.` } };
      const windows = [...groups.entries()].sort((a, b) => (a[1].minutes ?? Infinity) - (b[1].minutes ?? Infinity)).map(([key, g]) =>
        windowFromReportedDuration({
          utilizationPct: 100 - g.values.reduce((n, v) => n + v, 0) / g.values.length, summary: true,
          durationSeconds: g.minutes ? g.minutes * 60 : null, unknown: { id: key, label: g.label, shortLabel: g.label.slice(0, 2) },
        }));
      return {
        status: "available",
        planLabel: `${usable.length} usable / ${accounts.length} accounts`,
        windows,
        details: [
          { id: "method", label: "Quota", value: "Average across usable accounts" },
          { id: "attention", label: "Needs attention", value: String(accounts.filter((a) => a.status === "reauth" || a.status === "error").length) },
          { id: "updated", label: "Fetched", value: snapshot.fetchedAt },
        ],
      };
    },
  };
}
