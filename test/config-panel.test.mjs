import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_CONFIG,
  mergeConfigs,
  normalizeConfig,
  readOverrideConfig,
  writeOverrideConfigAtomic,
} from '../lib/config.js';
import {
  buildPanelContribution,
  buildPanelManifest,
  createPanelMethods,
} from '../lib/panel-core.js';
import { dshInstallCandidates } from '../lib/panel-service.js';

test('normalizeConfig validates defaults and rejects invalid thresholds/hosts', () => {
  const def = normalizeConfig();
  assert.deepEqual(def.hosts, ['*']);
  assert.equal(def.minCacheTokens, 4096);
  assert.equal(def.guardrails.stabilizeSafetyOrder, false);
  assert.equal(def.guardrails.stabilizeToolOrder, false);
  assert.equal(def.guardrails.canonicalizeConfigKeys, false);

  assert.throws(() => normalizeConfig({ hosts: [] }), /non-empty string array/);
  assert.throws(() => normalizeConfig({ hosts: ['http://bad/url'] }), /valid hostname/);
  assert.throws(() => normalizeConfig({ minCacheTokens: -5 }), /integer/);
  assert.throws(() => normalizeConfig({ relayUnwrap: ['bili'] }), /start and end with "\/"/);
});

test('writeOverrideConfigAtomic + readOverrideConfig + mergeConfigs roundtrip safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gcg-cfg-'));
  const file = join(dir, 'config.json');
  try {
    const absent = await readOverrideConfig(file);
    assert.equal(absent.exists, false);

    const written = await writeOverrideConfigAtomic(file, {
      ...DEFAULT_CONFIG,
      minCacheTokens: 2048,
      guardrails: { stabilizeSafetyOrder: true, stabilizeToolOrder: true, canonicalizeConfigKeys: false },
    });
    assert.equal(written.minCacheTokens, 2048);

    const loaded = await readOverrideConfig(file);
    assert.equal(loaded.exists, true);
    const merged = mergeConfigs(DEFAULT_CONFIG, loaded.config);
    assert.equal(merged.minCacheTokens, 2048);
    assert.equal(merged.guardrails.stabilizeToolOrder, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('panel-core descriptors and RPC methods update live config cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gcg-panel-'));
  const overridePath = join(dir, 'config.json');
  let active = normalizeConfig(DEFAULT_CONFIG);
  let cleared = false;

  try {
    const manifest = buildPanelManifest();
    const contrib = buildPanelContribution();
    assert.equal(manifest.face, 'host');
    assert.equal(manifest.invocations.length, contrib.descriptors.length);
    assert.deepEqual(manifest.invocations.map((d) => d.method), [
      'getInfo',
      'saveConfig',
      'resetDefaults',
      'clearHistory',
      'resetBreaker',
      'testQqAlert',
      'revealDataDir',
    ]);

    let breakerReset = false;
    const methods = createPanelMethods({
      version: '0.2.0',
      dataDir: dir,
      overrideConfigPath: overridePath,
      alertsFilePath: join(dir, 'alerts.jsonl'),
      baseConfig: DEFAULT_CONFIG,
      getActiveConfig: () => active,
      getSnapshot: () => ({ stats: { hits: 2 } }),
      clearHistoryFn: () => { cleared = true; },
      resetBreakerFn: () => { breakerReset = true; },
      testQqAlertFn: async () => ({ ok: true, target: '10000001' }),
      onConfigUpdated: (next) => { active = next; },
      revealDir: async (p) => ({ ok: true, path: p }),
    });

    const info = await methods.getInfo();
    assert.equal(info.activeConfig.minCacheTokens, 4096);
    assert.equal(info.activeConfig.qqAlert.enabled, true);
    assert.equal(info.activeConfig.circuitBreaker.enabled, false);

    const saved = await methods.saveConfig({ ...active, minCacheTokens: 2048 });
    assert.equal(saved.ok, true);
    assert.equal(saved.needsRestart, false);
    assert.equal(active.minCacheTokens, 2048);

    // Partial save (omitting maxHistoryEntries) must preserve active custom values
    active = normalizeConfig({ ...active, maxHistoryEntries: 250 });
    const partialSaved = await methods.saveConfig({ tailAllowanceTokens: 2400 });
    assert.equal(partialSaved.applied.tailAllowanceTokens, 2400);
    assert.equal(partialSaved.applied.maxHistoryEntries, 250);
    assert.equal(partialSaved.applied.minCacheTokens, 2048);

    await methods.clearHistory();
    assert.equal(cleared, true);

    await methods.resetBreaker();
    assert.equal(breakerReset, true);

    const testQq = await methods.testQqAlert();
    assert.equal(testQq.ok, true);

    const reveal = await methods.revealDataDir();
    assert.equal(reveal.path, dir);

    const reset = await methods.resetDefaults();
    assert.equal(reset.resetToDefaults, true);
    assert.equal(active.minCacheTokens, 4096);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dshInstallCandidates discovers both DSH CLI and DSH Desktop runtime roots without truncating package names', () => {
  const cliRoots = dshInstallCandidates(
    ['node', 'C:\\app\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'],
    {},
  );
  assert.ok(cliRoots.some((r) => r.endsWith('@deepseek-ai\\dsh') || r.endsWith('@deepseek-ai/dsh')));
  assert.ok(cliRoots.some((r) => r === 'C:\\app'));

  const desktopRoots = dshInstallCandidates(
    ['electron.exe', 'C:\\DSH\\runtime\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js', 'C:\\DSH\\runtime'],
    {},
  );
  assert.ok(desktopRoots.some((r) => r.endsWith('dsh-desktop-host')));
  assert.ok(desktopRoots.some((r) => r === 'C:\\DSH\\runtime'));
  assert.ok(!desktopRoots.some((r) => /@deepseek-ai[\\/]dsh$/.test(r)));
});
