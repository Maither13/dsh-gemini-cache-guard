/**
 * panel-core.js — Host-side RPC business logic for dsh-gemini-cache-guard
 * (zero typert dependency so unit tests run directly with `node --test`).
 */

import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import {
  DEFAULT_CONFIG,
  PACKAGE_NAME,
  SERVICE_NAME,
  cloneJson,
  mergeConfigs,
  writeOverrideConfigAtomic,
} from './config.js';

const identityCodec = (symbol) => ({
  mode: 'strict',
  typeSymbol: symbol,
  create: () => ({ parse: (value) => value }),
});

function buildDescriptors(packageName) {
  const codec = identityCodec;
  const defs = [
    { method: 'getInfo', parameters: [] },
    {
      method: 'saveConfig',
      parameters: [{ name: 'config', wire: 'config', source: 'json', codec: codec(`${packageName}#Config`) }],
    },
    { method: 'resetDefaults', parameters: [] },
    { method: 'clearHistory', parameters: [] },
    { method: 'resetBreaker', parameters: [] },
    { method: 'testQqAlert', parameters: [] },
    { method: 'revealDataDir', parameters: [] },
  ];
  return defs.map((def) => ({
    id: `${packageName}#${SERVICE_NAME}/${def.method}`,
    service: SERVICE_NAME,
    namespace: SERVICE_NAME,
    method: def.method,
    invocation: { kind: 'direct' },
    parameters: def.parameters,
    result: codec(`${packageName}#${def.method}Result`),
  }));
}

export function buildPanelManifest(packageName = PACKAGE_NAME) {
  return { package: packageName, face: 'host', schemas: [], invocations: buildDescriptors(packageName) };
}

export function buildPanelContribution(packageName = PACKAGE_NAME) {
  return { package: packageName, descriptors: buildDescriptors(packageName) };
}

async function defaultRevealDir(dirPath) {
  await mkdir(dirPath, { recursive: true });
  if (!existsSync(dirPath)) return { ok: false, error: 'directory missing' };
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32'
      ? 'explorer.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open';
    execFile(cmd, [dirPath], (error) => {
      // explorer.exe often exits with code 1 even when opening succeeds
      if (error && process.platform !== 'win32') resolve({ ok: false, error: error.message });
      else resolve({ ok: true, path: dirPath });
    });
  });
}

export function createPanelMethods(deps) {
  const {
    version = '0.1.0',
    packageName = PACKAGE_NAME,
    dataDir,
    overrideConfigPath,
    alertsFilePath,
    baseConfig,
    getActiveConfig,
    getSnapshot,
    clearHistoryFn,
    resetBreakerFn,
    testQqAlertFn,
    onConfigUpdated,
  } = deps;

  const writeAtomic = deps.writeAtomic ?? writeOverrideConfigAtomic;
  const revealDir = deps.revealDir ?? defaultRevealDir;

  async function getInfo() {
    return {
      version,
      packageName,
      dataDir,
      overrideConfigPath,
      alertsFilePath,
      activeConfig: cloneJson(getActiveConfig()),
      snapshot: getSnapshot(),
    };
  }

  async function saveConfig(candidate) {
    const current = typeof getActiveConfig === 'function' ? getActiveConfig() : (baseConfig ?? DEFAULT_CONFIG);
    const next = mergeConfigs(current, cloneJson(candidate));
    await writeAtomic(overrideConfigPath, next);
    onConfigUpdated?.(next);
    return {
      ok: true,
      applied: next,
      overrideConfigPath,
      needsRestart: false,
    };
  }

  async function resetDefaults() {
    const next = mergeConfigs(baseConfig ?? DEFAULT_CONFIG, DEFAULT_CONFIG);
    await writeAtomic(overrideConfigPath, next);
    onConfigUpdated?.(next);
    return {
      ok: true,
      applied: next,
      overrideConfigPath,
      needsRestart: false,
      resetToDefaults: true,
    };
  }

  async function clearHistory() {
    clearHistoryFn?.();
    return { ok: true, snapshot: getSnapshot() };
  }

  async function resetBreaker(streamId = null) {
    resetBreakerFn?.(typeof streamId === 'string' && streamId.trim() ? streamId.trim() : null);
    return { ok: true, snapshot: getSnapshot() };
  }

  async function testQqAlert() {
    if (typeof testQqAlertFn !== 'function') {
      return { ok: false, reason: 'QQ 告警未初始化' };
    }
    return testQqAlertFn();
  }

  async function revealDataDir() {
    const res = await revealDir(dataDir);
    if (!res?.ok) throw new Error(res?.error ?? 'failed to open data directory');
    return { ok: true, path: res.path };
  }

  return { getInfo, saveConfig, resetDefaults, clearHistory, resetBreaker, testQqAlert, revealDataDir };
}
