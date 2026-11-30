# Attribution Codes & Troubleshooting Guide

This reference explains every status & attribution code emitted by `dsh-gemini-cache-guard`, and what usually causes it in DeepSeek Harness (DSH) + Aurabot + Gemini setups.

## Classifications

| Classification | Meaning | Alerts? |
|---|---|---|
| `HIT` | `cachedContentTokenCount > 0` and cached prefix matches or grows normally within Google's rolling `~2,050`-token tail window (`tailAllowanceTokens`). | No |
| `COLD_START` | First request in a stream with `promptTokens >= minCacheTokens`. | No |
| `WARMING` | Previous request was between `minCacheTokens` and `minCacheTokens + tailAllowanceTokens` (~4k–6.3k) so the non-tail prefix hadn't crossed `4096` yet. | No |
| `BELOW_THRESHOLD` | `promptTokens < minCacheTokens` (e.g., `session-title-llm` short title generation). Isolated in its own stream bucket. | No |
| `PARTIAL_DROP` | `cachedContentTokenCount > 0`, but dropped sharply below previous cached level or expected rolling floor. | Yes (configurable) |
| `MISS` | Expected cache hit (`prevCached > 0` or `prevPrompt >= minCacheTokens + tailAllowanceTokens`), yet `cachedContentTokenCount === 0` (or history shrank below threshold). | Yes (configurable) |
| `NO_USAGE_METADATA` | Upstream returned HTTP 200 without `usageMetadata` (common on stripped proxies). | Warn |
| `ERROR` | HTTP >= 400 or transport/network failure. | Warn |

## Root-Cause Attribution Codes

- **`TOOLS_CHANGED`**
  - **What happened**: `tools` declaration count, names, or JSON schema changed compared to the previous turn in the same conversation stream.
  - **Common DSH / Aurabot causes**:
    1. Aurabot `purpose` background turn ran with `noTools: true` (temporarily stripping host tools via `tools.restrict({ allow: [] })`, e.g. `47 -> 33`), breaking cache once when entering `purpose` and again when owner resumes chat.
    2. Group chat `applyGroupGate` toggled `ownerTools` between owner and guest speakers.
    3. A module/MCP plugin was toggled or hot-reloaded mid-conversation.
  - **How to hand to AI**: Paste the AI report (`addedTools` / `removedTools` will be listed verbatim) and ask AI how to keep tool schemas fixed or run `purpose` without mutating the main chat prefix.

- **`SYSTEM_INSTRUCTION_CHANGED`**
  - **What happened**: `systemInstruction` changed mid-conversation.
  - **Common DSH causes**: `llm-pi-ai` disables `supportsMidConvoSystemMessages` for `google-generative-ai`, so mutating `systemPrompt` causes `SystemPromptProjection` to replace node 0 (`system/message`), invalidating 100% of cached tokens. (Note: Aurabot appends per-turn time/mood updates at the *end* of the latest user message specifically to avoid this.)

- **`HISTORY_REWRITTEN`**
  - **What happened**: An earlier index `contents[0..prevLen-1]` changed hash, or `contents.length` decreased.
  - **Common DSH causes**:
    1. `compaction-tool-result-pruner` replaced a long tool result in place (`surfaceOp: { op: 'replace' }`).
    2. `compaction-basic` condensed older messages into a summary.
    3. `contents[1]` (`runtime-context`) or an earlier block was mutated.

- **`GENERATION_CONFIG_CHANGED` / `SAFETY_SETTINGS_CHANGED` / `TOOL_CONFIG_CHANGED` / `TOP_LEVEL_PARAM_CHANGED`**
  - **What happened**: Reasoning level (`thinkingConfig`), `maxOutputTokens`, `temperature`, `safetySettings`, `serviceTier`, or `cachedContent` changed mid-stream.

- **`UPSTREAM_EVICTED_OR_RELAY_MISMATCH`**
  - **What happened**: `exactPrefixPreserved === true` — DSH sent an **identical prefix byte-for-byte**, yet Google / the upstream endpoint returned `cachedContentTokenCount === 0`.
  - **Causes**:
    1. Idle time exceeded upstream cache retention under load (`idleSeconds` is printed in the report).
    2. If `idleSeconds` is very short (e.g. `< 60s`), you are almost certainly hitting a third-party proxy/relay or load-balanced backend pool that mutates headers/JSON key order or fails to preserve sticky prefix routing.
