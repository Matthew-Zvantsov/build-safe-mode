# AIStudio2API — Build Safe Mode Plugin (Standalone Sidecar)

A version-independent reverse-proxy plugin that installs **Build Safe Mode** on top of **any unmodified release** of [Mag1cFall/AIStudio2API](https://github.com/Mag1cFall/AIStudio2API) (Docker image or desktop/CLI binary) without forking or patching upstream code.

## What It Provides
- **Injected Web Console Tab:** Automatically mounts the native-styled **Build Safe Mode** tab into any AIStudio2API Web Console sidebar (with automatic theme inheritance for Dark & Light modes, plus a direct fallback dashboard at `/_build_safe_plugin/`).
- **Zero-Patch Account Isolation:** Synchronizes ephemeral internal routing keys via upstream's native `API_KEY_ACCOUNTS` config API so manual opt-in (`Allow Build`), `Build only` isolation from Playground, per-key `allowed_accounts`, and quarantine work against any unmodified upstream binary.
- **Anti-Ban Guardrails & Circuit Breaker:** Standby default, Maximum / Balanced / Custom presets, human-like pacing + jitter, rolling hourly / daily / 5-minute agent burst caps, Safe Chat tool strip/reject, context KB limits, and automatic quarantine on upstream HTTP 403, verification prompts, or repeated malformed tool calls.
- **Sidecar `text_protocol` Coding Agent Engine:** Translates client tool declarations into compact TypeScript signatures + session-nonce XML tags and parses streamed `<call_<nonce>>` blocks back into native OpenAI, Anthropic, and Gemini tool calls — bypassing upstream's `ask_question` bridge completely.
- **6-Client Config Generator & Live Route Tester:** Ready-to-copy snippets for OpenCode, OpenHands / OpenDevin CLI, Claude Code, Codex CLI, Cherry Studio, and cURL in both `Unified /v1 + suffix` and `Dedicated /build/v1` modes.

## Quick Start (Docker Compose)
```bash
cd plugins/build-safe-mode
docker compose up -d --build
# Open http://127.0.0.1:2048
```
To upgrade upstream `AIStudio2API` in the future, simply pull the latest official image:
```bash
docker compose pull aistudio2api && docker compose up -d
```

## Quick Start (Next to Local `aistudio2api` Binary / `.exe`)
1. Run official unmodified `aistudio2api` on port `2048`.
2. Start the plugin pointing at it (default: `http://127.0.0.1:2080`; avoids port `2049` blocked by browsers as NFS `ERR_UNSAFE_PORT` and `2050` used by AIStudio2API's preview server):

**Windows (PowerShell):**
```powershell
$env:UPSTREAM_URL = "http://127.0.0.1:2048"
$env:PLUGIN_PORT = "2080"
npm start
# Open http://127.0.0.1:2080
```

**Linux / macOS:**
```bash
UPSTREAM_URL=http://127.0.0.1:2048 PLUGIN_PORT=2080 npm start
# Open http://127.0.0.1:2080
```

## Running Plugin Tests
```bash
cd plugins/build-safe-mode
npm test
```
