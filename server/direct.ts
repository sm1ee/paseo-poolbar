import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseQuota, type PoolAccount, type PoolSource, type PoolStatus } from "../shared/pool";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export interface DirectOptions { codex: boolean; claudeFile: boolean; claudeKeychain: boolean }
interface Token { accessToken: string; accountId: string | null; email: string | null; expiresAt: number | null; plan: string | null }

async function readJson(path: string): Promise<Json | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return isObj(parsed) ? parsed : null;
  } catch { return null; }
}

function jwtClaims(token: string | null): Json | null {
  const part = token?.split(".")[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return isObj(parsed) ? parsed : null;
  } catch { return null; }
}

function claudeKeychain(): Promise<Json | null> {
  return new Promise((resolve) => {
    execFile("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeout: 15_000, maxBuffer: 65_536, encoding: "utf8" }, (error, stdout) => {
        if (error || !stdout) return resolve(null);
        try { const parsed = JSON.parse(stdout.trim()); resolve(isObj(parsed) ? parsed : null); } catch { resolve(null); }
      });
  });
}

async function codexToken(): Promise<Token | null> {
  const root = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const json = await readJson(join(root, "auth.json"));
  const tokens = json && isObj(json.tokens) ? json.tokens : null;
  const access = str(tokens?.access_token);
  if (!access) return null;
  const claims = jwtClaims(access) ?? {};
  const idClaims = jwtClaims(str(tokens?.id_token)) ?? {};
  const authClaims = isObj(claims["https://api.openai.com/auth"]) ? claims["https://api.openai.com/auth"] as Json : {};
  const profile = isObj(claims["https://api.openai.com/profile"]) ? claims["https://api.openai.com/profile"] as Json : {};
  return {
    accessToken: access,
    accountId: str(tokens?.account_id) ?? str(authClaims.chatgpt_account_id),
    email: str(idClaims.email) ?? str(profile.email),
    expiresAt: typeof claims.exp === "number" ? claims.exp * 1000 : null,
    plan: str(authClaims.chatgpt_plan_type),
  };
}

function claudeFrom(json: Json | null): Token | null {
  const oauth = json && (isObj(json.claudeAiOauth) ? json.claudeAiOauth : json);
  const access = str(oauth?.accessToken ?? oauth?.access_token);
  if (!oauth || !access) return null;
  const expires = oauth.expiresAt ?? oauth.expires_at;
  return { accessToken: access, accountId: null, email: null, expiresAt: typeof expires === "number" ? (expires > 1e12 ? expires : expires * 1000) : null,
    plan: str(oauth.subscriptionType) };
}

async function getJson(url: string, headers: Record<string, string>): Promise<{ status: number; json: Json | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: controller.signal, redirect: "manual" });
    const text = await response.text();
    let json: Json | null = null;
    try { const parsed = JSON.parse(text); json = isObj(parsed) ? parsed : null; } catch { /* non-JSON body */ }
    return { status: response.status, json };
  } finally { clearTimeout(timer); }
}

const titleCase = (value: string | null) => value ? value.charAt(0).toUpperCase() + value.slice(1) : null;

export class DirectService {
  async load(options: DirectOptions): Promise<{ source: PoolSource; accounts: PoolAccount[] }> {
    const base = { id: "direct", kind: "direct" as const, name: "Paseo host", url: null, version: null };
    if (!options.codex && !options.claudeFile && !options.claudeKeychain) {
      return { source: { ...base, state: "disabled", detail: null, accountCount: 0 }, accounts: [] };
    }
    const results = await Promise.all([
      options.codex ? this.codex() : null,
      options.claudeFile || options.claudeKeychain ? this.claude(options) : null,
    ]);
    const accounts = results.filter((a): a is PoolAccount => a !== null);
    return { source: { ...base, state: "ok", detail: accounts.length ? null : "No local CLI login was found.", accountCount: accounts.length }, accounts };
  }

  private fail(id: string, provider: string, name: string, status: PoolStatus, detail: string, plan: string | null = null): PoolAccount {
    return { id, source: "direct", sourceName: "Paseo host", provider, name, subtitle: "Local CLI login", plan, status, statusDetail: detail,
      windows: [], resetCredits: null, ref: null, canPause: false };
  }

  private async codex(): Promise<PoolAccount | null> {
    const token = await codexToken();
    if (!token) return null;
    const id = "direct:codex";
    const name = token.email ?? "Codex CLI";
    const plan = titleCase(token.plan);
    if (token.expiresAt !== null && token.expiresAt <= Date.now()) {
      return this.fail(id, "codex", name, "reauth", "The Codex CLI token expired. Run the Codex CLI once to refresh it.", plan);
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${token.accessToken}`, "User-Agent": "codex-tui", ...(token.accountId ? { "ChatGPT-Account-Id": token.accountId } : {}) };
    try {
      const [usage, credits] = await Promise.all([
        getJson("https://chatgpt.com/backend-api/wham/usage", headers),
        getJson("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", { ...headers, "OpenAI-Beta": "codex-1", Originator: "Codex Desktop" }).catch(() => null),
      ]);
      if (usage.status === 401 || usage.status === 403) return this.fail(id, "codex", name, "reauth", "The Codex CLI login was rejected. Run the Codex CLI to sign in again.", plan);
      if (usage.status < 200 || usage.status >= 300 || !usage.json) return this.fail(id, "codex", name, "error", `Codex usage returned HTTP ${usage.status}.`, plan);
      if (credits?.json) usage.json.rate_limit_reset_credits = credits.json;
      const parsed = parseQuota("codex", usage.json);
      return { id, source: "direct", sourceName: "Paseo host", provider: "codex", name, subtitle: "Codex CLI", plan: parsed.plan ? titleCase(parsed.plan) : plan,
        status: "ok", statusDetail: null, windows: parsed.windows, resetCredits: parsed.resetCredits, creditBalance: parsed.creditBalance, ref: null, canPause: false };
    } catch { return this.fail(id, "codex", name, "error", "Could not reach OpenAI.", plan); }
  }

  private async claude(options: DirectOptions): Promise<PoolAccount | null> {
    let token = options.claudeFile ? claudeFrom(await readJson(join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), ".credentials.json"))) : null;
    // Reading another app's Keychain item makes macOS ask for permission, so it is opt-in.
    if (!token && options.claudeKeychain && process.platform === "darwin") token = claudeFrom(await claudeKeychain());
    if (!token) return null;
    const id = "direct:claude";
    const plan = titleCase(token.plan);
    if (token.expiresAt !== null && token.expiresAt <= Date.now()) {
      return this.fail(id, "claude", "Claude Code", "reauth", "The Claude Code token expired. Run Claude Code once to refresh it.", plan);
    }
    const headers = { Authorization: `Bearer ${token.accessToken}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.1.321 (external, cli)" };
    try {
      const [usage, profile] = await Promise.all([
        getJson("https://api.anthropic.com/api/oauth/usage?cedar_ember=1", headers),
        getJson("https://api.anthropic.com/api/oauth/profile", headers).catch(() => null),
      ]);
      const email = profile?.json && isObj(profile.json.account) ? str(profile.json.account.email) : null;
      const name = email ?? "Claude Code";
      if (usage.status === 401 || usage.status === 403) return this.fail(id, "claude", name, "reauth", "The Claude Code login was rejected. Run Claude Code to sign in again.", plan);
      if (usage.status < 200 || usage.status >= 300 || !usage.json) return this.fail(id, "claude", name, "error", `Claude usage returned HTTP ${usage.status}.`, plan);
      if (profile?.json) usage.json.claude_profile = profile.json;
      const parsed = parseQuota("claude", usage.json);
      return { id, source: "direct", sourceName: "Paseo host", provider: "claude", name, subtitle: "Claude Code", plan: parsed.plan ?? plan,
        status: "ok", statusDetail: null, windows: parsed.windows, resetCredits: null, ref: null, canPause: false };
    } catch { return this.fail(id, "claude", "Claude Code", "error", "Could not reach Anthropic.", plan); }
  }
}
