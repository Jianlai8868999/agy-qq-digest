---
name: qq-digest
description: Open or inspect Antigravity's agy-qq-digest Aux Pane panel (OneBot v11 QQ group monitor, real-time deal radar, and scheduled AI digests). Use when the user asks about QQ group digests, deal radar alerts, or opening the agy-qq-digest panel.
---

# QQ 群干货雷达 (`agy-qq-digest`)

Sidecar UI plugin (`agy-qq-digest/qq_digest`) providing OneBot v11 QQ group message capture, deal keyword radar, self-healing NapCat diagnostics, and scheduled OpenAI-compatible digest summaries.

## Opening the Panel

- Emit the one-click Aux Pane pill in chat:
  `[QQ 群干货雷达](sidecar://agy-qq-digest/qq_digest/)`
- Or open from the right-hand Side Pane header **`+`** menu -> **`agy-qq-digest`** (or inspect live read-only status from **`工作台三合一 · Workbench`** when optional `agy-workbench-dock` is installed).
- Outside Antigravity IDE, run `node sidecars/qq_digest/server.mjs --standalone --port 3948` and open `http://127.0.0.1:3948/`.

## Data & Config Locations

- Default persistent data directory: `~/.gemini/config/agy-qq-digest/` (`settings.json`, `messages.db`), overridable via `AGY_QQ_DIGEST_DATA_DIR` or `--data-dir`.
- Never print or expose `onebot.accessToken`, `llm.apiKey`, `napcat.webuiToken`, or `Credential` in chat or reports.
