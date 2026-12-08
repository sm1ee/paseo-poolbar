import type { PluginSettings } from "@getpaseo/plugin/server";
import { preferences, type Account, type Snapshot } from "../shared/contracts";
import { accountName, accountWindows } from "../shared/quota";
import { dedupeAccounts, type PoolAccount, type PoolSnapshot, type PoolSource, type PoolStatus } from "../shared/pool";
import { StatusMonitor } from "./status";
import { CpaService } from "./cpa";
import { DirectService } from "./direct";
import type { LBService } from "./service";

type Settings = PluginSettings<typeof preferences.schema>;

const lbStatus = (status: string): PoolStatus =>
  status === "active" ? "ok" : status === "paused" ? "paused" : status === "rate_limited" || status === "quota_exceeded" ? "limited"
    : status === "reauth_required" ? "reauth" : "error";

function fromCodexLb(account: Account, index: number, serverUrl: string): PoolAccount {
  return {
    id: `codex-lb:${serverUrl}:${account.accountId}`, source: "codex-lb", sourceName: "codex-lb", provider: "codex",
    name: accountName(account, false, index), subtitle: account.alias, plan: account.planType === "unknown" ? null : account.planType,
    status: lbStatus(account.status), statusDetail: account.status === "active" ? null : account.status.replace(/_/g, " "),
    windows: accountWindows(account).filter((w) => w.remaining !== null || w.resetsAt !== null)
      .map((w) => ({ label: w.label, remaining: w.remaining, resetsAt: w.resetsAt, minutes: w.minutes })),
    resetCredits: account.resetCreditsKnown ? account.availableResetCredits : null,
    ref: account.accountId, canPause: false,
  };
}

export class PoolService {
  private readonly cpa = new CpaService();
  private readonly direct = new DirectService();
  private readonly status = new StatusMonitor();
  private value: PoolSnapshot | null = null;
  private pending: Promise<PoolSnapshot> | null = null;
  private stopped = false;

  constructor(private readonly settings: Settings, private readonly lb: LBService) {}

  async snapshot(refresh = false): Promise<PoolSnapshot> {
    if (this.stopped) throw new Error("The plugin has stopped.");
    const read = await this.settings.read();
    if (read.status !== "ready") throw new Error("Settings could not be read. Open PoolBar settings to fix them.");
    const age = this.value ? Date.now() - Date.parse(this.value.fetchedAt) : Infinity;
    if (this.pending) return this.pending;
    if (!refresh && age < Math.min(read.values.refreshSeconds, 30) * 1000) return this.value!;
    const run = this.collect(read.values, refresh).finally(() => { this.pending = null; });
    this.pending = run;
    return run;
  }

  private async collect(values: typeof preferences.schema._output, refresh: boolean): Promise<PoolSnapshot> {
    let cpaUrl: string | null = null;
    let cpaConfigError: string | null = null;
    try { cpaUrl = this.cpa.configure(values.cpaUrl); } catch (error) { cpaConfigError = error instanceof Error ? error.message : "Invalid CLIProxyAPI URL."; }

    const [lb, cpa, direct] = await Promise.all([
      values.codexLbEnabled ? this.lb.snapshot(refresh).catch((error: unknown): Error => error instanceof Error ? error : new Error("codex-lb is unavailable.")) : null,
      cpaConfigError ? null : this.cpa.load(refresh, values.timeframe),
      this.direct.load({ codex: values.directCodex, claudeFile: values.directClaudeFile, claudeKeychain: values.directClaudeKeychain }),
    ]);

    const sources: PoolSource[] = [];
    const accounts: PoolAccount[] = [];

    if (!values.codexLbEnabled) sources.push({ id: "codex-lb", kind: "codex-lb", name: "codex-lb", state: "disabled", detail: null, version: null, url: null, accountCount: 0 });
    else if (lb instanceof Error || !lb) sources.push({ id: "codex-lb", kind: "codex-lb", name: "codex-lb", state: "error", detail: lb instanceof Error ? lb.message : "codex-lb is unavailable.", version: null, url: values.serverUrl, accountCount: 0 });
    else {
      const snapshot: Snapshot = lb;
      const list = snapshot.overview?.accounts ?? [];
      const mapped = list.map((a, i) => fromCodexLb(a, i, snapshot.serverUrl));
      accounts.push(...mapped);
      sources.push({
        id: "codex-lb", kind: "codex-lb", name: "codex-lb", url: snapshot.serverUrl, version: snapshot.serverVersion, accountCount: mapped.length,
        state: snapshot.state === "connected" ? "ok" : snapshot.state === "sign-in" || snapshot.state === "totp" ? "sign-in" : snapshot.state === "offline" ? "offline" : "error",
        detail: snapshot.state === "connected" ? null : snapshot.error ?? (snapshot.state === "totp" ? "Authentication code required." : "Sign in to codex-lb."),
      });
    }

    if (cpaConfigError) sources.push({ id: "cpa", kind: "cpa", name: "CLIProxyAPI", state: "error", detail: cpaConfigError, version: null, url: values.cpaUrl, accountCount: 0 });
    else if (cpa) { sources.push(cpa.source); accounts.push(...cpa.accounts); }

    sources.push(direct.source);
    accounts.push(...direct.accounts);

    const unique = dedupeAccounts(accounts);
    const incidents = await this.status.incidents(new Set(unique.map((a) => a.provider)));
    this.value = { fetchedAt: new Date().toISOString(), incidents, sources, accounts: unique };
    return this.value;
  }

  async cpaLogin(password: string, remember: boolean) {
    await this.configureCpa();
    const result = await this.cpa.login(password, remember);
    return { ...result, snapshot: await this.snapshot(true) };
  }

  async cpaForget(): Promise<PoolSnapshot> {
    await this.configureCpa();
    await this.cpa.forgetLogin();
    return this.snapshot(true);
  }

  async cpaAction(accountId: string, action: "pause" | "resume" | "reset-cooldown") {
    await this.configureCpa();
    try {
      const message = await this.cpa.action(accountId, action);
      return { ok: true, message, snapshot: await this.snapshot(true) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "The request failed.", snapshot: await this.snapshot(true) };
    }
  }

  async cpaReset(accountId: string, optionId: string, requestId: string) {
    await this.configureCpa();
    try {
      const message = await this.cpa.reset(accountId, optionId, requestId);
      return { ok: true, message, snapshot: await this.snapshot(true) };
    } catch (error) {
      return { ok: false, message: `${error instanceof Error ? error.message : "The reset failed."} If the result is uncertain, retry: the same request id is reused.`, snapshot: await this.snapshot(true) };
    }
  }

  get canSaveCpaLogin(): boolean { return this.cpa.canSaveLogin; }

  private async configureCpa(): Promise<void> {
    const read = await this.settings.read();
    if (read.status !== "ready") throw new Error("Settings could not be read.");
    this.cpa.configure(read.values.cpaUrl);
  }

  stop(): void { this.stopped = true; this.cpa.stop(); this.value = null; }
}
