# PoolBar

Check pooled AI coding quotas without leaving Paseo.

- One sidebar row per provider with 5h and Weekly bars for every account.
- Sources: codex-lb, CLIProxyAPI (EasyCLIProxyAPI), and the Codex / Claude Code logins on the Paseo host.
- Accounts grouped by provider with reset countdowns, reset credits, worst-first sorting and an attention filter.
- codex-lb controls: pause, routing policy, warm-up, aliases and reset credits.
- CLIProxyAPI controls: pause, resume and cooldown reset.
- Provider incident banners from public status pages, and a pooled card per provider in Paseo Usage.

Local CLI tokens are read-only and never refreshed. Passwords are stored only in the macOS Keychain on the Paseo host.
