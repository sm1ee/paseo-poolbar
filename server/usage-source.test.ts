import { describe, expect, it } from "vitest";
import type { PoolAccount, PoolSnapshot } from "../shared/pool";
import { usageSource } from "./usage-source";
import type { PoolService } from "./pool";

const account = (id: string, provider: string, status: PoolAccount["status"], remaining: number | null): PoolAccount => ({
  id, source: "direct", sourceName: "Paseo host", provider, name: id, subtitle: null, plan: null, status, statusDetail: null,
  windows: remaining === null ? [] : [{ label: "5h", remaining, resetsAt: null, minutes: 300 }], resetCredits: null, ref: null, canPause: false,
});

const fake = (accounts: PoolAccount[]) => ({ snapshot: async (): Promise<PoolSnapshot> => ({ fetchedAt: "2026-12-07T00:00:00.000Z", incidents: [], sources: [], accounts }) }) as unknown as PoolService;

describe("usage source", () => {
  it("registers one global card per provider with quota and no session cards", async () => {
    const source = usageSource(fake([account("a", "codex", "ok", 80), account("b", "claude", "ok", 10), account("c", "kimi", "ok", null)]));
    expect(await source.discover({ kind: "session", provider: "codex", env: {} })).toEqual([]);
    const cards = await source.discover({ kind: "global" });
    expect(cards.map((c) => c.input)).toEqual([{ provider: "codex" }, { provider: "claude" }]);
    expect(cards[0].key).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
  });

  it("averages usable accounts and ignores paused or sign-in-needed ones", async () => {
    const source = usageSource(fake([account("a", "codex", "ok", 80), account("b", "codex", "limited", 20), account("c", "codex", "paused", 0), account("d", "codex", "reauth", 0)]));
    expect(await source.fetch({ provider: "codex" })).toMatchObject({ status: "available", windows: [{ usedPct: 50 }] });
  });

  it("reports unavailable when no usable account has quota", async () => {
    const source = usageSource(fake([account("a", "codex", "paused", 50)]));
    expect(await source.fetch({ provider: "codex" })).toMatchObject({ status: "unavailable" });
  });
});
