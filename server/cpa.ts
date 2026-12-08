import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ApiError, LBClient, normalizeServerUrl } from "./api";
import { credentialStore, type CredentialStore } from "./credentials";
import { normalizeProvider, num, parseEmbeddedQuota, parseQuota, toIso, parseCodexReset, publicResetOptions, type ParsedQuota, type PoolAccount, type PoolSource, type PoolStatus, type ResetOption } from "../shared/pool";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

const authStatusSchema = z.object({ authRequired: z.boolean().optional(), authenticated: z.boolean().optional(), version: z.string().optional() }).passthrough();
const loginSchema = z.object({ ok: z.boolean().optional(), error: z.string().optional() }).passthrough();
const rpcSchema = z.object({ ok: z.boolean().optional(), error: z.string().optional(), data: z.unknown().optional() }).passthrough();

/** Servers sometimes store a provider's raw JSON error body as the status message. */
export function readableMessage(raw: string | null): string | null {
  if (!raw || !raw.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    const inner = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
    return typeof inner === "string" && inner.trim() ? inner.trim().slice(0, 240) : raw.slice(0, 240);
  } catch { return raw.slice(0, 240); }
}

/** CLIProxyAPI hashes the password slowly (about 12 s on a small host, longer after failures). */
const LOGIN_TIMEOUT_MS = 60_000;
const QUOTA_BATCH = 4;
const QUOTA_TTL_MS = 5 * 60_000;
const BACKOFF_MS = 10 * 60_000;
/** Anthropic rate-limits usage probes per server IP, so one 429 pauses every Claude probe. */
const CLAUDE_BACKOFF_MS = 3 * 60_000;
const CLAUDE_SPACING_MS = 350;
const STATS_TTL_MS = 5 * 60_000;
const STATS_RETRY_MS = 2 * 60_000;
const STATS_TIMEOUT_MS = 90_000;
const STATS_WAIT_MS = 1_500;
const CACHE_MAX_AGE_MS = 6 * 60 * 60_000;
const PERIOD_SECONDS = { "1d": 86_400, "7d": 604_800, "30d": 2_592_000 } as const;
export type Period = keyof typeof PERIOD_SECONDS;

type QuotaFields = Pick<PoolAccount, "windows" | "plan" | "resetCredits" | "creditBalance" | "balanceLabel">;
interface Quota { at: number; account: QuotaFields; options: ResetOption[] }
interface Usage { requests: number; failures: number; tokens: number }
interface Stats { key: string; at: number; byAuth: Map<string, Usage>; overview: NonNullable<PoolSource["overview"]> | null }

export function defaultCachePath(): string {
  return join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"), "plugin-data", "poolbar", "cpa-quota-cache.json");
}

/** Per-credential request counts from `get_usage_analysis`, keyed by auth index. */
export function parseUsageAnalysis(data: unknown): Map<string, Usage> {
  const out = new Map<string, Usage>();
  const list = isObj(data) && Array.isArray(data.upstreams) ? data.upstreams : [];
  for (const row of list) {
    if (!isObj(row) || typeof row.key !== "string" || !row.key.startsWith("auth:")) continue;
    const requests = num(row.requests);
    if (requests === null) continue;
    out.set(row.key.slice(5), { requests: Math.max(0, Math.trunc(requests)), failures: Math.max(0, Math.trunc(num(row.failures) ?? 0)), tokens: Math.max(0, num(row.tokens) ?? 0) });
  }
  return out;
}

/** Totals and token timeline from `get_usage_overview`. */
export function parseUsageOverview(data: unknown): NonNullable<PoolSource["overview"]> | null {
  if (!isObj(data)) return null;
  const requests = num(data.totalRequests), tokens = num(data.totalTokens);
  if (requests === null || tokens === null) return null;
  const timeline: { t: string; v: number }[] = [];
  for (const row of Array.isArray(data.timeline) ? data.timeline : []) {
    if (!isObj(row)) continue;
    const v = num(row.tokens);
    let t: string | null = null;
    if (typeof row.hour === "string") {
      const m = /^(\d{4})-(\d{2})-(\d{2})(?:-(\d{2})-(\d{2}))?$/.exec(row.hour);
      t = m ? new Date(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0).toISOString() : toIso(row.hour);
    } else t = toIso(row.timestamp ?? row.time);
    if (t && v !== null) timeline.push({ t, v });
  }
  return { requests, tokens, failures: num(data.failureCount) ?? 0, cost: num(data.estimatedCost), timeline };
}
interface Failure { until: number; message: string }

export class CpaService {
  private client: LBClient | null = null;
  private url: string | null = null;
  private version: string | null = null;
  private connection: { revision: number; remote: boolean } | null = null;
  private quotas = new Map<string, Quota>();
  private failures = new Map<string, Failure>();
  private resetting = new Set<string>();
  private claudeBackoffUntil = 0;
  private stats: Stats | null = null;
  private statsInFlight: Promise<void> | null = null;
  private statsFailedAt = 0;
  private cacheLoaded = false;
  private cacheWrite: Promise<void> = Promise.resolve();
  private suppressAutoLogin = false;
  private lastLoginError: string | null = null;
  hasSavedLogin = false;

  constructor(private readonly credentials: CredentialStore = credentialStore("sh.paseo.poolbar.cpa-login"),
    private readonly createClient = (url: string) => new LBClient(url, fetch, { label: "CLIProxyAPI", headers: { "X-ECPA-Client": "webui" } }),
    private readonly cachePath: string | null = defaultCachePath(), private readonly sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))) {}

  get canSaveLogin(): boolean { return this.credentials.kind !== "none"; }
  get loginError(): string | null { return this.lastLoginError; }

  configure(rawUrl: string): string | null {
    if (!rawUrl.trim()) { this.stop(); return null; }
    const url = normalizeServerUrl(rawUrl);
    if (url !== this.url) {
      this.stop();
      this.url = url;
      this.client = this.createClient(url);
      this.suppressAutoLogin = false;
    }
    return url;
  }

  stop(): void {
    this.client?.stop(); this.client = null; this.url = null; this.connection = null; this.version = null;
    this.quotas.clear(); this.failures.clear(); this.lastLoginError = null;
    this.stats = null; this.statsInFlight = null; this.statsFailedAt = 0; this.claudeBackoffUntil = 0; this.cacheLoaded = false;
  }

  async login(password: string, remember: boolean): Promise<{ ok: boolean; error: string | null }> {
    const client = this.need();
    client.clearSession(); this.connection = null;
    try {
      const status = await client.request("/api/auth/status", authStatusSchema);
      this.version = status.version ?? client.version;
      if (status.authRequired !== false) {
        const result = await client.request("/api/auth/login", loginSchema, { password, remember: true }, "POST", LOGIN_TIMEOUT_MS);
        if (result.ok !== true) return { ok: false, error: result.error ?? "Invalid password." };
      }
      this.suppressAutoLogin = false; this.lastLoginError = null;
      if (remember && this.credentials.kind !== "none") {
        try { await this.credentials.write(this.url!, { role: "admin", password }); this.hasSavedLogin = true; }
        catch { this.lastLoginError = "Signed in, but the password could not be saved in Keychain."; }
      }
      return { ok: true, error: null };
    } catch (error) {
      this.suppressAutoLogin = true;
      return { ok: false, error: error instanceof ApiError && error.status === 401 ? "Invalid password." : error instanceof ApiError ? error.message : "Could not sign in." };
    }
  }

  async forgetLogin(): Promise<void> {
    if (!this.url) return;
    await this.credentials.remove(this.url);
    this.hasSavedLogin = false; this.suppressAutoLogin = true; this.lastLoginError = null;
  }

  /** Returns false when sign-in is still required. */
  private async ensureAuth(): Promise<boolean> {
    const client = this.need();
    const status = await client.request("/api/auth/status", authStatusSchema);
    this.version = status.version ?? client.version ?? this.version;
    if (status.authRequired === false || status.authenticated === true) return true;
    if (this.suppressAutoLogin) return false;
    let stored = null;
    try { stored = await this.credentials.read(this.url!); } catch { this.lastLoginError = "The saved CLIProxyAPI login could not be read."; }
    this.hasSavedLogin = stored !== null;
    if (!stored) return false;
    const result = await client.request("/api/auth/login", loginSchema, { password: stored.password, remember: true }, "POST", LOGIN_TIMEOUT_MS).catch(() => null);
    if (result?.ok === true) return true;
    this.suppressAutoLogin = true;
    this.lastLoginError = "Saved CLIProxyAPI login failed. Enter the password again.";
    return false;
  }

  private need(): LBClient {
    if (!this.client) throw new Error("CLIProxyAPI is not configured.");
    return this.client;
  }

  private async rpc(name: string, args: Json = {}, timeoutMs = 20_000): Promise<unknown> {
    const wrapper = await this.need().request(`/api/rpc/${name}`, rpcSchema, args, "POST", timeoutMs);
    if (wrapper.ok !== true) throw new Error(wrapper.error ?? `CLIProxyAPI ${name} failed.`);
    return wrapper.data ?? null;
  }

  private async management(path: string, revision: number | null, method = "GET", body?: Json, timeoutMs?: number): Promise<Json> {
    const request: Json = { method, path };
    if (revision !== null) request.targetRevision = revision;
    if (body) request.body = body;
    if (timeoutMs) request.timeoutMs = timeoutMs;
    const data = await this.rpc("management_request", { request }, (timeoutMs ?? 12_000) + 8_000);
    if (!isObj(data)) throw new Error("Unexpected CLIProxyAPI response.");
    return data;
  }

  private async target(): Promise<{ revision: number; remote: boolean }> {
    if (this.connection) return this.connection;
    const data = await this.rpc("get_cpa_connection");
    if (!isObj(data) || typeof data.revision !== "number") throw new Error("Unexpected CLIProxyAPI connection response.");
    this.connection = { revision: data.revision, remote: data.remoteActive === true };
    return this.connection;
  }

  private async apiCall(authIndex: string, method: "GET" | "POST", url: string, header: Record<string, string>, revision: number | null, data?: string, timeoutMs = 10_000): Promise<{ code: number; json: Json | null }> {
    const payload = await this.management("/requests/api-call", revision, "POST", { authIndex, method, url, header, ...(data !== undefined ? { data } : {}) }, timeoutMs);
    const code = num(payload.status_code ?? payload.statusCode) ?? 0;
    const raw = payload.body ?? payload.bodyText;
    let json: unknown = raw;
    if (typeof raw === "string") { try { json = JSON.parse(raw); } catch { json = null; } }
    return { code, json: isObj(json) ? json : null };
  }

  private async apiGet(authIndex: string, url: string, header: Record<string, string>, revision: number | null): Promise<Json> {
    const { code, json } = await this.apiCall(authIndex, "GET", url, header, revision);
    if (code < 200 || code >= 300) throw new Error(`Quota request returned HTTP ${code}.`);
    if (!json) throw new Error("Unexpected quota response.");
    return json;
  }

  private async fetchQuota(provider: string, accountId: string | null, authIndex: string, plugin: string | null, revision: number | null): Promise<ParsedQuota | null> {
    const base = { Authorization: "Bearer $TOKEN$", Accept: "application/json" };
    if (plugin) {
      const json = await this.management(`/plugins/${encodeURIComponent(plugin)}/quota`, revision, "POST", { auth_index: authIndex });
      const parsed = parseQuota("plugin", json);
      return parsed.windows.length ? parsed : null;
    }
    if (provider === "gemini" || provider === "antigravity") {
      // Google Cloud Code quota summary; CLIProxyAPI substitutes the stored OAuth token for $TOKEN$.
      let last = 0;
      for (const endpoint of ["https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary", "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"]) {
        const { code, json } = await this.apiCall(authIndex, "POST", endpoint, { ...base, "Content-Type": "application/json" }, revision, "{}").catch(() => ({ code: 0, json: null }));
        last = code;
        if (code >= 200 && code < 300 && json) { const parsed = parseQuota(provider, json); return parsed.windows.length ? parsed : null; }
      }
      throw new Error(`Quota request returned HTTP ${last}.`);
    }
    let url: string; let header: Record<string, string> = base;
    switch (provider) {
      case "claude": url = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1"; header = { ...base, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.1.321 (external, cli)" }; break;
      case "codex": url = "https://chatgpt.com/backend-api/wham/usage"; header = { ...base, "User-Agent": "codex-tui", ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}) }; break;
      case "copilot": url = "https://api.github.com/copilot_internal/user"; header = { ...base, "User-Agent": "copilot/1.0.117" }; break;
      case "kimi": url = "https://api.kimi.com/coding/v1/usages"; header = { ...base, "X-Msh-Platform": "paseo-poolbar" }; break;
      case "zcode": url = "https://api.z.ai/api/monitor/usage/quota/limit"; header = { Authorization: "$TOKEN$", Accept: "application/json" }; break;
      default: return null;
    }
    const usage = this.apiGet(authIndex, url, header, revision);
    const extra = provider === "claude"
      ? this.apiGet(authIndex, "https://api.anthropic.com/api/oauth/profile", header, revision).catch(() => null)
      : provider === "codex"
        ? this.apiGet(authIndex, "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", { ...header, "OpenAI-Beta": "codex-1", Originator: "Codex Desktop" }, revision).catch(() => null)
        : Promise.resolve(null);
    const json = await usage;
    const more = await extra;
    if (more) json[provider === "claude" ? "claude_profile" : "rate_limit_reset_credits"] = more;
    const parsed = parseQuota(provider, json);
    return parsed.windows.length ? parsed : null;
  }

  async load(refresh: boolean, period: Period = "7d"): Promise<{ source: PoolSource; accounts: PoolAccount[] }> {
    const name = "CLIProxyAPI";
    const base = { id: "cpa", kind: "cpa" as const, name, url: this.url, version: this.version, accountCount: 0 };
    if (!this.url) return { source: { ...base, state: "disabled", detail: null }, accounts: [] };
    try {
      if (!(await this.ensureAuth())) {
        return { source: { ...base, state: "sign-in", detail: this.lastLoginError ?? "Sign in with the CLIProxyAPI management password." }, accounts: [] };
      }
      const target = await this.target();
      const revision = target.remote ? target.revision : null;
      const credentials = await this.management("/credentials", revision);
      const files = (Array.isArray(credentials.files) ? credentials.files : []).filter(isObj).filter((f) => {
        const fname = String(f.name ?? "").toLowerCase();
        const source = String(f.source ?? "").toLowerCase();
        const kinds = ["account_type", "auth_kind", "authKind"].map((k) => String(f[k] ?? "").toLowerCase().replace(/[_-]/g, ""));
        return fname.endsWith(".json") && (source === "" || source === "file") && f.runtime_only !== true && f.runtimeOnly !== true && !kinds.includes("apikey");
      });
      const accounts: PoolAccount[] = files.map((file, index) => this.account(file, index));
      await this.loadCache();
      const statsKey = `${target.revision}|${period}`;
      this.startStats(statsKey, target.revision, period);
      const now = Date.now();
      const byId = new Map(files.map((f, i) => [accounts[i].id, f]));
      const due = (a: PoolAccount) => a.status !== "paused" && (this.failures.get(a.id)?.until ?? 0) <= now
        && (!this.quotas.has(a.id) || now - this.quotas.get(a.id)!.at >= (refresh ? 30_000 : QUOTA_TTL_MS));
      const probe = async (account: PoolAccount): Promise<"ok" | "limited" | "failed"> => {
        const file = byId.get(account.id)!;
        const authIndex = String(file.auth_index ?? file.authIndex ?? "");
        if (!authIndex) return "failed";
        try {
          const quota = await this.fetchQuota(account.provider, str(file.account_id ?? file.accountId ?? file.chatgpt_account_id),
            authIndex, str(file.quota_plugin ?? file.quotaPlugin), revision);
          if (quota) {
            const { windows, plan, resetCredits, creditBalance, resetOptions, balanceLabel } = quota;
            this.quotas.set(account.id, { at: Date.now(), account: { windows, plan, resetCredits, creditBalance, balanceLabel }, options: resetOptions });
            this.failures.delete(account.id);
          }
          return "ok";
        } catch (error) {
          const message = error instanceof Error ? error.message : "Quota request failed.";
          const limited = /HTTP 429/.test(message);
          this.failures.set(account.id, { until: Date.now() + (limited ? BACKOFF_MS : QUOTA_TTL_MS), message: limited ? "Provider rate-limited the usage check; retrying later." : message });
          return limited ? "limited" : "failed";
        }
      };
      const others = accounts.filter((a) => a.provider !== "claude" && due(a));
      for (let offset = 0; offset < others.length; offset += QUOTA_BATCH) await Promise.all(others.slice(offset, offset + QUOTA_BATCH).map(probe));
      // Claude probes run one at a time and stop at the first 429 for every account on this server.
      if (now >= this.claudeBackoffUntil) {
        const claude = accounts.filter((a) => a.provider === "claude" && due(a));
        for (const [index, account] of claude.entries()) {
          if (index > 0) await this.sleep(CLAUDE_SPACING_MS);
          if (await probe(account) === "limited") { this.claudeBackoffUntil = Date.now() + CLAUDE_BACKOFF_MS; break; }
        }
      }
      this.saveCache();
      if (this.statsInFlight && this.stats?.key !== statsKey) await Promise.race([this.statsInFlight, this.sleep(STATS_WAIT_MS)]);
      const stats = this.stats?.key === statsKey ? this.stats : null;
      for (const account of accounts) {
        const file = byId.get(account.id)!;
        const cached = this.quotas.get(account.id);
        const q = cached?.account;
        // Headers captured from proxied traffic: fresher than a stale probe, and free when probes are rate-limited.
        const embedded = account.provider === "claude" ? parseEmbeddedQuota(file) : [];
        const failure = this.failures.get(account.id);
        if (q) {
          account.windows = q.windows; account.plan = q.plan ?? account.plan; account.resetCredits = q.resetCredits;
          account.creditBalance = q.creditBalance; account.balanceLabel = q.balanceLabel;
        }
        if (embedded.length && (!q || failure)) {
          const merged = new Map((q?.windows ?? []).map((w) => [w.label, w]));
          for (const w of embedded) merged.set(w.label, w);
          account.windows = [...merged.values()];
        }
        if (cached?.options.length) account.resetOptions = publicResetOptions(cached.options);
        if (failure && account.status === "ok") account.statusDetail = q || embedded.length ? `Showing last known quota. ${failure.message}` : failure.message;
        const authIndex = String(file.auth_index ?? file.authIndex ?? "");
        account.usage = stats?.byAuth.get(authIndex) ?? null;
      }
      for (const key of [...this.quotas.keys()]) if (!accounts.some((a) => a.id === key)) this.quotas.delete(key);
      return { source: { ...base, state: "ok", detail: target.remote ? "Remote CPA" : null, accountCount: accounts.length, overview: stats?.overview ?? null }, accounts };
    } catch (error) {
      this.connection = null;
      const auth = error instanceof ApiError && error.kind === "auth";
      if (auth) this.need().clearSession();
      return { source: { ...base, state: auth ? "sign-in" : error instanceof ApiError && error.kind === "network" ? "offline" : "error",
        detail: error instanceof Error ? error.message : "Could not load CLIProxyAPI." }, accounts: [] };
    }
  }

  private account(file: Json, index: number): PoolAccount {
    const fileName = str(file.name) ?? `account-${index}`;
    const provider = normalizeProvider(String(file.provider ?? file.type ?? "unknown"));
    const email = str(file.email), label = str(file.label);
    const disabled = file.disabled === true;
    const status = String(file.status ?? "").toLowerCase();
    const message = readableMessage(str(file.status_message ?? file.statusMessage));
    const cooldowns = file.model_cooldowns ?? file.modelCooldowns;
    const cooling = !disabled && ((isObj(cooldowns) && Object.keys(cooldowns).length > 0) || status === "cooling" || status === "cooldown");
    const reauth = !disabled && (status === "reauth" || status === "expired" || /re-?auth|invalid_grant/i.test(message ?? ""));
    const bad = file.unavailable === true || status === "error" || status === "unavailable";
    const state: PoolStatus = disabled ? "paused" : reauth ? "reauth" : cooling ? "cooling" : bad ? "error" : "ok";
    const authIndex = file.auth_index ?? file.authIndex;
    const plan = str(file.plan_type ?? file.planType ?? file.chatgpt_plan_type ?? file.plan);
    return {
      id: `cpa:${authIndex ?? fileName}`, source: "cpa", sourceName: "CLIProxyAPI", provider,
      name: email ?? label ?? fileName, subtitle: str(file.note ?? file.remark) ?? fileName, plan,
      status: state, statusDetail: message, windows: [], resetCredits: null, ref: fileName, canPause: true,
    };
  }

  async action(accountId: string, action: "pause" | "resume" | "reset-cooldown"): Promise<string> {
    if (!(await this.ensureAuth())) throw new Error("Sign in to CLIProxyAPI first.");
    const target = await this.target();
    const revision = target.remote ? target.revision : null;
    const credentials = await this.management("/credentials", revision);
    const file = (Array.isArray(credentials.files) ? credentials.files : []).filter(isObj).find((f) => String(f.name) === accountId);
    if (!file) throw new Error("The credential is no longer on the server.");
    const authIndex = String(file.auth_index ?? file.authIndex ?? "");
    if (action === "reset-cooldown") {
      if (!authIndex) throw new Error("This credential has no auth index.");
      await this.management("/routing/cooldown/reset", revision, "POST", { auth_index: authIndex });
      return "Cooldown reset.";
    }
    const body: Json = { name: accountId, disabled: action === "pause" };
    if (authIndex) body.auth_index = authIndex;
    await this.management("/credentials/status", revision, "PATCH", body);
    this.quotas.delete(`cpa:${authIndex || accountId}`);
    return action === "pause" ? "Account paused." : "Account resumed.";
  }

  /** Usage statistics take 5-15 s on the server, so they refresh in the background and are cached per period. */
  private startStats(key: string, revision: number, period: Period): void {
    if (this.statsInFlight) return;
    if (this.stats?.key === key && Date.now() - this.stats.at < STATS_TTL_MS) return;
    if (Date.now() - this.statsFailedAt < STATS_RETRY_MS) return;
    const end = Date.now();
    const args = { targetRevision: revision, query: { startMs: end - PERIOD_SECONDS[period] * 1000, endMs: end,
      bucket: period === "30d" ? "day" : "hour", timezoneOffsetMinutes: new Date(end).getTimezoneOffset() } };
    const url = this.url;
    this.statsInFlight = (async () => {
      const [upstream, overview] = await Promise.all([
        this.rpc("get_usage_analysis", args, STATS_TIMEOUT_MS).catch(() => null),
        this.rpc("get_usage_overview", args, STATS_TIMEOUT_MS).catch(() => null),
      ]);
      if (url !== this.url) return;
      if (upstream === null && overview === null) { this.statsFailedAt = Date.now(); return; }
      this.stats = { key, at: Date.now(), byAuth: parseUsageAnalysis(upstream), overview: parseUsageOverview(overview) };
    })().finally(() => { this.statsInFlight = null; });
  }

  /** Quotas survive a plugin reload so a restart does not re-probe every account and trip provider rate limits. */
  private async loadCache(): Promise<void> {
    if (this.cacheLoaded || !this.cachePath) return;
    this.cacheLoaded = true;
    try {
      const raw = JSON.parse(await readFile(this.cachePath, "utf8")) as { url?: string; entries?: Record<string, Quota> };
      if (raw.url !== this.url || !isObj(raw.entries)) return;
      for (const [id, entry] of Object.entries(raw.entries)) {
        if (!this.quotas.has(id) && typeof entry?.at === "number" && Date.now() - entry.at < CACHE_MAX_AGE_MS && Array.isArray(entry.account?.windows)) {
          this.quotas.set(id, { at: entry.at, account: entry.account, options: Array.isArray(entry.options) ? entry.options : [] });
        }
      }
    } catch { /* no cache yet */ }
  }

  private saveCache(): void {
    const path = this.cachePath;
    if (!path || !this.url) return;
    const body = JSON.stringify({ url: this.url, entries: Object.fromEntries(this.quotas) });
    this.cacheWrite = this.cacheWrite.then(async () => {
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, body, { mode: 0o600 });
        await rename(tmp, path);
      } catch { /* the cache is an optimization */ }
    });
  }

  /** Spends one provider reset credit on a credential. Confirmation happens in the UI; the request id makes retries idempotent. */
  async reset(accountRef: string, optionId: string, requestId: string): Promise<string> {
    if (this.resetting.has(accountRef)) throw new Error("Another request for this account is still running.");
    this.resetting.add(accountRef);
    try {
      if (!(await this.ensureAuth())) throw new Error("Sign in to CLIProxyAPI first.");
      const target = await this.target();
      const revision = target.remote ? target.revision : null;
      const credentials = await this.management("/credentials", revision);
      const file = (Array.isArray(credentials.files) ? credentials.files : []).filter(isObj).find((f) => String(f.name) === accountRef);
      if (!file) throw new Error("The credential is no longer on the server.");
      const authIndex = String(file.auth_index ?? file.authIndex ?? "");
      if (!authIndex) throw new Error("This credential has no auth index.");
      if (file.disabled === true) throw new Error("Resume this account before using a reset.");
      const key = `cpa:${authIndex}`;
      const option = this.quotas.get(key)?.options.find((o) => o.id === optionId);
      if (!option) throw new Error("This reset is no longer available. Refresh and try again.");

      let summary: string;
      if (option.kind === "claude") {
        const header = { Authorization: "Bearer $TOKEN$", Accept: "application/json", "Content-Type": "application/json",
          "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.1.321 (external, cli)" };
        let org = option.orgId ?? null;
        if (!org) {
          const profile = await this.apiGet(authIndex, "https://api.anthropic.com/api/oauth/profile", header, revision);
          const uuid = isObj(profile.organization) ? str(profile.organization.uuid) : null;
          org = uuid ? uuid.toLowerCase() : null;
        }
        if (!org || !/^[0-9a-f-]{8,64}$/.test(org)) throw new Error("The Claude organization could not be determined.");
        const { code, json } = await this.apiCall(authIndex, "POST", `https://api.anthropic.com/api/organizations/${org}/reset_rate_limits`, header, revision,
          JSON.stringify({ program: "cedar_ember", grant_id: option.grantId, request_id: requestId }), 25_000);
        if (code === 429) throw new Error("Anthropic rate-limited the request. Try again later.");
        if (code === 401 || code === 403) throw new Error("Anthropic rejected the login for this credential.");
        if (code < 200 || code >= 300) throw new Error(`The reset failed (HTTP ${code}).`);
        const result = String(json?.result ?? "").toLowerCase();
        if (result === "reset") summary = `${option.title} applied.`;
        else if (result === "already_used") summary = "This reset was already redeemed.";
        else throw new Error(`The reset returned "${result || "unknown"}".`);
      } else {
        const accountId = str(file.account_id ?? file.accountId ?? file.chatgpt_account_id);
        const header: Record<string, string> = { Authorization: "Bearer $TOKEN$", Accept: "application/json", "Content-Type": "application/json", "User-Agent": "codex-tui",
          "OpenAI-Beta": "codex-1", Originator: "Codex Desktop", ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}) };
        // Re-read the credit list so the earliest-expiring credit is the one spent.
        const fresh = await this.apiGet(authIndex, "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", header, revision).catch(() => null);
        const creditId = (fresh ? parseCodexReset(fresh)?.creditId : null) ?? option.creditId ?? null;
        const { code, json } = await this.apiCall(authIndex, "POST", "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume", header, revision,
          JSON.stringify({ redeem_request_id: requestId, ...(creditId ? { credit_id: creditId } : {}) }), 25_000);
        if (code < 200 || code >= 300) throw new Error(`The reset failed (HTTP ${code}).`);
        const windows = num(json?.windows_reset ?? json?.windowsReset);
        summary = windows === null ? "Codex reset credit used." : `Reset ${windows} quota window${windows === 1 ? "" : "s"}.`;
      }
      this.quotas.delete(key);
      try { await this.management("/routing/cooldown/reset", revision, "POST", { auth_index: authIndex }); } catch { /* the credential may not be cooling */ }
      return summary;
    } finally { this.resetting.delete(accountRef); }
  }
}
