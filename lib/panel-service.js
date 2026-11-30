/**
 * panel-service.js — Dynamically resolves `@deepseek-ai/dsh-typert-protocol`
 * and registers the Typert RPC service only when Typert is available in the host.
 */

import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { PACKAGE_NAME, SERVICE_NAME } from './config.js';
import { buildPanelManifest, createPanelMethods } from './panel-core.js';

export function dshInstallCandidates(argv = process.argv, env = process.env) {
  const out = [];
  const scopeMark = `${sep}@deepseek-ai${sep}`;
  const nmMark = `${sep}node_modules${sep}`;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string' || arg === '' || arg.startsWith('-')) continue;
    const norm = arg.replace(/[\\/]+/g, sep);
    const scopeIdx = norm.indexOf(scopeMark);
    if (scopeIdx > 0) {
      const afterScope = norm.slice(scopeIdx + scopeMark.length);
      const pkgName = afterScope.split(sep)[0];
      if (pkgName) out.push(norm.slice(0, scopeIdx + scopeMark.length + pkgName.length));
    }
    const nmIdx = norm.indexOf(nmMark);
    if (nmIdx > 0) {
      out.push(norm.slice(0, nmIdx));
    }
    // DSH Desktop passes runtimeDir as argv[2]
    if (i >= 2 && !/\.(?:m?js|cjs|ts)$/i.test(norm) && (norm.includes(sep) || /^[A-Za-z]:/.test(norm))) {
      out.push(norm);
    }
  }
  if (typeof env?.DSH_ROOT === 'string' && env.DSH_ROOT !== '') {
    out.push(env.DSH_ROOT);
  }
  return [...new Set(out)].slice(0, 8);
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
