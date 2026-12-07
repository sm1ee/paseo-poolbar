# PoolBar for Paseo

Pooled AI coding quotas inside [Paseo](https://paseo.sh): **codex-lb**, **CLIProxyAPI** (EasyCLIProxyAPI), and the Codex / Claude Code logins on the Paseo host. A Paseo port of [PoolBar](https://github.com/sm1ee/PoolBar), replacing `paseo-codex-lb`.

- **Sidebar:** one row of per-account bars (lowest remaining window) across every source.
- **PoolBar screen:** source status, accounts grouped by provider with `5h` / `Weekly` / model windows, reset countdowns, and reset-credit counts. Filter by name or by accounts needing attention.
- **codex-lb:** the full controls from `paseo-codex-lb` (sign-in with password/guest/TOTP, pause, routing policy, warm-up, aliases, reset credits, usage chart) on the `codex-lb` screen, reached with **Manage**.
- **CLIProxyAPI:** management-password sign-in (saved in the macOS Keychain), per-credential quota for Claude, Codex, Copilot, Kimi, Z.ai and quota plugins, pause/resume and cooldown reset.
- **Local CLIs (Paseo host):** `~/.codex/auth.json` and `~/.claude/.credentials.json` (plus an opt-in Keychain read of `Claude Code-credentials`). Tokens are read-only and never refreshed or rotated; an expired token shows "Sign-in needed".
- **Paseo Usage:** one pooled card per provider.

## Install

Requires Paseo 0.11.4+. The Paseo daemon cannot read `~/Desktop`, so `install-local.sh` mirrors the repo to `~/paseo-poolbar` and installs or reloads the plugin from there:

```sh
./install-local.sh
```

Then configure **Settings → Plugins → PoolBar** (sources and URLs) and open **PoolBar** in the sidebar.

## Develop

```sh
npm install
npm run typecheck
npm test
```
