window.__ModuleLoader__.load({
  id: 'dsh-gemini-cache-guard',
  factory: (require) => {
    const bundleModule = { exports: {} };
    Object.defineProperty(bundleModule.exports, Symbol.toStringTag, { value: 'Module' });

    const react = require('react');
    const h = react.createElement;

    const PACKAGE_NAME = 'dsh-gemini-cache-guard';
    const NS = 'settings.geminiCacheGuard';
    const SERVICE = 'geminiCacheGuardPanel';
    const CONFIG_SLOT = 'plugins.bundle.config';
    const SIDEBAR_SLOT = 'sidebar.footer.action';
    const OVERLAY_SLOT = 'shell.overlay';

    const SNAPSHOT_URL = '/dsh-gemini-cache-guard/snapshot';
    const EVENTS_URL = '/dsh-gemini-cache-guard/events';
    const CLEAR_URL = '/dsh-gemini-cache-guard/clear';
    const RESET_BREAKER_URL = '/dsh-gemini-cache-guard/reset-breaker';

    const zh = {
      pluginTitle: 'Gemini 隐式缓存卫士',
      pluginSubtitle: '实时命中监控 · 碎缓存归因 · QQ 告警止损 · 一键导出给 AI',
      pillCold: '缓存 待机',
      pillWarm: '缓存 预热',
      pillMiss: '缓存失效!',
      pillDrop: '缓存缩水!',
      pillBreaker: '已熔断!',
      pillHit: '缓存',
      drawerTitle: 'Gemini 隐式缓存诊断台',
      close: '关闭',
      refresh: '刷新',
      clearHistory: '清空记录',
      resetBreaker: '解除熔断',
      resetStreamBreaker: '仅解除此会话',
      resetAllBreakers: '全部解除',
      testQqAlert: '发一条 QQ 测试告警',
      copyAiPrompt: '复制给 AI 修复报告',
      copiedAiPrompt: '已复制归因报告，可直接粘贴给 AI 排查！',
      openDataDir: '打开日志目录',
      saveConfig: '保存设置（即时生效）',
      resetDefaults: '恢复默认',
      savedOk: '设置已保存并即时生效',
      noAlerts: '暂未检测到缓存失效或碎裂事件。',
      noHistory: '尚未截获到 Gemini 请求。开始和机器人或模型对话后，这里会实时显示缓存命中情况。',
      alertToastMiss: '检测到 Gemini 隐式缓存失效 (0 命中) — 点击查看归因并复制给 AI',
      alertToastDrop: '检测到 Gemini 缓存命中大幅缩水 — 点击查看归因',
    };

    const en = {
      pluginTitle: 'Gemini Cache Guard',
      pluginSubtitle: 'Live Hit Telemetry · Fragmentation Attribution · QQ Alert & Breaker · 1-Click AI Handoff',
      pillCold: 'Cache Idle',
      pillWarm: 'Warming',
      pillMiss: 'MISS!',
      pillDrop: 'DROP!',
      pillBreaker: 'TRIPPED!',
      pillHit: 'Cache',
      drawerTitle: 'Gemini Implicit Cache Diagnostics',
      close: 'Close',
      refresh: 'Refresh',
      clearHistory: 'Clear',
      resetBreaker: 'Reset Breaker',
      resetStreamBreaker: 'Reset Stream',
      resetAllBreakers: 'Reset All',
      testQqAlert: 'Send Test QQ Alert',
      copyAiPrompt: 'Copy AI Repair Report',
      copiedAiPrompt: 'Copied attribution report for AI!',
      openDataDir: 'Open Log Dir',
      saveConfig: 'Save Settings (Live)',
      resetDefaults: 'Reset Defaults',
      savedOk: 'Settings saved and applied live',
      noAlerts: 'No cache miss or fragmentation alerts recorded.',
      noHistory: 'No Gemini requests observed yet. Start chatting to see live cache telemetry.',
      alertToastMiss: 'Gemini cache MISS detected (0 cached tokens) — click to inspect & copy for AI',
      alertToastDrop: 'Gemini cache prefix DROP detected — click to inspect attribution',
    };

    const codec = (symbol) => ({
      mode: 'strict',
      typeSymbol: symbol,
      create: () => ({ parse: (value) => value }),
    });

    const CONTRIBUTION = {
      package: PACKAGE_NAME,
      descriptors: [
        { method: 'getInfo', parameters: [] },
        {
          method: 'saveConfig',
          parameters: [{ name: 'config', wire: 'config', source: 'json', codec: codec(`${PACKAGE_NAME}#Config`) }],
        },
        { method: 'resetDefaults', parameters: [] },
        { method: 'clearHistory', parameters: [] },
        { method: 'resetBreaker', parameters: [] },
        { method: 'testQqAlert', parameters: [] },
        { method: 'revealDataDir', parameters: [] },
      ].map((def) => ({
        id: `${PACKAGE_NAME}#${SERVICE}/${def.method}`,
        service: SERVICE,
        namespace: SERVICE,
        method: def.method,
        invocation: { kind: 'direct' },
        parameters: def.parameters,
        result: codec(`${PACKAGE_NAME}#${def.method}Result`),
      })),
    };

    // Shared reactive client store bridging Sidebar Pill, Overlay Drawer & Toast
    const store = {
      data: null,
      drawerOpen: false,
      dismissedAlertSeq: 0,
      lastSeenAlertSeq: 0,
      hydrated: false,
      toastNotice: null,
      copiedSeq: null,
      listeners: new Set(),
      eventSource: null,
      refCount: 0,
    };

    function notify() {
      for (const fn of store.listeners) {
        try { fn(); } catch { /* ignore */ }
      }
    }

    function useStore() {
      const [, setTick] = react.useState(0);
      react.useEffect(() => {
        const fn = () => setTick((n) => n + 1);
        store.listeners.add(fn);
        return () => store.listeners.delete(fn);
      }, []);
      return store;
    }

    function ingestPayload(payload, { fromStream = false } = {}) {
      if (!payload || typeof payload !== 'object') return;
      store.data = payload;
      const latestAlert = payload.snapshot?.latestAlert;
      if (latestAlert && latestAlert.callSeq > store.lastSeenAlertSeq) {
        if (fromStream || store.hydrated) {
          store.toastNotice = latestAlert;
        }
        store.lastSeenAlertSeq = latestAlert.callSeq;
      }
      store.hydrated = true;
      notify();
    }

    async function refreshSnapshot() {
      try {
        const res = await fetch(SNAPSHOT_URL, { cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        ingestPayload(json, { fromStream: false });
      } catch { /* host may be restarting */ }
    }

    function retainLiveStream() {
      store.refCount += 1;
      if (store.refCount === 1 && typeof window !== 'undefined') {
        void refreshSnapshot();
        if (typeof EventSource === 'function' && !store.eventSource) {
          try {
            const es = new EventSource(EVENTS_URL);
            es.addEventListener('open', () => {
              void refreshSnapshot();
            });
            es.addEventListener('update', (ev) => {
              try {
                ingestPayload(JSON.parse(ev.data), { fromStream: true });
              } catch { /* ignore */ }
            });
            store.eventSource = es;
          } catch { /* ignore */ }
        }
      }
      return () => {
        store.refCount = Math.max(0, store.refCount - 1);
        if (store.refCount === 0 && store.eventSource) {
          try { store.eventSource.close(); } catch { /* ignore */ }
          store.eventSource = null;
        }
      };
    }

    async function copyText(text, seq) {
      if (!text) return;
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        store.copiedSeq = seq ?? -1;
        notify();
        setTimeout(() => {
          if (store.copiedSeq === (seq ?? -1)) {
            store.copiedSeq = null;
            notify();
          }
        }, 2500);
      } catch { /* ignore clipboard failure */ }
    }

    const CSS_TEXT = `
.dsh-gcg-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, #61666b);
  transition: background-color 140ms ease, border-color 140ms ease;
}
.dsh-gcg-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
}
.dsh-gcg-pill.hit {
  color: var(--dsw-alias-state-success-primary, #16a34a);
}
.dsh-gcg-pill.warn {
  color: var(--dsw-alias-state-warn-label, #dd8629);
  border-color: var(--dsw-alias-state-warn-secondary, rgba(245, 158, 11, 0.45));
  background: var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.12));
}
.dsh-gcg-pill.err {
  color: var(--dsw-alias-state-error-primary, #ec1313);
  border-color: var(--dsw-alias-state-error-secondary, rgba(239, 68, 68, 0.55));
  background: var(--dsw-alias-code-diff-deleted, rgba(239, 68, 68, 0.1));
  animation: dsh-gcg-pulse 1.8s infinite;
}
@keyframes dsh-gcg-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.35); }
  50% { box-shadow: 0 0 0 5px rgba(239, 68, 68, 0); }
}
/* Seat alert toast clear of native Desktop caption buttons and top header bar. */
.dsh-gcg-toast {
  position: fixed;
  top: calc(var(--dsh-frame-overlay-top, 16px) + 34px);
  right: 18px;
  z-index: 1050;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: min(440px, calc(100vw - 36px));
  padding: 10px 14px;
  border-radius: 12px;
  background: var(--dsw-static-red-900, #570c0c);
  color: var(--dsw-static-neutral-bluish-00, #ffffff);
  border: 1px solid var(--dsw-static-red-500, #ef4444);
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.28));
  font-size: 13px;
  cursor: pointer;
}
.dsh-gcg-toast-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.28);
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.dsh-gcg-toast-close:hover {
  background: rgba(255, 255, 255, 0.26);
}
.dsh-gcg-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.3));
  backdrop-filter: blur(2px);
  display: flex;
  justify-content: center;
  align-items: center;
  padding: max(20px, var(--dsh-frame-overlay-top, 20px)) 20px 20px;
}
.dsh-gcg-modal {
  width: min(860px, 96vw);
  max-height: calc(100dvh - max(28px, var(--dsh-frame-overlay-top, 20px)) - 24px);
  overflow-y: auto;
  border-radius: 14px;
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #0f1115);
  border: 1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12));
  box-shadow: var(--dsw-elevation-prominent, 0 20px 56px rgba(0, 0, 0, 0.22));
  padding: 18px 20px;
  font-family: inherit;
}
.dsh-gcg-card {
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  background: var(--dsw-alias-card-fill, #fafafa);
  color: var(--dsw-alias-label-primary, #0f1115);
  padding: 12px 14px;
  margin-bottom: 12px;
}
.dsh-gcg-card.is-warn {
  border-color: var(--dsw-alias-state-warn-secondary, #f7ad31);
  background: var(--dsw-alias-state-warn-tertiary, #fef5e7);
  color: var(--dsw-alias-label-primary, #0f1115);
}
.dsh-gcg-card.is-error {
  border-color: var(--dsw-alias-state-error-secondary, #f25a5a);
  background: var(--dsw-static-red-50, #fef2f2);
  color: var(--dsw-alias-label-primary, #0f1115);
}
body[data-ds-dark-theme] .dsh-gcg-card.is-error {
  background: rgba(87, 12, 12, 0.48);
  border-color: rgba(242, 90, 90, 0.55);
  color: var(--dsw-alias-label-primary, #f9fafb);
}
.dsh-gcg-alert-title {
  font-weight: 600;
  color: var(--dsw-alias-state-error-primary, #ec1313);
}
.dsh-gcg-row-divider {
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
}
.dsh-gcg-muted {
  color: var(--dsw-alias-label-secondary, #61666b);
}
.dsh-gcg-val-hit {
  color: #15803d;
}
body[data-ds-dark-theme] .dsh-gcg-val-hit {
  color: var(--dsw-static-green-400, #4ed17e);
}
.dsh-gcg-val-err {
  color: var(--dsw-alias-state-error-primary, #ec1313);
}
.dsh-gcg-btn {
  padding: 5px 11px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14));
  background: var(--dsw-alias-button-elevated-fill, #ffffff);
  color: var(--dsw-alias-label-primary, #0f1115);
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
}
.dsh-gcg-btn:hover {
  background: var(--dsw-alias-button-floating-hover, #f1f3f5);
}
.dsh-gcg-btn.primary {
  background: var(--dsw-alias-button-info-fill, #4176e6);
  border-color: var(--dsw-alias-button-info-fill, #4176e6);
  color: var(--dsw-alias-label-on-color, #ffffff);
}
.dsh-gcg-btn.primary:hover {
  background: var(--dsw-alias-button-info-hover, #7aaaff);
}
.dsh-gcg-btn.danger {
  background: var(--dsw-alias-state-error-primary, #ec1313);
  border-color: var(--dsw-alias-state-error-primary, #ec1313);
  color: var(--dsw-alias-label-on-color, #ffffff);
}
.dsh-gcg-badge {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.dsh-gcg-badge.is-hit {
  background: var(--dsw-alias-state-success-tertiary, #e6faed);
  color: #15803d;
}
body[data-ds-dark-theme] .dsh-gcg-badge.is-hit {
  color: var(--dsw-static-green-400, #4ed17e);
}
.dsh-gcg-badge.is-err {
  background: var(--dsw-static-red-100, #fee2e2);
  color: #b91c1c;
}
body[data-ds-dark-theme] .dsh-gcg-badge.is-err {
  background: rgba(87, 12, 12, 0.72);
  color: #fca5a5;
}
.dsh-gcg-badge.is-warn {
  background: var(--dsw-alias-state-warn-tertiary, #fef5e7);
  color: #b45309;
}
body[data-ds-dark-theme] .dsh-gcg-badge.is-warn {
  color: var(--dsw-static-amber-400, #f7ad31);
}
.dsh-gcg-badge.is-idle {
  background: var(--dsw-alias-bg-overlay, #e9ecf2);
  color: var(--dsw-alias-label-secondary, #61666b);
}
.dsh-gcg-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 13px;
  color: var(--dsw-alias-label-primary, #0f1115);
}
.dsh-gcg-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
}
.dsh-gcg-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 8px;
}
.dsh-gcg-input {
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16));
  background: var(--dsw-specific-login-input, #f9fafb);
  color: var(--dsw-alias-label-primary, #0f1115);
  font-size: 12px;
}
`;

    function ShieldIcon({ size = 15 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', style: { flex: 'none' } },
        h('path', {
          d: 'M12 3L20 6.5V12C20 16.9 16.6 21 12 22.5C7.4 21 4 16.9 4 12V6.5L12 3Z',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M8.5 12.2L10.8 14.5L15.5 9.5',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    function badgeClass(classification) {
      if (classification === 'HIT') return 'dsh-gcg-badge is-hit';
      if (classification === 'MISS' || classification === 'ERROR' || classification === 'NO_USAGE_METADATA') {
        return 'dsh-gcg-badge is-err';
      }
      if (classification === 'PARTIAL_DROP') return 'dsh-gcg-badge is-warn';
      return 'dsh-gcg-badge is-idle';
    }

    function formatIdleTime(idleSeconds) {
      if (typeof idleSeconds !== 'number' || !Number.isFinite(idleSeconds)) return '';
      if (idleSeconds < 60) return `${Math.round(idleSeconds)}s`;
      return `${(idleSeconds / 60).toFixed(1)}m`;
    }

    function postResetBreaker(streamId) {
      const init = streamId
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ streamId }) }
        : { method: 'POST' };
      return fetch(RESET_BREAKER_URL, init).catch(() => {});
    }

    function SidebarCachePill({ wide, t }) {
      const s = useStore();
      react.useEffect(() => retainLiveStream(), []);

      const snap = s.data?.snapshot;
      const latest = snap?.latestEligible ?? snap?.latestAny ?? null;
      const trippedStreams = snap?.breakerState?.trippedStreams ?? [];
      const tripped = Boolean(snap?.breakerState?.tripped);

      let toneClass = '';
      let label = t('pillCold');
      let title = t('pluginSubtitle');

      if (tripped) {
        toneClass = 'err';
        const suffix = trippedStreams.length > 1 ? ` (${trippedStreams.length})` : '';
        label = wide ? `${t('pillBreaker')}${suffix}` : (trippedStreams.length > 1 ? `STOP(${trippedStreams.length})` : 'STOP!');
        title = trippedStreams.length > 1
          ? trippedStreams.map((b) => b.reason).join(' | ')
          : (snap.breakerState.reason || 'Breaker tripped');
      } else if (latest) {
        const cls = latest.classification;
        if (cls === 'HIT') {
          toneClass = 'hit';
          label = wide ? `${t('pillHit')} ${latest.hitRatePct}%` : `${latest.hitRatePct}%`;
        } else if (cls === 'MISS' || cls === 'ERROR' || cls === 'NO_USAGE_METADATA') {
          toneClass = 'err';
          label = wide ? t('pillMiss') : 'MISS!';
        } else if (cls === 'PARTIAL_DROP') {
          toneClass = 'warn';
          label = wide ? `${t('pillDrop')} ${latest.hitRatePct}%` : `${latest.hitRatePct}%`;
        } else if (cls === 'WARMING' || cls === 'COLD_START') {
          label = wide ? t('pillWarm') : 'Warm';
        }
        const idleNote = latest.idleSeconds != null ? ` | 闲置 ${formatIdleTime(latest.idleSeconds)}` : '';
        title = `#${latest.callSeq} ${cls} | prompt=${latest.usage.promptTokens} cached=${latest.usage.cachedTokens} (${latest.hitRatePct}%)${idleNote}`;
      }

      return h(
        'button',
        {
          type: 'button',
          className: `dsh-gcg-pill ${toneClass}`,
          title,
          onClick: () => {
            store.drawerOpen = true;
            store.toastNotice = null;
            void refreshSnapshot();
            notify();
          },
        },
        h(ShieldIcon, { size: 15 }),
        h('span', null, label),
      );
    }

    function OverlayHost({ t }) {
      const s = useStore();
      react.useEffect(() => retainLiveStream(), []);
      react.useEffect(() => {
        if (!s.drawerOpen || typeof window === 'undefined') return undefined;
        const onKeyDown = (ev) => {
          if (ev.key === 'Escape') {
            store.drawerOpen = false;
            notify();
          }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [s.drawerOpen]);

      const snap = s.data?.snapshot;
      const stats = snap?.stats;
      const alerts = snap?.recentAlerts ?? [];
      const history = snap?.recentHistory ?? [];

      const toast = s.toastNotice;
      const toastEl = toast
        ? h(
            'div',
            {
              className: 'dsh-gcg-toast',
              role: 'alert',
              onClick: () => {
                store.toastNotice = null;
                store.drawerOpen = true;
                notify();
              },
            },
            h(ShieldIcon, { size: 18 }),
            h(
              'div',
              { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontWeight: 600 } }, `#${toast.callSeq} ${toast.classification}`),
              h(
                'div',
                { style: { fontSize: 12, opacity: 0.92 } },
                toast.classification === 'PARTIAL_DROP' ? t('alertToastDrop') : t('alertToastMiss'),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-gcg-toast-close',
                'aria-label': t('close'),
                onClick: (ev) => {
                  ev.stopPropagation();
                  store.toastNotice = null;
                  notify();
                },
              },
              '×',
            ),
          )
        : null;

      if (!s.drawerOpen) return toastEl;

      const drawerEl = h(
        'div',
        {
          className: 'dsh-gcg-backdrop',
          onClick: () => {
            store.drawerOpen = false;
            notify();
          },
        },
        h(
          'div',
          {
            className: 'dsh-gcg-modal',
            role: 'dialog',
            'aria-modal': 'true',
            onClick: (ev) => ev.stopPropagation(),
          },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 10 } },
            h(
              'div',
              null,
              h('div', { style: { fontSize: 16, fontWeight: 600 } }, t('drawerTitle')),
              h('div', { className: 'dsh-gcg-muted', style: { fontSize: 12 } }, s.data?.alertsFilePath ?? ''),
            ),
            h(
              'div',
              { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('button', { type: 'button', className: 'dsh-gcg-btn', onClick: () => void refreshSnapshot() }, t('refresh')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gcg-btn',
                  onClick: async () => {
                    await fetch(CLEAR_URL, { method: 'POST' }).catch(() => {});
                    await refreshSnapshot();
                  },
                },
                t('clearHistory'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gcg-btn',
                  onClick: () => {
                    store.drawerOpen = false;
                    notify();
                  },
                },
                t('close'),
              ),
            ),
          ),
          snap?.diagnostics?.parameterOrderWarning
            ? h(
                'div',
                { className: 'dsh-gcg-card is-warn', style: { fontSize: 12 } },
                '⚠ 检测到 dsh-gemini-parameter 在本插件之前加载，它动态修改的 safetySettings / officialParams 会绕过当前前缀监控；如需一起监控，请在 profile package.json 的 dsh.profile.bundles 中将 dsh-gemini-cache-guard 放到 dsh-gemini-parameter 前面。',
              )
            : null,
          snap?.breakerState?.tripped
            ? h(
                'div',
                { className: 'dsh-gcg-card is-error' },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, gap: 8 } },
                  h('div', { className: 'dsh-gcg-alert-title' }, '🛑 熔断止损已激活（已阻断对应会话高费率请求）'),
                  (snap.breakerState.trippedStreams?.length ?? 0) > 1
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-gcg-btn danger',
                          onClick: async () => {
                            await postResetBreaker(null);
                            await refreshSnapshot();
                          },
                        },
                        t('resetAllBreakers'),
                      )
                    : null,
                ),
                ...(snap.breakerState.trippedStreams?.length
                  ? snap.breakerState.trippedStreams
                  : [snap.breakerState]
                ).map((b) =>
                  h(
                    'div',
                    {
                      key: b.streamId || b.reason,
                      className: 'dsh-gcg-row-divider',
                      style: {
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 10,
                        paddingTop: 6,
                      },
                    },
                    h('div', { style: { fontSize: 12 } }, b.reason || b.chatAnchor || b.streamId),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-gcg-btn danger',
                        onClick: async () => {
                          await postResetBreaker(b.streamId || null);
                          await refreshSnapshot();
                        },
                      },
                      b.streamId ? t('resetStreamBreaker') : t('resetBreaker'),
                    ),
                  ),
                ),
              )
            : null,
          stats
            ? h(
                'div',
                { className: 'dsh-gcg-grid', style: { marginBottom: 12 } },
                h('div', { className: 'dsh-gcg-card' }, h('div', { className: 'dsh-gcg-muted', style: { fontSize: 11 } }, 'HIT / MISS / DROP'), h('div', { style: { fontSize: 18, fontWeight: 600 } }, `${stats.hits} / ${stats.misses} / ${stats.partialDrops}`)),
                h('div', { className: 'dsh-gcg-card' }, h('div', { className: 'dsh-gcg-muted', style: { fontSize: 11 } }, 'Estimated Saved'), h('div', { className: 'dsh-gcg-val-hit', style: { fontSize: 18, fontWeight: 600 } }, `$${stats.estimatedSavedUsd.toFixed(4)}`)),
                h('div', { className: 'dsh-gcg-card' }, h('div', { className: 'dsh-gcg-muted', style: { fontSize: 11 } }, 'Estimated Wasted'), h('div', { className: stats.totalWastedUsd > 0 ? 'dsh-gcg-val-err' : '', style: { fontSize: 18, fontWeight: 600 } }, `$${Number(stats.totalWastedUsd ?? 0).toFixed(4)}`)),
                h('div', { className: 'dsh-gcg-card' }, h('div', { className: 'dsh-gcg-muted', style: { fontSize: 11 } }, 'Total Spend'), h('div', { style: { fontSize: 18, fontWeight: 600 } }, `$${stats.estimatedActualUsd.toFixed(4)}`)),
              )
            : null,
          h(
            'div',
            { className: 'dsh-gcg-card' },
            h('div', { style: { fontWeight: 600, marginBottom: 8 } }, `归因告警记录 (${alerts.length})`),
            alerts.length === 0
              ? h('div', { className: 'dsh-gcg-muted' }, t('noAlerts'))
              : alerts.slice(0, 6).map((a) =>
                  h(
                    'div',
                    {
                      key: a.callSeq,
                      className: 'dsh-gcg-card is-error',
                      style: { padding: '8px 10px', marginBottom: 8 },
                    },
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                      h(
                        'span',
                        null,
                        h('span', { className: badgeClass(a.classification) }, a.classification),
                        ` #${a.callSeq}${a.chatAnchor ? ` [${a.chatAnchor}]` : ''} · ${a.model} · ${a.hitRatePct}% (${a.cachedTokens}/${a.promptTokens})${a.idleSeconds != null ? ` · 闲置 ${formatIdleTime(a.idleSeconds)}` : ''} · ${a.reasons.join(', ')}`,
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-gcg-btn primary',
                          onClick: () => void copyText(a.aiHandoffPrompt, a.callSeq),
                        },
                        s.copiedSeq === a.callSeq ? t('copiedAiPrompt') : t('copyAiPrompt'),
                      ),
                    ),
                    a.hints?.length
                      ? h(
                          'ul',
                          { className: 'dsh-gcg-muted', style: { margin: '6px 0 0 18px', fontSize: 12 } },
                          a.hints.map((hint, idx) => h('li', { key: idx }, hint)),
                        )
                      : null,
                  ),
                ),
          ),
          h(
            'div',
            { className: 'dsh-gcg-card' },
            h('div', { style: { fontWeight: 600, marginBottom: 8 } }, `最近请求明细 (${history.length})`),
            history.length === 0
              ? h('div', { className: 'dsh-gcg-muted' }, t('noHistory'))
              : history.map((item) =>
                  h(
                    'div',
                    {
                      key: item.callSeq,
                      className: 'dsh-gcg-row-divider',
                      style: {
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '6px 0',
                        fontSize: 12,
                        gap: 8,
                      },
                    },
                      h(
                        'div',
                        null,
                        h('span', { className: badgeClass(item.classification) }, item.classification),
                        ` #${item.callSeq} [${item.chatAnchor || item.streamId}] ${item.model} | prompt=${item.usage.promptTokens} cached=${item.usage.cachedTokens} (${item.hitRatePct}%) tools=${item.toolsCount} msgs=${item.contentsCount}${item.idleSeconds != null ? ` · 闲置 ${formatIdleTime(item.idleSeconds)}` : ''}`,
                        item.attribution?.reasons?.length ? ` · ${item.attribution.reasons.join(',')}` : '',
                      ),
                    item.aiHandoffPrompt
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-gcg-btn',
                            onClick: () => void copyText(item.aiHandoffPrompt, item.callSeq),
                          },
                          s.copiedSeq === item.callSeq ? '✓' : 'AI 报告',
                        )
                      : null,
                  ),
                ),
          ),
        ),
      );

      return h(react.Fragment, null, toastEl, drawerEl);
    }

    function BundleConfigView(face) {
      const { t, loadInfo, saveConfig, resetDefaults, revealDataDir, clearHistory, resetBreaker, testQqAlert } = face;
      const [info, setInfo] = react.useState(null);
      const [form, setForm] = react.useState(null);
      const [statusMsg, setStatusMsg] = react.useState('');
      const [errMsg, setErrMsg] = react.useState('');

      const reload = react.useCallback(async () => {
        try {
          setErrMsg('');
          const res = await loadInfo();
          setInfo(res);
          const ac = res.activeConfig ?? {};
          const qq = ac.qqAlert ?? {};
          const cb = ac.circuitBreaker ?? {};
          setForm({
            hostsText: (ac.hosts ?? ['*']).join(', '),
            endpointsText: (ac.endpoints ?? [':generateContent', ':streamGenerateContent']).join(', '),
            relayUnwrapText: (ac.relayUnwrap ?? ['/bili/']).join(', '),
            minCacheTokens: Number(ac.minCacheTokens ?? 4096),
            tailAllowanceTokens: Number(ac.tailAllowanceTokens ?? 2200),
            dropAlertThresholdTokens: Number(ac.dropAlertThresholdTokens ?? 512),
            alertOnMiss: ac.alertOnMiss !== false,
            alertOnPartialDrop: ac.alertOnPartialDrop !== false,
            persistAlerts: ac.persistAlerts !== false,
            maxHistoryEntries: Number(ac.maxHistoryEntries ?? 80),
            includeContentPreviews: ac.includeContentPreviews !== false,
            log: ac.log !== false,
            stabilizeSafetyOrder: Boolean(ac.guardrails?.stabilizeSafetyOrder),
            stabilizeToolOrder: Boolean(ac.guardrails?.stabilizeToolOrder),
            canonicalizeConfigKeys: Boolean(ac.guardrails?.canonicalizeConfigKeys),
            uncachedInputPer1M: Number(ac.pricing?.uncachedInputPer1M ?? 0.75),
            cachedInputPer1M: Number(ac.pricing?.cachedInputPer1M ?? 0.075),
            outputPer1M: Number(ac.pricing?.outputPer1M ?? 3.75),
            qqEnabled: qq.enabled !== false,
            qqAutoDetectAurabot: qq.autoDetectAurabot !== false,
            qqRespectDryRun: qq.respectDryRun !== false,
            qqNotifyOn: qq.notifyOn ?? 'spike_or_consecutive',
            qqConsecutiveMisses: Number(qq.consecutiveMisses ?? 2),
            qqSingleMissWasteUsd: Number(qq.singleMissWasteUsd ?? 0.02),
            qqLargePromptTokens: Number(qq.largePromptTokens ?? 25000),
            qqCooldownSeconds: Number(qq.cooldownSeconds ?? 120),
            qqOwnerQQ: qq.ownerQQ ?? '',
            qqOnebotHttpUrl: qq.onebotHttpUrl ?? '',
            qqOnebotHttpToken: qq.onebotHttpToken ?? '',
            cbEnabled: Boolean(cb.enabled),
            cbConsecutiveMisses: Number(cb.consecutiveMisses ?? 3),
            cbMinPromptTokens: Number(cb.minPromptTokens ?? 25000),
            cbMaxSingleWasteUsd: Number(cb.maxSingleWasteUsd ?? 0.10),
            cbAutoResetMinutes: Number(cb.autoResetMinutes ?? 0),
          });
        } catch (error) {
          setErrMsg(String(error?.message ?? error));
        }
      }, [loadInfo]);

      react.useEffect(() => {
        void reload();
      }, [reload]);

      const onSave = async () => {
        if (!form) return;
        try {
          setErrMsg('');
          setStatusMsg('');
          const splitCsv = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
          const candidate = {
            hosts: splitCsv(form.hostsText),
            endpoints: splitCsv(form.endpointsText),
            relayUnwrap: splitCsv(form.relayUnwrapText),
            minCacheTokens: Number(form.minCacheTokens),
            tailAllowanceTokens: Number(form.tailAllowanceTokens),
            dropAlertThresholdTokens: Number(form.dropAlertThresholdTokens),
            alertOnMiss: Boolean(form.alertOnMiss),
            alertOnPartialDrop: Boolean(form.alertOnPartialDrop),
            persistAlerts: Boolean(form.persistAlerts),
            maxHistoryEntries: Number(form.maxHistoryEntries),
            includeContentPreviews: Boolean(form.includeContentPreviews),
            log: Boolean(form.log),
            guardrails: {
              stabilizeSafetyOrder: Boolean(form.stabilizeSafetyOrder),
              stabilizeToolOrder: Boolean(form.stabilizeToolOrder),
              canonicalizeConfigKeys: Boolean(form.canonicalizeConfigKeys),
            },
            pricing: {
              uncachedInputPer1M: Number(form.uncachedInputPer1M),
              cachedInputPer1M: Number(form.cachedInputPer1M),
              outputPer1M: Number(form.outputPer1M),
            },
            qqAlert: {
              enabled: Boolean(form.qqEnabled),
              autoDetectAurabot: Boolean(form.qqAutoDetectAurabot),
              respectDryRun: Boolean(form.qqRespectDryRun),
              notifyOn: String(form.qqNotifyOn),
              consecutiveMisses: Number(form.qqConsecutiveMisses),
              singleMissWasteUsd: Number(form.qqSingleMissWasteUsd),
              largePromptTokens: Number(form.qqLargePromptTokens),
              cooldownSeconds: Number(form.qqCooldownSeconds),
              ownerQQ: String(form.qqOwnerQQ ?? '').trim(),
              onebotHttpUrl: String(form.qqOnebotHttpUrl ?? '').trim(),
              onebotHttpToken: String(form.qqOnebotHttpToken ?? '').trim(),
            },
            circuitBreaker: {
              enabled: Boolean(form.cbEnabled),
              consecutiveMisses: Number(form.cbConsecutiveMisses),
              minPromptTokens: Number(form.cbMinPromptTokens),
              maxSingleWasteUsd: Number(form.cbMaxSingleWasteUsd),
              autoResetMinutes: Number(form.cbAutoResetMinutes),
            },
          };
          await saveConfig(candidate);
          setStatusMsg(t('savedOk'));
          await reload();
        } catch (error) {
          setErrMsg(String(error?.message ?? error));
        }
      };

      if (!form) {
        return h('div', { className: 'dsh-gcg-page' }, errMsg ? h('div', { style: { color: '#ef4444' } }, errMsg) : 'Loading...');
      }

      const snap = info?.snapshot;
      const checkRow = (key, label, hint) =>
        h(
          'label',
          { style: { display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 8, cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: Boolean(form[key]),
            onChange: (ev) => setForm({ ...form, [key]: ev.target.checked }),
          }),
          h(
            'div',
            null,
            h('div', { style: { fontWeight: 600 } }, label),
            hint ? h('div', { className: 'dsh-gcg-muted', style: { fontSize: 12 } }, hint) : null,
          ),
        );

      return h(
        'div',
        { className: 'dsh-gcg-page' },
        h(
          'div',
          { className: 'dsh-gcg-card' },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 } },
            h(
              'div',
              null,
              h('div', { style: { fontWeight: 600, fontSize: 15 } }, `${t('pluginTitle')} v${info?.version ?? ''}`),
              h('div', { className: 'dsh-gcg-muted', style: { fontSize: 12 } }, t('pluginSubtitle')),
            ),
            h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gcg-btn primary',
                  onClick: () => {
                    store.drawerOpen = true;
                    void refreshSnapshot();
                    notify();
                  },
                },
                t('drawerTitle'),
              ),
              h('button', { type: 'button', className: 'dsh-gcg-btn', onClick: () => void revealDataDir() }, t('openDataDir')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gcg-btn',
                  onClick: async () => {
                    await clearHistory();
                    await reload();
                  },
                },
                t('clearHistory'),
              ),
            ),
          ),
          snap
            ? h(
                'div',
                { className: 'dsh-gcg-muted', style: { marginTop: 10, fontSize: 12 } },
                `HIT: ${snap.stats.hits} | MISS: ${snap.stats.misses} | DROP: ${snap.stats.partialDrops} | Cached: ${snap.stats.totalCachedTokens.toLocaleString()} tokens | Saved: $${snap.stats.estimatedSavedUsd.toFixed(4)}`,
              )
            : null,
        ),
        errMsg ? h('div', { className: 'dsh-gcg-val-err', style: { fontWeight: 600 } }, errMsg) : null,
        statusMsg ? h('div', { className: 'dsh-gcg-val-hit', style: { fontWeight: 600 } }, statusMsg) : null,
        h(
          'div',
          { className: 'dsh-gcg-card' },
          h('div', { style: { fontWeight: 600, marginBottom: 8 } }, '监听范围与阈值'),
          h(
            'div',
            { className: 'dsh-gcg-grid' },
            h('div', { className: 'dsh-gcg-field' }, h('span', null, 'Hosts (* 表示全部匹配端点的主机)'), h('input', { className: 'dsh-gcg-input', value: form.hostsText, onChange: (e) => setForm({ ...form, hostsText: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, 'Endpoints (逗号分隔)'), h('input', { className: 'dsh-gcg-input', value: form.endpointsText, onChange: (e) => setForm({ ...form, endpointsText: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, 'Relay Unwrap 前缀'), h('input', { className: 'dsh-gcg-input', value: form.relayUnwrapText, onChange: (e) => setForm({ ...form, relayUnwrapText: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '隐式缓存门槛 minCacheTokens'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.minCacheTokens, onChange: (e) => setForm({ ...form, minCacheTokens: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '尾部重算容差 tailAllowanceTokens'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.tailAllowanceTokens, onChange: (e) => setForm({ ...form, tailAllowanceTokens: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '缩水告警阈值 dropAlertThresholdTokens'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.dropAlertThresholdTokens, onChange: (e) => setForm({ ...form, dropAlertThresholdTokens: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '内存保留条数 maxHistoryEntries (10-2000)'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.maxHistoryEntries, onChange: (e) => setForm({ ...form, maxHistoryEntries: e.target.value }) })),
          ),
        ),
        snap?.diagnostics?.parameterOrderWarning
          ? h(
              'div',
              { className: 'dsh-gcg-card is-warn', style: { fontSize: 12 } },
              '⚠ 检测到 dsh-gemini-parameter 在本插件之前加载，它动态注入的 safetySettings / officialParams 会发生在缓存指纹采集之后；建议在 profile package.json 的 dsh.profile.bundles 里将 dsh-gemini-cache-guard 放到 dsh-gemini-parameter 前面。',
            )
          : null,
        h(
          'div',
          { className: 'dsh-gcg-card' },
          h('div', { style: { fontWeight: 700, marginBottom: 8 } }, '防碎缓存护栏（默认全关 = 100% 原样零改动透传）'),
          checkRow('stabilizeSafetyOrder', '稳定 safetySettings 顺序（0 语义副作用，按需开启）', '按 category 排序；默认关闭以免重排 dsh-gemini-parameter 的已有顺序。仅当归因报 SAFETY_SETTINGS_CHANGED 时建议开启。'),
          checkRow('stabilizeToolOrder', '稳定 tools.functionDeclarations 顺序（极低副作用）', '按工具名排序，防止多插件异步加载或热重载引起数组微调导致碎缓存。首次开启会触发一次前缀重建。'),
          checkRow('canonicalizeConfigKeys', '规范化 generationConfig / toolConfig 键序（极低副作用）', '递归按字母排布配置键序，避免中间件重序列化键顺序抖动。'),
        ),
        h(
          'div',
          { className: 'dsh-gcg-card' },
          h('div', { style: { fontWeight: 700, marginBottom: 8 } }, '告警与日志'),
          checkRow('alertOnMiss', '命中归零 (MISS) 时弹窗与报错', '前轮已跨门槛但本轮 cachedContentTokenCount === 0 时立即输出归因报告。'),
          checkRow('alertOnPartialDrop', '缓存大幅缩水 (PARTIAL_DROP) 时报错', '命中数明显低于上轮前缀窗口时发出告警。'),
          checkRow('persistAlerts', '持久化告警日志到 alerts.jsonl', '方便直接喂给 AI 分析，不阻塞任何模型请求。'),
          checkRow('includeContentPreviews', '归因 Diff 中包含分叉位置上下文摘要', '精确定位首个变化字符前后约 90 字符；追求极端隐私可关闭。'),
          checkRow('log', '每次请求打印摘要 info 日志', null),
        ),
        h(
          'div',
          { className: 'dsh-gcg-card' },
          h('div', { style: { fontWeight: 700, marginBottom: 8 } }, '费用估算单价 (USD / 1M tokens)'),
          h(
            'div',
            { className: 'dsh-gcg-grid' },
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '原价输入 uncachedInputPer1M'), h('input', { className: 'dsh-gcg-input', type: 'number', step: '0.001', value: form.uncachedInputPer1M, onChange: (e) => setForm({ ...form, uncachedInputPer1M: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '缓存读取 cachedInputPer1M'), h('input', { className: 'dsh-gcg-input', type: 'number', step: '0.001', value: form.cachedInputPer1M, onChange: (e) => setForm({ ...form, cachedInputPer1M: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '输出单价 outputPer1M'), h('input', { className: 'dsh-gcg-input', type: 'number', step: '0.001', value: form.outputPer1M, onChange: (e) => setForm({ ...form, outputPer1M: e.target.value }) })),
          ),
        ),
        h(
          'div',
          { className: 'dsh-gcg-card' },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
            h('div', { style: { fontWeight: 700 } }, 'QQ 直连告警（0 token，不写进对话或记忆）'),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-gcg-btn',
                onClick: async () => {
                  setErrMsg('');
                  setStatusMsg('');
                  const r = await testQqAlert();
                  if (r?.ok) setStatusMsg(`已向 QQ ${r.target} 发送测试告警 (${r.httpUrl})`);
                  else setErrMsg(`QQ 测试告警失败: ${r?.reason ?? '未知错误'}`);
                },
              },
              t('testQqAlert'),
            ),
          ),
          checkRow('qqEnabled', '启用 QQ 私信告警', '失效/连碎时直接通过 SnowLuma / OneBot HTTP 给主人发警告，不碰 Aurabot 对话和记忆库。'),
          checkRow('qqAutoDetectAurabot', '自动读取 Aurabot 主人 QQ 与 SnowLuma 地址', '开启后无需手填，自动读取 plugins-data/aurabot/config.json。'),
          checkRow('qqRespectDryRun', 'Aurabot 处于「试运行 (dryRun)」时不发真 QQ 消息', null),
          h(
            'div',
            { className: 'dsh-gcg-grid' },
            h(
              'div',
              { className: 'dsh-gcg-field' },
              h('span', null, '触发模式 notifyOn'),
              h(
                'select',
                { className: 'dsh-gcg-input', value: form.qqNotifyOn, onChange: (e) => setForm({ ...form, qqNotifyOn: e.target.value }) },
                h('option', { value: 'spike_or_consecutive' }, '连碎或大额单次浪费才发 (防刷屏)'),
                h('option', { value: 'every_miss' }, '每次 MISS 都发 (受冷却限制)'),
                h('option', { value: 'every_alert' }, '每次 MISS / 缩水都发'),
                h('option', { value: 'breaker_only' }, '仅熔断触发时发'),
              ),
            ),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '连续 MISS 次数阈值'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.qqConsecutiveMisses, onChange: (e) => setForm({ ...form, qqConsecutiveMisses: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '单轮多花即报阈值 (USD)'), h('input', { className: 'dsh-gcg-input', type: 'number', step: '0.005', value: form.qqSingleMissWasteUsd, onChange: (e) => setForm({ ...form, qqSingleMissWasteUsd: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '大上下文 MISS 即报 (tokens)'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.qqLargePromptTokens, onChange: (e) => setForm({ ...form, qqLargePromptTokens: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '防刷屏冷却 (秒)'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.qqCooldownSeconds, onChange: (e) => setForm({ ...form, qqCooldownSeconds: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '覆盖主人 QQ (可选)'), h('input', { className: 'dsh-gcg-input', placeholder: '留空自动读 Aurabot', value: form.qqOwnerQQ, onChange: (e) => setForm({ ...form, qqOwnerQQ: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '覆盖 OneBot HTTP 地址 (可选)'), h('input', { className: 'dsh-gcg-input', placeholder: '例 http://127.0.0.1:3000', value: form.qqOnebotHttpUrl, onChange: (e) => setForm({ ...form, qqOnebotHttpUrl: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '覆盖 HTTP Token (可选)'), h('input', { className: 'dsh-gcg-input', type: 'password', value: form.qqOnebotHttpToken, onChange: (e) => setForm({ ...form, qqOnebotHttpToken: e.target.value }) })),
          ),
        ),
        h(
          'div',
          { className: 'dsh-gcg-card' },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
            h('div', { style: { fontWeight: 700 } }, '紧急止损熔断开关（可选，拦截高费率连碎）'),
            snap?.breakerState?.tripped
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-gcg-btn danger',
                    onClick: async () => {
                      await resetBreaker();
                      setStatusMsg('熔断已解除');
                      await reload();
                    },
                  },
                  t('resetBreaker'),
                )
              : null,
          ),
          checkRow('cbEnabled', '启用连续失效自动熔断（默认关）', '触发后将直接阻断下一轮大上下文请求并报错，防止 10x 原价连烧；需点「解除熔断」或等冷却自动恢复。'),
          h(
            'div',
            { className: 'dsh-gcg-grid' },
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '连续 MISS 熔断次数'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.cbConsecutiveMisses, onChange: (e) => setForm({ ...form, cbConsecutiveMisses: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '最低上下文门槛 (tokens)'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.cbMinPromptTokens, onChange: (e) => setForm({ ...form, cbMinPromptTokens: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '单轮多花熔断上限 (USD)'), h('input', { className: 'dsh-gcg-input', type: 'number', step: '0.01', value: form.cbMaxSingleWasteUsd, onChange: (e) => setForm({ ...form, cbMaxSingleWasteUsd: e.target.value }) })),
            h('div', { className: 'dsh-gcg-field' }, h('span', null, '自动恢复时间 (分钟，0=仅手动)'), h('input', { className: 'dsh-gcg-input', type: 'number', value: form.cbAutoResetMinutes, onChange: (e) => setForm({ ...form, cbAutoResetMinutes: e.target.value }) })),
          ),
        ),
        snap?.latestAlert
          ? h(
              'div',
              { className: 'dsh-gcg-card is-error' },
              h(
                'div',
                { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                h('div', { style: { fontWeight: 600 } }, `最近一次异常告警: #${snap.latestAlert.callSeq} ${snap.latestAlert.classification} (${snap.latestAlert.reasons.join(', ')})`),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-gcg-btn primary',
                    onClick: () => void copyText(snap.latestAlert.aiHandoffPrompt, snap.latestAlert.callSeq),
                  },
                  t('copyAiPrompt'),
                ),
              ),
              snap.latestAlert.hints?.length
                ? h(
                    'ul',
                    { style: { margin: '6px 0 0 18px', fontSize: 12 } },
                    snap.latestAlert.hints.map((hint, idx) => h('li', { key: idx }, hint)),
                  )
                : null,
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: 10 } },
          h('button', { type: 'button', className: 'dsh-gcg-btn primary', onClick: () => void onSave() }, t('saveConfig')),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-gcg-btn',
              onClick: async () => {
                await resetDefaults();
                setStatusMsg(t('savedOk'));
                await reload();
              },
            },
            t('resetDefaults'),
          ),
        ),
      );
    }

    const inject = ['slots', 'locale', 'remote'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-gemini-cache-guard: dictionaries');
      const t = ctx.locale.bind(NS);
      const mount = ctx.remote.$mount(CONTRIBUTION);

      const callRemote = async (method, ...args) => {
        await mount;
        const remote = ctx.get(`remote.${SERVICE}`);
        if (!remote || typeof remote !== 'object') {
          throw new Error(`Remote service ${SERVICE} unavailable`);
        }
        const result = await remote[method](...args);
        if (!result || result.ok !== true) {
          throw new Error(String(result?.error?.message ?? result?.error ?? `RPC ${method} failed`));
        }
        return result.value;
      };

      const face = () => ({
        t,
        loadInfo: () => callRemote('getInfo'),
        saveConfig: (cfg) => callRemote('saveConfig', cfg),
        resetDefaults: () => callRemote('resetDefaults'),
        clearHistory: () => callRemote('clearHistory'),
        resetBreaker: () => callRemote('resetBreaker'),
        testQqAlert: () => callRemote('testQqAlert'),
        revealDataDir: () => callRemote('revealDataDir'),
      });

      const SidebarPillEntry = (props) => h(SidebarCachePill, { ...props, t });
      const OverlayEntry = () => h(OverlayHost, { t });

      const styleEl = typeof document !== 'undefined' ? document.createElement('style') : null;
      if (styleEl) {
        styleEl.textContent = CSS_TEXT;
        document.head.appendChild(styleEl);
      }

      const offStyle = () => {
        try { styleEl?.remove(); } catch { /* ignore */ }
      };

      ctx.slots.inject(SIDEBAR_SLOT, () => {
        const reg = ctx.slots.register(
          { name: SIDEBAR_SLOT, id: 'gemini-cache-guard', order: 1 },
          SidebarPillEntry,
        );
        return () => { if (typeof reg === 'function') reg(); };
      });

      ctx.slots.inject(OVERLAY_SLOT, () => {
        const reg = ctx.slots.register(
          { name: OVERLAY_SLOT, id: 'gemini-cache-guard.overlay', locale: NS },
          OverlayEntry,
        );
        return () => { if (typeof reg === 'function') reg(); };
      });

      ctx.slots.inject(CONFIG_SLOT, () => {
        const reg = ctx.slots.register(
          { name: CONFIG_SLOT, key: PACKAGE_NAME, locale: NS, inject: face },
          BundleConfigView,
        );
        return () => { if (typeof reg === 'function') reg(); };
      });

      return () => {
        offStyle();
      };
    }

    bundleModule.exports.NS = NS;
    bundleModule.exports.inject = inject;
    bundleModule.exports.apply = apply;
    bundleModule.exports.__internals = { zh, en, CONTRIBUTION, PACKAGE_NAME, SERVICE, store, ingestPayload };
    return bundleModule.exports;
  },
});
