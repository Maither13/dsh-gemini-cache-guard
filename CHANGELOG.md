# Changelog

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
