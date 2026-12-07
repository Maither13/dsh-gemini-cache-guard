# dsh-gemini-cache-guard

[简体中文](README.zh-CN.md) | English

A lightweight, zero-runtime-dependency **DeepSeek Harness (DSH)** host + web UI plugin for **real-time Gemini implicit prompt-cache monitoring, fragmentation/miss attribution, and 1-click AI repair report generation** (with optional zero/ultra-low-side-effect guardrails).

Designed specifically for **DSH + `dsh-gemini-parameter` + `dsh-aurabot-qq`** (and compatible with both official `generativelanguage.googleapis.com` endpoints and custom Gemini reverse proxies/relays).

## Features

1. **Real-Time Cache Telemetry in the DSH Sidebar (`sidebar.footer.action`)**
   - Displays live cache status next to your sidebar footer (`Cache 81%`, `Warming`, or pulsing red `MISS!` / `DROP!`).
   - Streams SSE updates (`usageMetadata.cachedContentTokenCount`) with zero buffering latency (`response.clone()`).
2. **Automatic Miss / Drop Errors + Exact Root-Cause Attribution**
   - Separates auxiliary short calls (like `session-title-llm` under `minCacheTokens`) from main conversation streams via prefix-lineage matching, and automatically filters DSH `compaction/start`..`compaction/end` / `compaction engine` summarization sub-requests while preserving monitoring for post-compaction `checkpoint` turns.
   - Respects Google's documented `~2,050`-token uncached incremental tail window (`tailAllowanceTokens`) so healthy multi-turn conversations do not trigger false alarms.
   - When a genuine `MISS` or `PARTIAL_DROP` happens, compares segment SHA-256 hashes across `systemInstruction` (with a lightweight ~40-char divergence diff snippet), `tools` (including exact added/removed/modified tool names), `safetySettings`, `generationConfig` / `thinkingConfig`, `serviceTier`, `cachedContent`, and `contents[0..k]`, alongside multimodal payload size (`MiB`) / image count deltas and session-scoped `compaction/end` error rollback correlation.
   - Emits high-visibility host error logs and persists JSONL alerts + copy-ready diagnostic reports to `~/.dsh/plugins-data/dsh-gemini-cache-guard/alerts.jsonl`.
3. **1-Click "Copy AI Repair Report" (`shell.overlay` & `plugins.bundle.config`)**
   - Click the sidebar pill to open the diagnostic drawer over any screen.
   - Copy a structured Markdown report containing token numbers, estimated USD cost impact, segment diff table, DSH/Aurabot root-cause hints (e.g. `purpose` `noTools: true`, `applyGroupGate`, `tool-result-pruner`), and hand it directly to an AI assistant to fix.
4. **Zero-Token Direct QQ Alerts (`qqAlert`) for Phone/QQ-First Users**
   - Automatically discovers `ownerQQ` and SnowLuma's OneBot v11 HTTP endpoint from `$DSH_HOME/plugins-data/aurabot/config.json` (or accepts explicit `ownerQQ` / `onebotHttpUrl`).
   - Sends private QQ warnings directly via `/send_private_msg` using the unwrapped network fetch—**completely invisible to Aurabot chat logs and AI memory**, and **adds 0 tokens**.
   - Includes `spike_or_consecutive` filtering (default: alerts when consecutive `MISS >= 2`, single-turn waste `>= $0.02`, or `MISS` at `>= 25,000` tokens) + cooldown protection + a **1-click Test QQ Alert** button.
5. **Opt-In Emergency Circuit Breaker (`circuitBreaker`)**
   - Off by default (`enabled: false`). When enabled, blocks subsequent high-token Gemini calls (`GeminiCacheBreakerError`) once consecutive misses or single-turn waste exceed thresholds so full-price `10x` bills cannot spiral unnoticed. Includes a **Reset Breaker** button in both the sidebar drawer and Plugin Detail Page.
6. **Optional Low / Zero-Side-Effect Guardrails**
   - All normalizers default to `false` for pure read-only `0`-token pass-through. See [Guardrail Side-Effects](#guardrail-side-effects--zero-token-guarantee) below.

## Installation (including on a second PC)

Requires **DSH `>= 0.2.2-rc.1 < 0.3.0-0`** (`engines.dsh`).

### Option 1: Install from GitHub via DSH CLI
```bash
dsh plugin --profile web add github:Maither13/dsh-gemini-cache-guard
```
Then restart `dsh web` so the new bundle mounts cleanly.

### Option 2: Install via DSH Web Plugin Manager
1. Open DSH Web UI -> **Plugins**.
2. Add/install `github:Maither13/dsh-gemini-cache-guard` (or a local path).
3. Restart `dsh web` and refresh the browser.

> Note: Each PC runs its own local conversation history and `runtime-context` paths, so implicit caches warm independently per machine while sharing the exact same monitor, alerts, and guardrails.

## Guardrail Side-Effects & Zero-Token Guarantee

- **Strictly 0 extra API calls / 0 extra tokens**: Everything runs locally in Node.js (SHA-256 hashing, prefix diffing, SSE usage reading, report generation). The plugin **never** injects system prompts, user messages, or tool schemas into requests, and **never** calls any LLM or keepalive endpoint.

| Mechanism | Default | Side Effects | Why |
|---|---|---|---|
| **Read-Only Telemetry + Lineage Isolation + Pre-Flight Diff** | **Always On** | **None (0% / +0 tokens)** | Passes original `input` and `init` untouched when guardrails are off; `response.clone()` adds zero streaming delay. |
| `guardrails.stabilizeSafetyOrder` | **Off** | **None (0% semantic)** | Sorts `safetySettings` by `category` only when out of order. Off by default so existing `dsh-gemini-parameter` ordering stays untouched unless drift occurs. |
| `guardrails.stabilizeToolOrder` | **Off** | **Ultra-low** | Sorts `functionDeclarations` by `name` to eliminate async plugin load-order jitter. Only triggers one rebuild if your current session's raw SDK order differed. |
| `guardrails.canonicalizeConfigKeys` | **Off** | **Ultra-low** | Recursively sorts object keys inside `generationConfig` / `toolConfig` so middleware re-serialization doesn't scramble key order. |
| Altering Aurabot `noTools` / `applyGroupGate` / `compaction` / keepalive | **Not included** | **High** | Deliberately omitted so model tool-safety, security boundaries, context limits, and token bills stay untouched; instead, attribution catches them so you can decide how to fix. |

## Attribution Codes

See [docs/ATTRIBUTION.md](docs/ATTRIBUTION.md) for detailed explanations of all codes (`SYSTEM_INSTRUCTION_CHANGED`, `TOOLS_CHANGED`, `HISTORY_REWRITTEN`, `GENERATION_CONFIG_CHANGED`, `UPSTREAM_EVICTED_OR_RELAY_MISMATCH`, `NO_USAGE_METADATA`).

## What's New in 0.2.1

- **Compaction Sub-Request Filtering & Failure Correlation**: Skips internal `compaction/start`..`compaction/end` / `compaction engine` summarization calls while continuing to monitor post-compaction `checkpoint` turns; correlates session-scoped `compaction/end` errors and flags `>= 150k` token `UPSTREAM_EVICTED_OR_RELAY_MISMATCH` misses for compaction checks.
- **Lightweight `systemInstruction` Diffs**: Captures ~40-character divergence snippets around the first change offset (with explicit `65,536`-char truncation-cap handling).
- **Multimodal Payload & Image Telemetry**: Reports request payload size (`MiB`/`KiB`), `image/*` part count, and turn deltas in AI reports, UI views, and QQ alerts (with `>= 15 MiB` large-payload / 20 MiB image-kick hints).
- **Cleaner Parameter Coexistence & UI Polish**: Removed false-alarm `dsh-gemini-parameter` `bundles` order warnings/banners, adapted overlay cards to DSH light/dark theme tokens, offset Desktop toast banners below the window titlebar, and reset cumulative counters on each DSH restart.

See [CHANGELOG.md](CHANGELOG.md) for the full release history.

## Development & Tests

Zero runtime dependencies; tests run natively on Node.js (`>= 20` / `24`):

```bash
npm test
```

## License

MIT
