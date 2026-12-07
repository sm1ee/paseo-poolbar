import type { PoolIncident } from "../shared/pool";

const PAGES: { provider: string; name: string; api: string; page: string }[] = [
  { provider: "claude", name: "Claude", api: "https://status.claude.com/api/v2/summary.json", page: "https://status.claude.com" },
  { provider: "codex", name: "OpenAI", api: "https://status.openai.com/api/v2/summary.json", page: "https://status.openai.com" },
  { provider: "copilot", name: "GitHub", api: "https://www.githubstatus.com/api/v2/summary.json", page: "https://www.githubstatus.com" },
];
const TTL_MS = 5 * 60_000;

/** Public Statuspage summaries; failures are ignored so a status page outage never hides quota. */
export class StatusMonitor {
  private cache: { at: number; incidents: PoolIncident[] } | null = null;

  async incidents(providers: Set<string>): Promise<PoolIncident[]> {
    if (!this.cache || Date.now() - this.cache.at > TTL_MS) {
      const lists = await Promise.all(PAGES.map((p) => this.fetchPage(p)));
      this.cache = { at: Date.now(), incidents: lists.flat() };
    }
    return this.cache.incidents.filter((i) => providers.has(i.provider));
  }

  private async fetchPage(page: (typeof PAGES)[number]): Promise<PoolIncident[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      const response = await fetch(page.api, { signal: controller.signal, redirect: "follow", headers: { Accept: "application/json" } });
      if (!response.ok) return [];
      const json = (await response.json()) as { incidents?: { name?: unknown; impact?: unknown; shortlink?: unknown; status?: unknown }[] };
      return (json.incidents ?? []).filter((i) => typeof i.name === "string" && i.status !== "resolved" && i.status !== "postmortem").slice(0, 3).map((i) => ({
        provider: page.provider, service: page.name, title: String(i.name).slice(0, 140),
        impact: i.impact === "critical" || i.impact === "major" ? "major" : "minor",
        url: typeof i.shortlink === "string" && i.shortlink.startsWith("https://") ? i.shortlink : page.page,
      }));
    } catch { return []; } finally { clearTimeout(timer); }
  }
}
