# Changelog

## 0.2.1 (2026-12-07)

- **Compaction Sub-Request Filtering**: Bypassed internal DSH compaction summarization sub-requests (`compaction/start`..`compaction/end` per-session window & `You are now acting as a compaction engine` marker) while continuing to monitor normal post-compaction `checkpoint` chat turns, eliminating false `HISTORY_REWRITTEN` / `GENERATION_CONFIG_CHANGED` alerts after compaction.
- **Compaction Failure & High-Token Correlation**: Scoped `session/event` tracking by `sessionId`, parsed `compaction/end` failure errors (15-minute TTL, auto-cleared on recovery, `system/message` reset, or significant `contents` shrinkage) and `compaction/prune` (`shadowedTokenCount`), and added a compaction check hint when `UPSTREAM_EVICTED_OR_RELAY_MISMATCH` hits at `>= 150,000` prompt tokens.
- **`SYSTEM_INSTRUCTION_CHANGED` Diff Snippets**: Added ~40-character surrounding snippets around the first divergence offset (plus a `65,536`-character truncation-cap note for oversized prompts) in attribution diffs and AI handoff reports.
- **Multimodal Payload & Image Telemetry**: Tracked total request size (`MiB` / `KiB`) and `contents` `image/*` count + turn deltas across AI reports, overlay UI, QQ alerts (`>= 1 MiB` or multimodal), and attribution hints (`>= 15 MiB` large-payload / 20 MiB image-kick hints).
- **`dsh-gemini-parameter` Warning Cleanup**: Removed the noisy startup `warn`, amber UI banners, and misleading `dsh.profile.bundles` ordering advice (DSH loads sibling bundles concurrently; default constant injection does not break prefix stability), retaining quiet `info` detection (`parameterWrapperDetected`).
- **UI & Restart Reset**: Adapted overlay/cards to DSH light & dark theme tokens, offset the Desktop miss toast below the topbar controls, and reset cumulative session counters (`hits`, `misses`, `totalWastedUsd`, etc.) cleanly on each DSH restart.

## 0.2.0 (2026-11-30)

- Added zero-token direct QQ alerts (`qqAlert`) via SnowLuma / OneBot v11 HTTP `/send_private_msg` (auto-discovers owner QQ & SnowLuma config from `$DSH_HOME/plugins-data/aurabot/config.json`, completely bypasses Aurabot chat logs and AI memory).
- Added cumulative wasted USD tracking (`totalWastedUsd`), consecutive miss tracking, and configurable QQ trigger rules (`spike_or_consecutive` / `every_miss` / `breaker_only`) with spam cooldown.
- Added opt-in emergency `circuitBreaker` (`enabled: false` by default) to block runaway full-price calls before hitting Google API, with instant 1-click reset in sidebar drawer / plugin detail UI or automatic cooldown reset.
- Added 1-click **Test QQ Alert** button in Plugin Detail Page.

## 0.1.0 (2026-11-30)

- Initial release of `dsh-gemini-cache-guard`.
- Real-time implicit cache monitoring (`globalThis.fetch` + zero-latency cloned SSE `usageMetadata` extraction).
- Multi-stream prefix-lineage matching (isolates short auxiliary calls like `session-title-llm`).
- Gemini `~2,050`-token rolling tail window support (`tailAllowanceTokens`) to prevent false-positive drop alerts.
- Segment-level SHA-256 diff attribution + DSH `session/event` correlation + 1-click AI repair Markdown prompt export.
- Live DSH web UI (`sidebar.footer.action` pill, `shell.overlay` diagnostic drawer & miss toast, `plugins.bundle.config` settings panel) with atomic persistent overrides in `$DSH_HOME/plugins-data/dsh-gemini-cache-guard/`.
- Safe low/zero-side-effect guardrails (`stabilizeSafetyOrder` on by default, opt-in `stabilizeToolOrder` and `canonicalizeConfigKeys`).
