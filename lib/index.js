/**
 * dsh-gemini-cache-guard — Host entry.
 *
 * Wraps `globalThis.fetch` non-destructively to monitor Gemini implicit
 * caching (`usageMetadata.cachedContentTokenCount`), attribute cache misses
 * and drops to exact prefix diffs + DSH events, emit actionable error logs
 * & AI-handoff prompts, and apply optional low/zero-side-effect guardrails.
 */

import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  PACKAGE_NAME,
  extractModelFromUrl,
  isPlainObject,
  mergeConfigs,
  normalizeConfig,
  readBodyText,
  resolveDataDir,
  resolveUrl,
  matchesUrl,
  resolveDshHome,
} from './config.js';
import { extractUsageFromResponse } from './sse-reader.js';
import { CacheGuardEngine, applyGuardrails } from './analyzer.js';
import { createQqNotifier } from './qq-notifier.js';

export const name = 'gemini-cache-guard';
export const inject = [];

export class GeminiCacheBreakerError extends Error {
  constructor(message, breaker) {
    super(message);
    this.name = 'GeminiCacheBreakerError';
    this.code = 'GEMINI_CACHE_BREAKER_TRIPPED';
    this.breaker = breaker;
  }
}

const { version: VERSION } = createRequire(import.meta.url)('../package.json');

export function createCacheGuardFetch(baseFetch, initialConfig, hooks = {}) {
  let config = normalizeConfig(initialConfig);
  const engine = new CacheGuardEngine(config, {
    initialStats: hooks.initialStats,
    parameterOrderWarning: hooks.parameterOrderWarning,
  });

  function setConfig(nextConfig) {
    config = normalizeConfig(nextConfig);
    engine.updateConfig(config);
    return config;
  }

  function getConfig() {
    return config;
  }

  function finishRecord(pending, outcome) {
    const { record, isAlert, stream, breakerTrippedNow } = engine.completeRequest(pending, outcome);
    try {
      hooks.onComplete?.(record, isAlert, { stream, breakerTrippedNow });
    } catch { /* never let observer hook break caller */ }
    return { record, isAlert, stream, breakerTrippedNow };
  }

  async function cacheGuardFetch(input, init) {
    const rawUrl = resolveUrl(input);
    const requestLike = typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
    const method = String(init?.method ?? requestLike?.method ?? 'GET').toUpperCase();

    if (rawUrl === undefined || method !== 'POST') {
      return baseFetch(input, init);
    }

    const match = matchesUrl(rawUrl, config);
    if (!match.matched) {
      return baseFetch(input, init);
    }

    let parsedBody = null;
    try {
      const bodyText = await readBodyText(init?.body, requestLike);
      if (bodyText !== null) {
        const candidate = JSON.parse(bodyText);
        if (isPlainObject(candidate)) parsedBody = candidate;
      }
    } catch {
      parsedBody = null;
    }

    if (parsedBody === null || !Array.isArray(parsedBody.contents)) {
      return baseFetch(input, init);
    }

    const guardrailResult = applyGuardrails(parsedBody, config.guardrails);
    const effectiveBody = guardrailResult.body;
    const model = extractModelFromUrl(match.effectiveUrl);
    let dshSessionId = '';
    try {
      dshSessionId = typeof hooks.resolveSessionId === 'function' ? String(hooks.resolveSessionId() || '') : '';
    } catch {
      dshSessionId = '';
    }

    const pending = engine.beginRequest(effectiveBody, {
      model,
      host: match.host,
      effectiveUrl: match.effectiveUrl,
      unwrappedRelay: match.unwrappedRelay,
      appliedGuardrails: guardrailResult.applied,
      dshSessionId,
    });

    const breakerCheck = engine.checkPreflightBreaker(pending.stream.id);
    if (breakerCheck.blocked) {
      const msg = `[gemini-cache-guard] 熔断保护已触发，拦截高费率请求：${breakerCheck.breaker.reason}。请在 DSH 插件面板点击「解除熔断」后再继续。`;
      try { hooks.onBreakerBlocked?.(breakerCheck.breaker, msg); } catch { /* ignore */ }
      throw new GeminiCacheBreakerError(msg, breakerCheck.breaker);
    }

    let fetchPromise;
    if (guardrailResult.changed) {
      const headers = new Headers(init?.headers ?? requestLike?.headers);
      headers.delete('content-length');
      const options = { ...(init ?? {}), headers, body: JSON.stringify(effectiveBody) };
      if (requestLike !== undefined) {
        fetchPromise = baseFetch(new Request(requestLike, options));
      } else {
        fetchPromise = baseFetch(input, options);
      }
    } else {
      // Zero-touch pass-through: keep caller's input & init byte-for-byte untouched
      fetchPromise = baseFetch(input, init);
    }

    const completion = fetchPromise.then(
      (response) => {
        const bg = extractUsageFromResponse(response).then(
          (outcome) => finishRecord(pending, outcome),
          (err) => finishRecord(pending, {
            status: response?.status ?? 0,
            usageMetadata: null,
            errorText: err instanceof Error ? err.message : String(err),
          }),
        );
        return { response, background: bg };
      },
      (error) => {
        finishRecord(pending, {
          status: 0,
          usageMetadata: null,
          errorText: error instanceof Error ? error.message : String(error),
        });
        throw error;
      },
    );

    const { response } = await completion;
    return response;
  }

  return {
    fetch: cacheGuardFetch,
    engine,
    setConfig,
    getConfig,
  };
}

function rejectUntrustedRequest(ctx, req, res) {
  const connection = Reflect.get(ctx, 'connection');
  if (!connection || typeof connection.requestRejection !== 'function') return false;
  const status = connection.requestRejection(req);
  if (status === undefined) return false;
  res.statusCode = status;
  res.end();
  return true;
}

function readOptionalJsonBody(req, maxBytes = 4096) {
  if (req && isPlainObject(req.body)) return Promise.resolve(req.body);
  if (!req || typeof req.on !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    req.on('data', (chunk) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      size += buf.length;
      if (size <= maxBytes) chunks.push(buf);
    });
    req.on('end', () => {
      if (chunks.length === 0 || size > maxBytes) return finish(null);
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        finish(isPlainObject(parsed) ? parsed : null);
      } catch {
        finish(null);
      }
    });
    req.on('error', () => finish(null));
  });
}

export function apply(ctx, rawConfig) {
  const baseFetch = globalThis.fetch;
  let disposed = false;
  const parameterOrderWarning = baseFetch?.name === 'geminiSafetyFetch';
  const logger = ctx.logger ?? console;
  const emit = (level) => (message) => {
    try {
      const fn = logger?.[level];
      if (typeof fn === 'function') fn.call(logger, message);
      else console.error(message);
    } catch { /* ignore */ }
  };

  const baseConfig = normalizeConfig(rawConfig);
  const dataDir = resolveDataDir();
  const overrideConfigPath = join(dataDir, 'config.json');
  const alertsFilePath = join(dataDir, 'alerts.jsonl');
  const statsFilePath = join(dataDir, 'stats.json');

  let activeConfig = baseConfig;
  if (existsSync(overrideConfigPath)) {
    try {
      const override = JSON.parse(readFileSync(overrideConfigPath, 'utf8'));
      activeConfig = mergeConfigs(baseConfig, override);
    } catch (error) {
      emit('warn')(`[gemini-cache-guard] failed to read override config (${overrideConfigPath}): ${String(error?.message ?? error)}`);
    }
  }

  let initialStats = null;
  if (existsSync(statsFilePath)) {
    try {
      initialStats = JSON.parse(readFileSync(statsFilePath, 'utf8'));
    } catch { /* start fresh if stats.json is malformed */ }
  }

  if (typeof baseFetch !== 'function') {
    emit('warn')('[gemini-cache-guard] globalThis.fetch is unavailable; plugin stays inactive');
    return;
  }

  const sseClients = new Set();
  const broadcastUpdate = () => {
    const payload = JSON.stringify({
      type: 'snapshot',
      version: VERSION,
      activeConfig,
      snapshot: guard.engine.getSnapshot(),
    });
    for (const res of sseClients) {
      try {
        res.write(`event: update\ndata: ${payload}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  let writeChain = Promise.resolve();
  const persistAlert = (record) => {
    writeChain = writeChain.then(async () => {
      if (disposed) return;
      await mkdir(dataDir, { recursive: true });
      const line = JSON.stringify({
        at: record.startedAtIso,
        seq: record.callSeq,
        streamId: record.streamId,
        model: record.model,
        classification: record.classification,
        usage: record.usage,
        hitRatePct: Number(record.hitRatePct.toFixed(1)),
        reasons: record.attribution?.reasons ?? [],
        hints: record.attribution?.hints ?? [],
        aiHandoffPrompt: record.aiHandoffPrompt,
      }) + '\n';
      await appendFile(alertsFilePath, line, 'utf8');
    }).catch((err) => {
      emit('warn')(`[gemini-cache-guard] alert log write failed: ${String(err?.message ?? err)}`);
    });
  };
  const persistStats = () => {
    const statsSnapshot = JSON.stringify(guard.engine.exportStats(), null, 2) + '\n';
    writeChain = writeChain.then(async () => {
      if (disposed) return;
      await mkdir(dataDir, { recursive: true });
      await writeFile(statsFilePath, statsSnapshot, 'utf8');
    }).catch((err) => {
      emit('warn')(`[gemini-cache-guard] stats persist failed: ${String(err?.message ?? err)}`);
    });
  };

  const qqNotifier = createQqNotifier({
    getConfig: () => guard.getConfig(),
    fetchImpl: baseFetch,
    logger,
    dshHome: resolveDshHome(),
  });

  const resolveDshSessionId = () => {
    try {
      const agents = ctx.get?.('agents');
      const initiator = typeof agents?.currentInitiator === 'function' ? agents.currentInitiator() : undefined;
      return initiator?.session?.id ? String(initiator.session.id) : '';
    } catch {
      return '';
    }
  };

  const guard = createCacheGuardFetch(baseFetch, activeConfig, {
    initialStats,
    parameterOrderWarning,
    resolveSessionId: resolveDshSessionId,
    onBreakerBlocked(_breaker, msg) {
      emit('error')(msg);
      broadcastUpdate();
    },
    onComplete(record, isAlert, extra = {}) {
      broadcastUpdate();
      const cfg = guard.getConfig();
      const u = record.usage;
      persistStats();

      if (record.classification === 'ERROR' || record.classification === 'NO_USAGE_METADATA') {
        emit('warn')(
          `[gemini-cache-guard] #${record.callSeq} ${record.classification} model=${record.model} status=${record.status} `
          + `${record.errorText ? `err=${record.errorText}` : 'no usageMetadata in response'}`,
        );
      } else if (isAlert || extra.breakerTrippedNow) {
        const reasons = record.attribution?.reasons?.join(',') || 'UNKNOWN';
        const hint = record.attribution?.hints?.[0] || '';
        emit('error')(
          `[gemini-cache-guard] #${record.callSeq} ${record.classification} (${record.hitRatePct.toFixed(1)}%) `
          + `prompt=${u.promptTokens} cached=${u.cachedTokens} uncached=${u.uncachedTokens} wasted=$${record.cost.wastedUsd.toFixed(4)} `
          + `reasons=[${reasons}]${extra.breakerTrippedNow ? ' [BREAKER TRIPPED]' : ''} ${hint}`,
        );
        if (cfg.persistAlerts) persistAlert(record);
      } else if (cfg.log) {
        emit('info')(
          `[gemini-cache-guard] #${record.callSeq} ${record.classification} (${record.hitRatePct.toFixed(1)}%) `
          + `model=${record.model} prompt=${u.promptTokens} cached=${u.cachedTokens} uncached=${u.uncachedTokens}`,
        );
      }

      if (isAlert || extra.breakerTrippedNow) {
        void qqNotifier.maybeNotify({
          record,
          snapshot: guard.engine.getSnapshot(),
          stream: extra.stream,
          breakerTripped: Boolean(extra.breakerTrippedNow),
        }).catch(() => {});
      }
    },
  });

  globalThis.fetch = guard.fetch;
  ctx.effect(() => () => {
    if (globalThis.fetch === guard.fetch) globalThis.fetch = baseFetch;
  }, 'gemini-cache-guard:fetch');

  emit('info')(
    `[gemini-cache-guard] v${VERSION} active - hosts=${activeConfig.hosts.join(',')} `
    + `minCacheTokens=${activeConfig.minCacheTokens} tailAllowance=${activeConfig.tailAllowanceTokens} `
    + `guardrails=[safety:${activeConfig.guardrails.stabilizeSafetyOrder},tools:${activeConfig.guardrails.stabilizeToolOrder},keys:${activeConfig.guardrails.canonicalizeConfigKeys}]`,
  );
  if (parameterOrderWarning) {
    emit('warn')(
      '[gemini-cache-guard] 检测到 dsh-gemini-parameter 在本插件之前加载（包裹在更内层），建议在 profile bundles 中将 dsh-gemini-cache-guard 置于其前面以完整监控注入参数。',
    );
  }

  // Observe DSH session lifecycle events (non-fatal if plugin runs in reduced host)
  try {
    if (typeof ctx.on === 'function') {
      const offSession = ctx.on('session/event', (_session, event) => {
        guard.engine.recordDshEvent(event);
      });
      if (typeof offSession === 'function') {
        ctx.effect(() => offSession, 'gemini-cache-guard:session-events');
      }
    }
  } catch { /* optional session/event hook */ }

  // Optional live webServer endpoints for Sidebar Pill & Overlay Drawer
  let webSubFiber = null;
  try {
    if (typeof ctx.inject === 'function') {
      webSubFiber = ctx.inject(['webServer', 'connection'], (webCtx) => {
        const unregisterSnapshot = webCtx.webServer.register({
          kind: 'exact',
          path: '/dsh-gemini-cache-guard/snapshot',
          handler: async (req, res) => {
            if (rejectUntrustedRequest(webCtx, req, res)) return;
            if (req.method !== 'GET') {
              res.writeHead(405, { allow: 'GET' });
              res.end();
              return;
            }
            const body = JSON.stringify({
              version: VERSION,
              dataDir,
              overrideConfigPath,
              alertsFilePath,
              activeConfig: guard.getConfig(),
              snapshot: guard.engine.getSnapshot(),
            });
            res.writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(body),
            });
            res.end(body);
          },
        });

        const unregisterEvents = webCtx.webServer.register({
          kind: 'exact',
          path: '/dsh-gemini-cache-guard/events',
          handler: (req, res) => {
            if (rejectUntrustedRequest(webCtx, req, res)) return;
            if (req.method !== 'GET') {
              res.writeHead(405, { allow: 'GET' });
              res.end();
              return;
            }
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            });
            res.write(': connected\n\n');
            sseClients.add(res);
            req.on('close', () => sseClients.delete(res));
          },
        });

        const unregisterClear = webCtx.webServer.register({
          kind: 'exact',
          path: '/dsh-gemini-cache-guard/clear',
          handler: (req, res) => {
            if (rejectUntrustedRequest(webCtx, req, res)) return;
            if (req.method !== 'POST') {
              res.writeHead(405, { allow: 'POST' });
              res.end();
              return;
            }
            guard.engine.clearHistory();
            persistStats();
            broadcastUpdate();
            const body = JSON.stringify({ ok: true });
            res.writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(body),
            });
            res.end(body);
          },
        });

        const unregisterResetBreaker = webCtx.webServer.register({
          kind: 'exact',
          path: '/dsh-gemini-cache-guard/reset-breaker',
          handler: async (req, res) => {
            if (rejectUntrustedRequest(webCtx, req, res)) return;
            if (req.method !== 'POST') {
              res.writeHead(405, { allow: 'POST' });
              res.end();
              return;
            }
            const payload = await readOptionalJsonBody(req);
            const streamId = typeof payload?.streamId === 'string' && payload.streamId.trim()
              ? payload.streamId.trim()
              : null;
            guard.engine.resetBreaker('web-ui', streamId);
            broadcastUpdate();
            const body = JSON.stringify({ ok: true, snapshot: guard.engine.getSnapshot() });
            res.writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(body),
            });
            res.end(body);
          },
        });

        return () => {
          unregisterSnapshot();
          unregisterEvents();
          unregisterClear();
          unregisterResetBreaker();
        };
      });
    }
  } catch (error) {
    emit('warn')(`[gemini-cache-guard] optional webServer route failed: ${String(error?.message ?? error)}`);
  }

  // Optional Typert RPC panel service for Plugin Manager detail config view
  let panelDispose = null;
  import('./panel-service.js')
    .then((mod) => {
      if (disposed) return;
      return mod.registerPanel(ctx, {
        version: VERSION,
        packageName: PACKAGE_NAME,
        dataDir,
        overrideConfigPath,
        alertsFilePath,
        baseConfig,
        getActiveConfig: () => guard.getConfig(),
        getSnapshot: () => guard.engine.getSnapshot(),
        clearHistoryFn: () => {
          guard.engine.clearHistory();
          persistStats();
          broadcastUpdate();
        },
        resetBreakerFn: (streamId = null) => {
          guard.engine.resetBreaker('panel', streamId);
          broadcastUpdate();
        },
        testQqAlertFn: () => qqNotifier.sendTestAlert(),
        onConfigUpdated: (nextConfig) => {
          activeConfig = guard.setConfig(nextConfig);
          broadcastUpdate();
        },
      }).then((dispose) => {
        if (!disposed) panelDispose = dispose;
      });
    })
    .catch((error) => {
      emit('warn')(`[gemini-cache-guard] panel service skipped: ${String(error?.message ?? error)}`);
    });

  return () => {
    disposed = true;
    try { webSubFiber?.dispose?.(); } catch { /* ignore */ }
    try { panelDispose?.(); } catch { /* ignore */ }
    for (const res of sseClients) {
      try { res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
  };
}
