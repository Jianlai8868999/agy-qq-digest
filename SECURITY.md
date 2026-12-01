# Security & Privacy Policy

## Privacy-by-Design Architecture

`agy-qq-digest` is engineered to operate locally on your machine with strict data-minimization boundaries:

1. **Strict Group Whitelist Ingestion**
   - Only `group` messages belonging to explicitly **enabled** group IDs in your whitelist are normalized and stored in SQLite (`messages.db`).
   - Private/direct messages (`message_type === "private"`) and non-whitelisted groups are discarded in memory and never persisted.
2. **Local-Only Persistence & Secret Redaction**
   - Runtime configuration (`settings.json`) is atomically written with owner-only file mode `0o600` inside `~/.gemini/config/agy-qq-digest/` (or `AGY_QQ_DIGEST_DATA_DIR`).
   - State snapshots (`/api/state`) always strip `onebot.accessToken`, `llm.apiKey`, and NapCat `webuiToken` / `Credential`, exposing only boolean flags (`hasAccessToken`, `hasApiKey`).
   - NapCat error strings and WebUI links automatically redact credentials/tokens and never embed `webui_token` in URLs.
3. **Loopback Binding & Auth**
   - Optional Reverse WebSocket server binds strictly to `127.0.0.1` and verifies `accessToken` via constant-time comparison (`crypto.timingSafeEqual`).
   - Antigravity Sidecar API endpoints accept `POST` requests authenticated via host `X-Sidecar-Token`.
   - Standalone web mode binds strictly to `127.0.0.1` by default and validates both loopback `Origin` headers and per-session `X-Sidecar-CSRF` tokens (`crypto.timingSafeEqual`) for all API calls.
4. **Safe Process Spawning**
   - When launching local NapCat helper scripts, inherited host variables such as `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, and IDE-internal tokens are stripped to prevent child-process misbehavior.

## Reporting a Vulnerability

If you discover a security or privacy issue:

1. **Do not** open a public GitHub issue containing sensitive logs, tokens, or chat transcripts.
2. Please report privately via GitHub Security Advisories (if enabled) or contact the repository maintainer with steps to reproduce and a redacted patch suggestion.
