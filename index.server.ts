import type { PluginServerContext } from "@getpaseo/plugin/server";
import { preferences, snapshotRpc, loginRpc, logoutRpc, forgetLoginRpc } from "./shared/contracts";
import { LBService } from "./server/service";
import { PoolService } from "./server/pool";
import { usageSource } from "./server/usage-source";
import { AccountService } from "./server/accounts";
import { accountActionRpc, resetPreviewRpc, resetConsumeRpc } from "./shared/actions";
import { poolSnapshotRpc, cpaLoginRpc, cpaForgetRpc, cpaActionRpc, cpaResetRpc } from "./shared/pool";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const service = new LBService(settings);
  const accounts = new AccountService(service);
  const pool = new PoolService(settings, service);
  server.handle(snapshotRpc, ({ refresh }) => service.snapshot(refresh));
  server.handle(loginRpc, (input) => service.login(input));
  server.handle(logoutRpc, ({ serverUrl }) => service.logout(serverUrl));
  server.handle(forgetLoginRpc, ({ serverUrl }) => service.forgetLogin(serverUrl));
  server.handle(accountActionRpc, (input) => accounts.action(input));
  server.handle(resetPreviewRpc, ({ serverUrl, accountId }) => accounts.preview(serverUrl, accountId));
  server.handle(resetConsumeRpc, ({ serverUrl, accountId, confirmationId }) => accounts.consume(serverUrl, accountId, confirmationId));
  server.handle(poolSnapshotRpc, ({ refresh }) => pool.snapshot(refresh));
  server.handle(cpaLoginRpc, ({ password, remember }) => pool.cpaLogin(password, remember));
  server.handle(cpaForgetRpc, () => pool.cpaForget());
  server.handle(cpaActionRpc, ({ accountId, action }) => pool.cpaAction(accountId, action));
  server.handle(cpaResetRpc, ({ accountId, optionId, requestId }) => pool.cpaReset(accountId, optionId, requestId));
  server.registerUsageSource(usageSource(pool));
  const unsubscribe = settings.subscribe((state) => { if (state.status === "ready") service.changed(state.values); });
  return () => { unsubscribe(); accounts.stop(); service.stop(); pool.stop(); };
}
