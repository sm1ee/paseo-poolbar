import { describe, expect, it } from "vitest";
import { paceText, parseEmbeddedQuota, parseQuota } from "./pool";
import { parseUsageAnalysis, parseUsageOverview } from "../server/cpa";

const now = Date.parse("2026-12-08T12:00:00Z");
const hours = (h: number) => new Date(now + h * 3_600_000).toISOString();

describe("paceText", () => {
  it("projects exhaustion before the reset", () => {
    // 5h window, 1h elapsed, 50% used → the other half lasts 1h, before the reset in 4h.
    expect(paceText({ remaining: 50, resetsAt: hours(4), minutes: 300 }, now)).toBe("Runs out in 1h 0m");
  });
  it("reports reserve when usage is below the linear pace", () => {
    expect(paceText({ remaining: 90, resetsAt: hours(2.5), minutes: 300 }, now)).toBe("80% in reserve");
  });
  it("stays quiet without enough elapsed time or reset info", () => {
    expect(paceText({ remaining: 90, resetsAt: hours(4.99), minutes: 300 }, now)).toBeNull();
    expect(paceText({ remaining: 50, resetsAt: null, minutes: 300 }, now)).toBeNull();
  });
  it("labels empty and unused windows", () => {
    expect(paceText({ remaining: 0, resetsAt: hours(2), minutes: 300 }, now)).toBe("Empty until reset");
    expect(paceText({ remaining: 100, resetsAt: hours(2), minutes: 300 }, now)).toBe("Unused");
  });
});

describe("parseEmbeddedQuota", () => {
  it("reads Anthropic unified rate-limit headers captured by CLIProxyAPI", () => {
    const reset5h = Math.floor((now + 3_600_000) / 1000), reset7d = Math.floor((now + 86_400_000) / 1000);
    const windows = parseEmbeddedQuota({
      quota: { observed_at: new Date(now - 60_000).toISOString(), signals: {
        "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-5h-reset": String(reset5h),
        "anthropic-ratelimit-unified-7d-utilization": "0.6", "anthropic-ratelimit-unified-7d-reset": String(reset7d),
      } },
    }, now);
    const byLabel = Object.fromEntries(windows.map((w) => [w.label, w]));
    expect(byLabel["5h"].remaining).toBeCloseTo(75);
    expect(byLabel.Weekly.remaining).toBeCloseTo(40);
  });
  it("returns nothing when no signals were observed", () => {
    expect(parseEmbeddedQuota({}, now)).toEqual([]);
  });
});

describe("Codex spend control", () => {
  it("adds a monthly window and a spend label", () => {
    const parsed = parseQuota("codex", {
      plan_type: "business",
      spend_control: { individual_limit: { remaining_percent: 30, reset_at: "2027-01-01T00:00:00Z", used: 700, limit: 1000, unit: "credit" } },
    }, now);
    const monthly = parsed.windows.find((w) => w.label === "Monthly");
    expect(monthly?.remaining).toBe(30);
    expect(monthly?.minutes).toBe(31 * 24 * 60);
    expect(parsed.balanceLabel).toBe("700 / 1,000 credits");
  });
});

describe("CPA usage statistics", () => {
  it("maps per-auth upstream rows", () => {
    const map = parseUsageAnalysis({ upstreams: [{ key: "auth:7", requests: 12, failures: 1, tokens: 3400 }, { key: "model:x", requests: 3 }] });
    expect(map.get("7")).toEqual({ requests: 12, failures: 1, tokens: 3400 });
    expect(map.size).toBe(1);
  });
  it("maps overview totals and timeline", () => {
    const overview = parseUsageOverview({ totalRequests: 20, totalTokens: 5000, failureCount: 2, estimatedCost: 1.5,
      timeline: [{ hour: "2026-12-08-10-00", tokens: 100 }, { timestamp: "2026-12-08T11:00:00Z", tokens: 200 }] });
    expect(overview).toMatchObject({ requests: 20, tokens: 5000, failures: 2, cost: 1.5 });
    expect(overview?.timeline.map((p) => p.v)).toEqual([100, 200]);
    expect(parseUsageOverview({})).toBeNull();
  });
});
