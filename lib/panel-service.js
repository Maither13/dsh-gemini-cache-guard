/**
 * panel-service.js — Dynamically resolves `@deepseek-ai/dsh-typert-protocol`
 * and registers the Typert RPC service only when Typert is available in the host.
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { PACKAGE_NAME, SERVICE_NAME } from './config.js';
import { buildPanelManifest, createPanelMethods } from './panel-core.js';

function dshInstallCandidates() {
  const out = [];
  for (const arg of process.argv) {
    if (typeof arg !== 'string') continue;
    const mark = arg.indexOf(join('@deepseek-ai', 'dsh'));
    if (mark > 0) out.push(arg.slice(0, mark + join('@deepseek-ai', 'dsh').length));
  }
  if (typeof process.env.DSH_ROOT === 'string' && process.env.DSH_ROOT !== '') {
    out.push(process.env.DSH_ROOT);
  }
  return [...new Set(out)].slice(0, 4);
}

export async function resolveTypertRemoteService() {
  try {
    const mod = await import('@deepseek-ai/dsh-typert-protocol');
    if (mod && typeof mod.TypertRemoteService === 'function') return mod.TypertRemoteService;
  } catch { /* fallback below */ }

  for (const root of dshInstallCandidates()) {
    try {
      const req = createRequire(join(root, 'probe.cjs'));
      const resolved = req.resolve('@deepseek-ai/dsh-typert-protocol');
      const mod = await import(pathToFileURL(resolved).href);
      if (mod && typeof mod.TypertRemoteService === 'function') return mod.TypertRemoteService;
    } catch { /* try next candidate */ }
  }
  return null;
}

export async function registerPanel(ctx, deps) {
  const TypertRemoteService = await resolveTypertRemoteService();
  if (TypertRemoteService === null) {
    ctx?.logger?.warn?.('[gemini-cache-guard] @deepseek-ai/dsh-typert-protocol not resolved; config panel disabled (monitoring stays active)');
    return () => {};
  }

  const methods = createPanelMethods(deps);
  const packageName = deps.packageName ?? PACKAGE_NAME;

  const Gateway = class GeminiCacheGuardGateway extends TypertRemoteService {
    constructor(context) {
      super(context, SERVICE_NAME);
      this.__methods = methods;
    }
    getInfo() { return this.__methods.getInfo(); }
    saveConfig(config) { return this.__methods.saveConfig(config); }
    resetDefaults() { return this.__methods.resetDefaults(); }
    clearHistory() { return this.__methods.clearHistory(); }
    resetBreaker() { return this.__methods.resetBreaker(); }
    testQqAlert() { return this.__methods.testQqAlert(); }
    revealDataDir() { return this.__methods.revealDataDir(); }
  };

  let subFiber = null;
  try {
    subFiber = ctx.inject(['typert'], (panelCtx) => {
      new Gateway(panelCtx);
      panelCtx.effect(
        () => panelCtx.typert.register(buildPanelManifest(packageName)),
        'gemini-cache-guard: typert manifest',
      );
      ctx?.logger?.info?.(`[gemini-cache-guard] panel service registered (${SERVICE_NAME})`);
      return () => {};
    });
  } catch (error) {
    ctx?.logger?.warn?.('[gemini-cache-guard] panel subfiber failed: ' + String(error?.message ?? error));
    return () => {};
  }

  return () => {
    try { subFiber?.dispose?.(); } catch { /* ignore */ }
  };
}
