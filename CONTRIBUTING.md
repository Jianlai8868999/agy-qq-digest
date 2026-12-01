# Contributing to `agy-qq-digest`

Thank you for your interest in contributing to **agy-qq-digest**!

## Engineering Principles

- **Zero Runtime Dependencies**: Core runtime (`sidecars/qq_digest/`) relies solely on built-in Node.js >= 24 APIs (`node:sqlite`, `node:http`, `node:net`, `node:crypto`, `node:fs`, global `fetch`, and global `WebSocket`). Please do not add third-party npm runtime dependencies to the core plugin.
- **Cross-Platform & No Personal Hardcoding**: Never hardcode local drive paths (e.g., `C:\Users\<name>`, `E:\...`), personal QQ/UIN numbers, group IDs, tokens, or private API endpoints. Use `settings.napcat`, environment variables, or safe runtime discovery.
- **File Hygiene**: Use **UTF-8 without BOM** and **LF (`\n`)** line endings for all source, config, and documentation files.
- **Privacy Gate First**: Every pull request must pass the automated syntax, privacy-leakage, and unit test suite.

## Development Workflow

```bash
# 1. Run syntax & encoding checks
npm run check

# 2. Run privacy & secret zero-leakage scan
npm run lint:privacy

# 3. Run full unit & integration test suite (isolated temp directories)
npm test

# 4. Run full CI suite locally
npm run ci
```

## Standalone Preview Mode

You can preview and debug the full Web UI locally without installing Antigravity IDE:

```bash
node sidecars/qq_digest/server.mjs --standalone --port 3948
```

Then open `http://127.0.0.1:3948/` in your browser. Use a dedicated temporary `--data-dir` if you want to keep test data isolated:

```bash
node sidecars/qq_digest/server.mjs --standalone --port 3948 --data-dir ./tmp-dev-data
```
