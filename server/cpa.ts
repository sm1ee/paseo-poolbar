import { z } from "zod";
import { ApiError, LBClient, normalizeServerUrl } from "./api";
import { credentialStore, type CredentialStore } from "./credentials";
import { normalizeProvider, num, parseQuota, parseCodexReset, publicResetOptions, type ParsedQuota, type PoolAccount, type PoolSource, type PoolStatus, type ResetOption } from "../shared/pool";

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

const QUOTA_BATCH = 4;
const QUOTA_TTL_MS = 5 * 60_000;
const BACKOFF_MS = 10 * 60_000;

interface Quota { at: number; account: Pick<PoolAccount, "windows" | "plan" | "resetCredits" | "creditBalance">; options: ResetOption[] }
interface Failure { until: number; message: string }

export class CpaService {
  private client: LBClient | null = null;
  private url: string | null = null;
  private version: string | null = null;
  private connection: { revision: number; remote: boolean } | null = null;
  private quotas = new Map<string, Quota>();
  private failures = new Map<string, Failure>();
  private resetting = new Set<string>();
  private suppressAutoLogin = false;
  private lastLoginError: string | null = null;
  hasSavedLogin = false;

  constructor(private readonly credentials: CredentialStore = credentialStore("sh.paseo.poolbar.cpa-login"),
    private readonly createClient = (url: string) => new LBClient(url, fetch, { label: "CLIProxyAPI", headers: { "X-ECPA-Client": "webui" } })) {}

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
  }

  async login(password: string, remember: boolean): Promise<{ ok: boolean; error: string | null }> {
    const client = this.need();
    client.clearSession(); this.connection = null;
    try {
      const status = await client.request("/api/auth/status", authStatusSchema);
      this.version = status.version ?? client.version;
      if (status.authRequired !== false) {
        const result = await client.request("/api/auth/login", loginSchema, { password, remember: true });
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
    const result = await client.request("/api/auth/login", loginSchema, { password: stored.password, remember: true }).catch(() => null);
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

  async load(refresh: boolean): Promise<{ source: PoolSource; accounts: PoolAccount[] }> {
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
      const now = Date.now();
      const need = accounts.filter((a) => a.status !== "paused" && a.ref && (this.failures.get(a.id)?.until ?? 0) <= now && (!this.quotas.has(a.id) || now - this.quotas.get(a.id)!.at >= (refresh ? 30_000 : QUOTA_TTL_MS)));
      const byRef = new Map(files.map((f, i) => [accounts[i].id, f]));
      for (let offset = 0; offset < need.length; offset += QUOTA_BATCH) {
        await Promise.all(need.slice(offset, offset + QUOTA_BATCH).map(async (account) => {
          const file = byRef.get(account.id)!;
          const authIndex = String(file.auth_index ?? file.authIndex ?? "");
          if (!authIndex) return;
          try {
            const quota = await this.fetchQuota(account.provider, str(file.account_id ?? file.accountId ?? file.chatgpt_account_id),
              authIndex, str(file.quota_plugin ?? file.quotaPlugin), revision);
            if (quota) {
              const { windows, plan, resetCredits, creditBalance, resetOptions } = quota;
              this.quotas.set(account.id, { at: Date.now(), account: { windows, plan, resetCredits, creditBalance }, options: resetOptions });
              this.failures.delete(account.id);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : "Quota request failed.";
            const limited = /HTTP 429/.test(message);
            this.failures.set(account.id, { until: Date.now() + (limited ? BACKOFF_MS : QUOTA_TTL_MS), message: limited ? "Provider rate-limited the usage check; retrying later." : message });
          }
        }));
      }
      for (const account of accounts) {
        const cached = this.quotas.get(account.id);
        const q = cached?.account;
        if (q) { account.windows = q.windows; account.plan = q.plan ?? account.plan; account.resetCredits = q.resetCredits; account.creditBalance = q.creditBalance; }
        if (cached?.options.length) account.resetOptions = publicResetOptions(cached.options);
        const failure = this.failures.get(account.id);
        if (failure && account.status === "ok") account.statusDetail = q ? `Showing last known quota. ${failure.message}` : failure.message;
      }
      for (const key of [...this.quotas.keys()]) if (!accounts.some((a) => a.id === key)) this.quotas.delete(key);
      return { source: { ...base, state: "ok", detail: target.remote ? "Remote CPA" : null, accountCount: accounts.length }, accounts };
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
