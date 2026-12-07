import { useEffect, useState } from "react";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { preferences } from "../shared/contracts";
import { poolSnapshotRpc, type PoolSnapshot } from "../shared/pool";

export function usePoolSnapshot(hostId: string) {
  const settings = useSettings(preferences);
  const fetchSnapshot = useRpc(poolSnapshotRpc);
  const queryClient = useQueryClient();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  const values = settings.status === "ready" ? settings.values : null;
  const queryKey = ["poolbar", hostId, values?.serverUrl, values?.cpaUrl, values?.codexLbEnabled, values?.directCodex, values?.directClaudeFile, values?.directClaudeKeychain] as const;
  const query = useQuery({
    queryKey,
    queryFn: () => fetchSnapshot({ refresh: false }),
    enabled: values !== null,
    refetchInterval: (values?.refreshSeconds ?? 30) * 1000,
    staleTime: 5_000,
    retry: false,
  });
  const setSnapshot = (snapshot: PoolSnapshot) => queryClient.setQueryData(queryKey, snapshot);
  async function refresh() { setSnapshot(await fetchSnapshot({ refresh: true })); }
  const snapshot = values ? query.data : undefined;
  const stale = Boolean(snapshot && (query.error || now - Date.parse(snapshot.fetchedAt) > Math.max((values?.refreshSeconds ?? 30) * 2500, 60_000)));
  return { settings, values, snapshot, query, refresh, setSnapshot, stale, now };
}
export type PoolData = ReturnType<typeof usePoolSnapshot>;
