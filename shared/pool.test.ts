import { describe, expect, it } from "vitest";
import { lowestWindow, normalizeProvider, parseQuota, toIso } from "./pool";

describe("parseQuota", () => {
  it("reads Claude utilization as remaining percent and the plan from the profile", () => {
    const q = parseQuota("claude", {
      five_hour: { utilization: 40, resets_at: "2026-12-07T10:00:00Z" },
      seven_day: { utilization: 85.5, resets_at: "2026-12-10T00:00:00Z" },
      claude_profile: { account: { has_claude_max: true } },
    });
    expect(q.windows.map((w) => [w.label, w.remaining])).toEqual([["5h", 60], ["Weekly", 14.5]]);
    expect(q.plan).toBe("Max");
  });

  it("reads Codex windows, labels known durations, and counts reset credits", () => {
    const now = Date.parse("2026-12-07T00:00:00Z");
    const q = parseQuota("codex", {
      plan_type: "pro",
      rate_limit: {
        primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_after_seconds: 3600 },
        secondary_window: { used_percent: 90, limit_window_seconds: 604800, reset_at: 1797000000 },
      },
      rate_limit_reset_credits: { available_count: 2 },
    }, now);
    expect(q.windows[0]).toMatchObject({ label: "5h", remaining: 75, minutes: 300, resetsAt: "2026-12-07T01:00:00.000Z" });
    expect(q.windows[1]).toMatchObject({ label: "Weekly", remaining: 10 });
    expect(q.plan).toBe("pro");
    expect(q.resetCredits).toBe(2);
  });

  it("treats a reached limit without a percentage as exhausted", () => {
    const q = parseQuota("codex", { rate_limit: { limit_reached: true, primary_window: { limit_window_seconds: 18000, reset_after_seconds: 60 } } }, 0);
    expect(q.windows[0].remaining).toBe(0);
  });

  it("clamps values and keeps unknown shapes empty", () => {
    expect(parseQuota("claude", { five_hour: { utilization: 140 } }).windows[0].remaining).toBe(0);
    expect(parseQuota("codex", {}).windows).toEqual([]);
    expect(parseQuota("nonsense", { x: 1 }).windows).toEqual([]);
  });

  it("reads Z.ai and Copilot quotas", () => {
    expect(parseQuota("zcode", { data: { limits: [{ unit: 3, percentage: 30 }, { unit: 6, percentage: 10 }] } }).windows.map((w) => [w.label, w.remaining])).toEqual([["5h", 70], ["Weekly", 90]]);
    expect(parseQuota("copilot", { quota_snapshots: { chat: { unlimited: true }, premium_interactions: { percent_remaining: 42 } } }).windows.map((w) => [w.label, w.remaining])).toEqual([["Premium", 42], ["Chat", 100]]);
  });
});

describe("helpers", () => {
  it("normalizes provider names", () => {
    expect(normalizeProvider("ChatGPT")).toBe("codex");
    expect(normalizeProvider("anthropic")).toBe("claude");
    expect(normalizeProvider("")).toBe("unknown");
  });
  it("accepts seconds and milliseconds epochs and ISO strings only", () => {
    expect(toIso(1797000000)).toBe(toIso(1797000000000));
    expect(toIso(5)).toBeNull();
    expect(toIso("nope")).toBeNull();
    expect(toIso("2026-12-07T00:00:00Z")).toBe("2026-12-07T00:00:00.000Z");
  });
  it("picks the lowest known window", () => {
    expect(lowestWindow({ windows: [{ label: "a", remaining: 50, resetsAt: null, minutes: null }, { label: "b", remaining: 20, resetsAt: null, minutes: null }, { label: "c", remaining: null, resetsAt: null, minutes: null }] })?.label).toBe("b");
    expect(lowestWindow({ windows: [] })).toBeNull();
  });
});

describe("headline window", () => {
  it("ignores model-specific windows when core windows exist", () => {
    const w = (label: string, remaining: number) => ({ label, remaining, resetsAt: null, minutes: null });
    expect(lowestWindow({ windows: [w("Weekly", 34), w("Fable / Mythos", 0), w("5h", 80)] })?.label).toBe("Weekly");
    expect(lowestWindow({ windows: [w("Fable / Mythos", 0)] })?.label).toBe("Fable / Mythos");
  });
});

describe("codex credit balance", () => {
  it("reads the string balance and ignores unlimited or empty credits", () => {
    const rate = { rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 100 } } };
    expect(parseQuota("codex", { ...rate, credits: { unlimited: false, balance: "12.5" } }).creditBalance).toBe(12.5);
    expect(parseQuota("codex", { ...rate, credits: { unlimited: false, balance: "0" } }).creditBalance).toBe(0);
    expect(parseQuota("codex", { ...rate, credits: { unlimited: true, balance: "9" } }).creditBalance).toBeNull();
    expect(parseQuota("codex", rate).creditBalance).toBeNull();
  });
});

describe("pooling helpers", () => {
  const acct = (id: string, source: "direct" | "cpa", name: string, remaining: number | null) => ({
    id, source, sourceName: "x", provider: "codex", name, subtitle: null, plan: null, status: "ok" as const, statusDetail: null,
    windows: remaining === null ? [] : [{ label: "Weekly", remaining, resetsAt: null, minutes: null }], resetCredits: null, ref: null, canPause: false,
  });
  it("drops the local login when a pooled source reports the same identity", async () => {
    const { dedupeAccounts } = await import("./pool");
    const out = dedupeAccounts([acct("a", "direct", "Me@x.com", 5), acct("b", "cpa", "me@x.com", 9), acct("c", "direct", "other@x.com", 1)]);
    expect(out.map((a) => a.id)).toEqual(["b", "c"]);
  });
  it("sorts the lowest quota first and unknown last", async () => {
    const { worstFirst } = await import("./pool");
    expect([acct("a", "cpa", "a", null), acct("b", "cpa", "b", 50), acct("c", "cpa", "c", 10)].sort(worstFirst).map((a) => a.id)).toEqual(["c", "b", "a"]);
  });
});

describe("reset options", () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  const grant = (id: string, clears: string[], extra: Record<string, unknown> = {}) => ({ id, resets_left: 1, usable_now: true, use_requires_limit: true, clears, ...extra });

  it("groups usable Claude grants and ranks Full above Weekly", async () => {
    const { parseClaudeResets } = await import("./pool");
    const out = parseClaudeResets({ eligible: true, at_limit: true, grants: [
      grant("w1", ["seven_day"]), grant("f1", ["seven_day", "seven_day_overage_included"]), grant("w2", ["seven_day"], { ends_at: "2026-12-20T00:00:00Z" }),
    ] }, "org-1", now);
    expect(out.map((o) => [o.title, o.count, o.grantId])).toEqual([["Reset Full", 1, "f1"], ["Reset Weekly", 2, "w2"]]);
    expect(out[0].orgId).toBe("org-1");
  });

  it("offers nothing when not at the limit, paused, expired, or cooling down", async () => {
    const { parseClaudeResets } = await import("./pool");
    expect(parseClaudeResets({ eligible: true, at_limit: false, grants: [grant("a", ["seven_day"])] }, null, now)).toEqual([]);
    expect(parseClaudeResets({ eligible: true, at_limit: true, grants: [grant("a", ["seven_day"], { paused: true })] }, null, now)).toEqual([]);
    expect(parseClaudeResets({ eligible: true, at_limit: true, grants: [grant("a", ["seven_day"], { ends_at: "2026-12-01T00:00:00Z" })] }, null, now)).toEqual([]);
    expect(parseClaudeResets({ eligible: true, at_limit: true, cooldown_until: "2026-12-09T00:00:00Z", grants: [grant("a", ["seven_day"])] }, null, now)).toEqual([]);
    expect(parseClaudeResets({ eligible: false, at_limit: true, grants: [grant("a", ["seven_day"])] }, null, now)).toEqual([]);
  });

  it("picks the earliest-expiring Codex credit and skips expired or used ones", async () => {
    const { parseCodexReset } = await import("./pool");
    const out = parseCodexReset({ credits: [
      { id: "late", status: "available", expires_at: "2026-12-30T00:00:00Z" }, { id: "soon", status: "available", expires_at: "2026-12-10T00:00:00Z" },
      { id: "gone", status: "available", expires_at: "2026-12-01T00:00:00Z" }, { id: "used", status: "used" },
    ] }, now);
    expect(out).toMatchObject({ kind: "codex", creditId: "soon", count: 2 });
    expect(parseCodexReset({ credits: [] }, now)).toBeNull();
  });

  it("surfaces reset options and org id through parseQuota without leaking internals publicly", async () => {
    const { publicResetOptions } = await import("./pool");
    const q = parseQuota("claude", { five_hour: { utilization: 100 }, cedar_ember: { eligible: true, at_limit: true, grants: [grant("g", ["seven_day"])] },
      claude_profile: { organization: { uuid: "ABC-123" } } }, now);
    expect(q.resetOptions[0]).toMatchObject({ orgId: "abc-123", grantId: "g" });
    expect(q.resetCredits).toBe(1);
    expect(Object.keys(publicResetOptions(q.resetOptions)[0]).sort()).toEqual(["count", "detail", "expiresAt", "id", "title"]);
  });
});
