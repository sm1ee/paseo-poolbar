import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const sourceKinds = ["codex-lb", "cpa", "direct"] as const;
export type SourceKind = (typeof sourceKinds)[number];

export const poolWindowSchema = z.object({
  label: z.string(),
  remaining: z.number().nullable(),
  resetsAt: z.string().nullable(),
  minutes: z.number().nullable(),
});
export type PoolWindow = z.output<typeof poolWindowSchema>;

export const poolStatuses = ["ok", "paused", "cooling", "reauth", "limited", "error"] as const;
export type PoolStatus = (typeof poolStatuses)[number];

export const resetOptionSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  count: z.number().int().positive(),
  expiresAt: z.string().nullable(),
});
export type ResetOptionView = z.output<typeof resetOptionSchema>;

export const poolAccountSchema = z.object({
  id: z.string(),
  source: z.enum(sourceKinds),
  sourceName: z.string(),
  provider: z.string(),
  name: z.string(),
  subtitle: z.string().nullable(),
  plan: z.string().nullable(),
  status: z.enum(poolStatuses),
  statusDetail: z.string().nullable(),
  windows: z.array(poolWindowSchema),
  resetCredits: z.number().int().nonnegative().nullable(),
  resetOptions: z.array(resetOptionSchema).optional(),
  /** Codex credit balance paid out once a quota window is exhausted; null or absent when unknown. */
  creditBalance: z.number().nonnegative().nullable().optional(),
  /** codex-lb account id, or CLIProxyAPI credential name; used to address the account in actions. */
  ref: z.string().nullable(),
  canPause: z.boolean(),
});
export type PoolAccount = z.output<typeof poolAccountSchema>;

export const poolSourceSchema = z.object({
  id: z.string(),
  kind: z.enum(sourceKinds),
  name: z.string(),
  state: z.enum(["ok", "sign-in", "offline", "error", "disabled"]),
  detail: z.string().nullable(),
  version: z.string().nullable(),
  url: z.string().nullable(),
  accountCount: z.number().int().nonnegative(),
});
export type PoolSource = z.output<typeof poolSourceSchema>;

export const poolIncidentSchema = z.object({
  provider: z.string(), service: z.string(), title: z.string(), impact: z.enum(["minor", "major"]), url: z.string(),
});
export type PoolIncident = z.output<typeof poolIncidentSchema>;

export const poolSnapshotSchema = z.object({
  fetchedAt: z.string(),
  incidents: z.array(poolIncidentSchema).default([]),
  sources: z.array(poolSourceSchema),
  accounts: z.array(poolAccountSchema),
});
export type PoolSnapshot = z.output<typeof poolSnapshotSchema>;

export const poolSnapshotRpc = defineRpc({
  name: "pool.snapshot",
  input: z.object({ refresh: z.boolean().default(false) }),
  output: poolSnapshotSchema,
});

export const cpaLoginRpc = defineRpc({
  name: "pool.cpa-login",
  input: z.object({ password: z.string().min(1).max(4096), remember: z.boolean().default(true) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable(), snapshot: poolSnapshotSchema }),
});

export const cpaForgetRpc = defineRpc({
  name: "pool.cpa-forget",
  input: z.object({}),
  output: poolSnapshotSchema,
});

export const cpaResetRpc = defineRpc({
  name: "pool.cpa-reset",
  input: z.object({
    accountId: z.string().min(1).max(512),
    optionId: z.string().min(1).max(256),
    /** Reused when a lost response is retried so the provider can de-duplicate the redemption. */
    requestId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  }),
  output: z.object({ ok: z.boolean(), message: z.string(), snapshot: poolSnapshotSchema }),
});

export const cpaActionRpc = defineRpc({
  name: "pool.cpa-action",
  input: z.object({
    accountId: z.string().min(1).max(512),
    action: z.enum(["pause", "resume", "reset-cooldown"]),
  }),
  output: z.object({ ok: z.boolean(), message: z.string(), snapshot: poolSnapshotSchema }),
});

// ---------------------------------------------------------------------------
// Quota normalization for upstream provider payloads (CLIProxyAPI and direct sources).
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}
export function toIso(v: unknown): string | null {
  const n = num(v);
  if (n !== null) {
    if (n < 1e8) return null;
    return new Date(n > 1e12 ? n : n * 1000).toISOString();
  }
  if (typeof v === "string" && Number.isFinite(Date.parse(v))) return new Date(Date.parse(v)).toISOString();
  return null;
}
const clamp = (v: number) => Math.max(0, Math.min(100, v));
const leftFromUsed = (used: unknown) => { const n = num(used); return n === null ? null : clamp(100 - n); };
const durationLabel = (seconds: number | null, fallback: string) =>
  seconds === 18_000 ? "5h" : seconds === 604_800 ? "Weekly" : seconds === 86_400 ? "Daily" : fallback;

/** Server-side reset option; the extra fields never reach the client. */
export interface ResetOption extends ResetOptionView {
  kind: "claude" | "codex";
  grantId?: string;
  creditId?: string | null;
  orgId?: string | null;
}
export const publicResetOptions = (options: ResetOption[]): ResetOptionView[] =>
  options.map(({ id, title, detail, count, expiresAt }) => ({ id, title, detail, count, expiresAt }));

const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : null);

/** Claude "cedar_ember" grants that can be spent right now, grouped by what they clear. */
export function parseClaudeResets(block: unknown, orgId: string | null, now = Date.now()): ResetOption[] {
  if (!isObj(block) || bool(block.eligible) !== true) return [];
  const cooldown = toIso(block.cooldown_until ?? block.cooldownUntil);
  if (cooldown && Date.parse(cooldown) > now) return [];
  const atLimit = bool(block.at_limit ?? block.atLimit) ?? false;
  const nextId = String(block.next_grant_id ?? block.nextGrantId ?? "");
  const usable: { id: string; left: number; ends: number | null; title: string; detail: string; rank: number }[] = [];
  for (const raw of Array.isArray(block.grants) ? block.grants : []) {
    if (!isObj(raw)) continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const left = num(raw.resets_left ?? raw.resetsLeft);
    if (!id || left === null || left <= 0 || bool(raw.paused) === true || bool(raw.usable_now ?? raw.usableNow) !== true) continue;
    if ((bool(raw.use_requires_limit ?? raw.useRequiresLimit) ?? true) && !atLimit) continue;
    const starts = toIso(raw.starts_at ?? raw.startsAt);
    if (starts && Date.parse(starts) > now) continue;
    const endsIso = toIso(raw.ends_at ?? raw.endsAt);
    const ends = endsIso ? Date.parse(endsIso) : null;
    if (ends !== null && ends <= now) continue;
    const clears = (Array.isArray(raw.clears) ? raw.clears : []).map((c) => String(c).toLowerCase());
    const weekly = clears.includes("seven_day"), fable = clears.includes("seven_day_overage_included"), session = clears.includes("five_hour");
    const [title, detail, rank]: [string, string, number] = weekly && fable ? ["Reset Full", "Clears Weekly + Fable / Mythos limits", 0]
      : weekly ? ["Reset Weekly", session ? "Clears 5h + Weekly limits" : "Clears Weekly limit", 1]
      : fable ? ["Reset Fable", "Clears Fable / Mythos cap", 2]
      : session ? ["Reset 5h", "Clears 5h session limit", 3]
      : ["Reset Quota", typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : "Resets active rate limit", 4];
    usable.push({ id, left: Math.trunc(left), ends, title, detail, rank });
  }
  usable.sort((a, b) => a.rank - b.rank || Number(b.id === nextId) - Number(a.id === nextId) || (a.ends ?? Infinity) - (b.ends ?? Infinity) || a.id.localeCompare(b.id));
  const groups = new Map<string, typeof usable>();
  for (const grant of usable) groups.set(grant.title, [...(groups.get(grant.title) ?? []), grant]);
  return [...groups.values()].map((list) => {
    const first = list[0];
    const earliest = list.map((g) => g.ends).filter((v): v is number => v !== null).sort((a, b) => a - b)[0];
    return { id: `claude:${first.id}`, kind: "claude" as const, grantId: first.id, orgId, title: first.title, detail: first.detail,
      count: list.reduce((n, g) => n + g.left, 0), expiresAt: earliest === undefined ? null : new Date(earliest).toISOString() };
  });
}

/** The earliest-expiring available ChatGPT / Codex rate-limit reset credit. */
export function parseCodexReset(payload: unknown, now = Date.now()): ResetOption | null {
  if (!isObj(payload)) return null;
  const list = payload.credits ?? payload.items;
  const items = (Array.isArray(list) ? list : []).filter(isObj).filter((i) => String(i.status ?? "available").toLowerCase() === "available")
    .map((i) => ({ id: String(i.credit_id ?? i.creditId ?? i.id ?? "").trim() || null, at: toIso(i.expires_at ?? i.expiresAt) }))
    .filter((i) => !i.at || Date.parse(i.at) > now)
    .sort((a, b) => (a.at ? Date.parse(a.at) : Infinity) - (b.at ? Date.parse(b.at) : Infinity));
  const count = num(payload.applicable_available_count ?? payload.applicableAvailableCount ?? payload.available_count ?? payload.availableCount) ?? items.length;
  if (count <= 0) return null;
  return { id: "codex", kind: "codex", creditId: items[0]?.id ?? null, title: "Reset Quota", detail: "Uses 1 ChatGPT / Codex rate-limit reset credit",
    count: Math.trunc(count), expiresAt: items[0]?.at ?? null };
}

export interface ParsedQuota { windows: PoolWindow[]; plan: string | null; resetCredits: number | null; creditBalance: number | null; resetOptions: ResetOption[] }

export function parseQuota(provider: string, json: Json, now = Date.now()): ParsedQuota {
  const rows: PoolWindow[] = [];
  let plan: string | null = null;
  let resetCredits: number | null = null;
  let creditBalance: number | null = null;
  let resetOptions: ResetOption[] = [];
  const p = provider.toLowerCase();
  const push = (w: PoolWindow) => { if (w.remaining !== null || w.resetsAt !== null) rows.push(w); };

  if (p === "claude" || p === "anthropic") {
    for (const [key, name, minutes] of [
      ["five_hour", "5h", 300], ["seven_day", "Weekly", 10080], ["seven_day_opus", "Opus", 10080],
      ["seven_day_sonnet", "Sonnet", 10080], ["seven_day_cowork", "Cowork", 10080],
      ["seven_day_oauth_apps", "OAuth apps", 10080], ["iguana_necktie", "Fable / Mythos", 10080],
    ] as const) {
      const row = json[key];
      if (isObj(row)) push({ label: name, remaining: leftFromUsed(row.utilization), resetsAt: toIso(row.resets_at ?? row.resetsAt), minutes });
    }
    if (Array.isArray(json.limits)) {
      for (const entry of json.limits) {
        if (!isObj(entry)) continue;
        const kind = String(entry.kind ?? "").toLowerCase();
        const model = isObj(entry.scope) && isObj(entry.scope.model) ? entry.scope.model : null;
        const modelName = model ? String(model.display_name ?? model.displayName ?? model.id ?? "").trim() : "";
        const name = modelName ? (modelName.toLowerCase() === "fable" ? "Fable / Mythos" : modelName)
          : kind === "session" ? "5h" : kind === "weekly_all" ? "Weekly" : "";
        if (!name || rows.some((r) => r.label.toLowerCase() === name.toLowerCase())) continue;
        push({ label: name, remaining: leftFromUsed(entry.percent_precise ?? entry.percentPrecise ?? entry.percent),
          resetsAt: toIso(entry.resets_at ?? entry.resetsAt), minutes: kind.includes("session") ? 300 : kind.includes("weekly") ? 10080 : null });
      }
    }
    const extra = json.extra_usage ?? json.extraUsage;
    if (isObj(extra) && extra.is_enabled === true) push({ label: "Extra usage", remaining: leftFromUsed(extra.utilization), resetsAt: null, minutes: null });
    const profile = json.claude_profile;
    if (isObj(profile) && isObj(profile.account)) {
      plan = profile.account.has_claude_max ? "Max" : profile.account.has_claude_pro ? "Pro" : null;
    }
    const orgUuid = isObj(profile) && isObj(profile.organization) && typeof profile.organization.uuid === "string" ? profile.organization.uuid.trim().toLowerCase() : null;
    resetOptions = parseClaudeResets(json.cedar_ember, orgUuid || null, now);
    if (resetOptions.length) resetCredits = resetOptions.reduce((n, o) => n + o.count, 0);
  } else if (p === "codex" || p === "openai") {
    const limits = (value: unknown, prefix = "") => {
      if (!isObj(value)) return;
      for (const [snake, camel, fallback] of [["primary_window", "primaryWindow", "Primary"], ["secondary_window", "secondaryWindow", "Secondary"]] as const) {
        const row = value[snake] ?? value[camel];
        if (!isObj(row)) continue;
        const seconds = num(row.limit_window_seconds ?? row.limitWindowSeconds);
        const after = num(row.reset_after_seconds ?? row.resetAfterSeconds);
        const reset = toIso(row.reset_at ?? row.resetAt) ?? (after !== null ? new Date(now + after * 1000).toISOString() : null);
        const reached = value.limit_reached === true || value.allowed === false;
        const left = leftFromUsed(row.used_percent ?? row.usedPercent) ?? (reached && reset ? 0 : null);
        push({ label: prefix + durationLabel(seconds, fallback), remaining: left, resetsAt: reset, minutes: seconds ? seconds / 60 : null });
      }
    };
    limits(json.rate_limit ?? json.rateLimit);
    limits(json.code_review_rate_limit ?? json.codeReviewRateLimit, "Review ");
    const additional = json.additional_rate_limits ?? json.additionalRateLimits;
    if (Array.isArray(additional)) for (const e of additional) if (isObj(e)) limits(e.rate_limit ?? e.rateLimit, `${String(e.limit_name ?? e.limitName ?? "Additional")} `);
    const planType = json.plan_type ?? json.planType;
    if (typeof planType === "string") plan = planType;
    const spend = json.credits;
    if (isObj(spend) && spend.unlimited !== true) {
      const balance = num(spend.balance);
      if (balance !== null) creditBalance = Math.max(0, balance);
    }
    const credits = json.rate_limit_reset_credits;
    if (isObj(credits)) {
      const list = credits.credits ?? credits.items;
      const count = num(credits.available_count ?? credits.availableCount ?? credits.count) ?? (Array.isArray(list) ? list.length : null);
      if (count !== null) resetCredits = Math.max(0, Math.trunc(count));
    }
    const option = parseCodexReset(credits, now);
    if (option) { resetOptions = [option]; resetCredits = option.count; }
  } else if (p === "copilot") {
    const snapshots = json.quota_snapshots;
    if (isObj(snapshots)) {
      for (const [key, name] of [["premium_interactions", "Premium"], ["chat", "Chat"], ["completions", "Completions"]] as const) {
        const row = snapshots[key];
        if (!isObj(row)) continue;
        const left = row.unlimited === true ? 100 : num(row.percent_remaining);
        push({ label: name, remaining: left === null ? null : clamp(left), resetsAt: toIso(json.quota_reset_date), minutes: null });
      }
    }
    if (typeof json.copilot_plan === "string") plan = json.copilot_plan;
  } else if (p === "kimi" || p === "moonshot") {
    const limits = Array.isArray(json.limits) ? json.limits : [];
    limits.forEach((entry, idx) => {
      if (!isObj(entry)) return;
      const detail = isObj(entry.detail) ? entry.detail : entry;
      const win = isObj(entry.window) ? entry.window : null;
      const dv = win ? num(win.duration) : null;
      const unit = String(win?.timeUnit ?? win?.time_unit ?? "").toLowerCase();
      const seconds = dv && dv > 0 ? dv * (unit.includes("day") ? 86_400 : unit.includes("hour") ? 3_600 : unit.includes("minute") ? 60 : 1) : null;
      const limit = num(detail.limit), used = num(detail.used), rem = num(detail.remaining);
      let left: number | null = null;
      if (limit && limit > 0) left = rem !== null ? clamp(rem / limit * 100) : used !== null ? clamp((limit - used) / limit * 100) : null;
      if (left === null) { const r = num(detail.used_ratio ?? detail.usedRatio); if (r !== null) left = clamp(100 - (r <= 1 ? r * 100 : r)); }
      if (left === null) left = leftFromUsed(detail.used_percent ?? detail.usedPercent);
      const near = (a: number | null, b: number, tol: number) => a !== null && Math.abs(a - b) < tol;
      const name = near(seconds, 18_000, 600) ? "5h" : near(seconds, 604_800, 3_600) ? "Weekly" : typeof entry.name === "string" && entry.name ? entry.name : idx === 0 ? "5h" : "Weekly";
      push({ label: name, remaining: left, resetsAt: toIso(detail.reset_at ?? detail.resetAt ?? detail.reset_time ?? detail.resetTime), minutes: seconds ? seconds / 60 : null });
    });
  } else if (p === "zcode" || p === "zai" || p === "z.ai" || p === "glm") {
    const data = isObj(json.data) ? json.data : json;
    const list = Array.isArray(data.limits) ? data.limits : [];
    list.forEach((entry, idx) => {
      if (!isObj(entry)) return;
      const unit = num(entry.unit);
      const timeLimit = String(entry.type ?? "").toUpperCase() === "TIME_LIMIT";
      const [name, minutes]: [string, number | null] = unit === 3 ? ["5h", 300] : unit === 6 ? ["Weekly", 10080]
        : unit === 5 ? [timeLimit ? "MCP Monthly" : "Monthly", 43200] : timeLimit ? ["MCP", null] : idx === 0 ? ["5h", 300] : ["Weekly", 10080];
      push({ label: name, remaining: leftFromUsed(entry.percentage ?? entry.used_percent ?? entry.usedPercent),
        resetsAt: toIso(entry.nextResetTime ?? entry.next_reset_time ?? entry.resetAt ?? entry.reset_at), minutes });
    });
  } else if (Array.isArray(json.groups)) {
    for (const group of json.groups) {
      if (!isObj(group) || !Array.isArray(group.buckets)) continue;
      const title = String(group.displayName ?? group.display_name ?? "");
      for (const bucket of group.buckets) {
        if (!isObj(bucket)) continue;
        const frac = num(bucket.remainingFraction ?? bucket.remaining_fraction);
        const name = [title, bucket.window].filter((x) => typeof x === "string" && x).join(" · ");
        push({ label: name || "Quota", remaining: frac === null ? null : clamp(frac * 100), resetsAt: toIso(bucket.resetTime ?? bucket.reset_time), minutes: null });
      }
    }
  }
  return { windows: rows, plan, resetCredits, creditBalance, resetOptions };
}

const CORE = /^(5h|Weekly|Daily|Monthly|Primary|Secondary|Premium|Quota)$/;
/** Model-specific windows (Fable / Mythos, Opus, Review …) are secondary; the headline value uses the core windows. */
export function coreWindows(account: Pick<PoolAccount, "windows">): PoolWindow[] {
  const core = account.windows.filter((w) => CORE.test(w.label));
  return core.length ? core : account.windows;
}
/** Drops a local-CLI account that a pooled source already reports for the same provider and identity. */
export function dedupeAccounts(accounts: PoolAccount[]): PoolAccount[] {
  const pooled = new Set(accounts.filter((a) => a.source !== "direct").map((a) => `${a.provider}:${a.name.trim().toLowerCase()}`));
  return accounts.filter((a) => a.source !== "direct" || !pooled.has(`${a.provider}:${a.name.trim().toLowerCase()}`));
}

/** Lowest headline remaining percent first; accounts with no quota data go last. */
export function worstFirst(a: PoolAccount, b: PoolAccount): number {
  return (lowestWindow(a)?.remaining ?? Infinity) - (lowestWindow(b)?.remaining ?? Infinity);
}

export function lowestWindow(account: Pick<PoolAccount, "windows">): PoolWindow | null {
  const known = coreWindows(account).filter((w) => w.remaining !== null);
  return known.length ? known.reduce((a, b) => (b.remaining! < a.remaining! ? b : a)) : null;
}

const providerLabels: Record<string, string> = {
  codex: "Codex", claude: "Claude", copilot: "Copilot", kimi: "Kimi", zcode: "Z.ai", grok: "Grok",
  gemini: "Gemini", antigravity: "Antigravity", qwen: "Qwen", unknown: "Other",
};
export function providerName(provider: string): string {
  return providerLabels[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}
export function normalizeProvider(raw: string): string {
  const p = raw.toLowerCase();
  if (p.includes("claude") || p.includes("anthropic")) return "claude";
  if (p.includes("codex") || p.includes("openai") || p.includes("chatgpt")) return "codex";
  if (p.includes("copilot") || p.includes("github")) return "copilot";
  if (p.includes("kimi") || p.includes("moonshot")) return "kimi";
  if (p.includes("zcode") || p.includes("zai") || p.includes("z.ai") || p.includes("glm")) return "zcode";
  if (p.includes("grok") || p.includes("xai")) return "grok";
  if (p.includes("antigravity") || p.includes("agy")) return "antigravity";
  if (p.includes("gemini")) return "gemini";
  if (p.includes("qwen")) return "qwen";
  return p || "unknown";
}
