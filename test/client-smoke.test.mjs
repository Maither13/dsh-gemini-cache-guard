import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

function loadClientBundle() {
  return readFile(join(rootDir, 'lib', 'client.js'), 'utf8');
}

test('client bundle registers via __ModuleLoader__, exposes zh/en parity, and registers all three DSH slots', async () => {
  const code = await loadClientBundle();
  let handoff = null;
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    Fragment: Symbol.for('react.fragment'),
  };

  runInNewContext(code, {
    window: {
      __ModuleLoader__: {
        load(reg) {
          handoff = reg;
        },
      },
    },
    React: fakeReact,
    URL,
    Headers,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  });

  assert.ok(handoff, '__ModuleLoader__.load must be called');
  assert.equal(handoff.id, 'dsh-gemini-cache-guard');

  const mod = handoff.factory((spec) => {
    assert.equal(spec, 'react', 'client bundle may only require react');
    return fakeReact;
  });

  assert.deepEqual([...mod.inject], ['slots', 'locale', 'remote']);
  assert.equal(typeof mod.apply, 'function');

  // Verify zh / en locale keys match
  const { zh, en, PACKAGE_NAME } = mod.__internals;
  assert.equal(PACKAGE_NAME, 'dsh-gemini-cache-guard');
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());

  // Simulate DSH client ctx.apply
  const registeredSlots = [];
  const registeredLocales = [];
  let mountedContribution = null;

  const mockCtx = {
    effect: (fn) => { fn(); },
    locale: {
      register: (ns, dicts) => { registeredLocales.push({ ns, dicts }); return () => {}; },
      bind: (ns) => (k) => zh[k] ?? `${ns}.${k}`,
    },
    remote: {
      $mount: async (c) => { mountedContribution = c; },
    },
    get: () => null,
    slots: {
      inject: (_slot, cb) => cb(),
      register: (meta, component) => {
        registeredSlots.push({ meta, component });
        return () => {};
      },
    },
  };

  const cleanup = mod.apply(mockCtx);
  assert.equal(registeredLocales.length, 1);
  assert.ok(mountedContribution);
  assert.equal(mountedContribution.package, 'dsh-gemini-cache-guard');

  const slotNames = registeredSlots.map((s) => s.meta.name).sort();
  assert.deepEqual(slotNames, ['plugins.bundle.config', 'shell.overlay', 'sidebar.footer.action']);

  const configSlot = registeredSlots.find((s) => s.meta.name === 'plugins.bundle.config');
  assert.equal(configSlot.meta.key, 'dsh-gemini-cache-guard');
  assert.equal(typeof configSlot.meta.inject(), 'object');
  assert.equal(typeof configSlot.meta.inject().loadInfo, 'function');

  // Verify every registered slot component renders without throwing
  for (const s of registeredSlots) {
    const faceProps = typeof s.meta.inject === 'function' ? s.meta.inject() : {};
    const rendered = s.component({ wide: true, ...faceProps });
    assert.ok(rendered !== undefined);
  }

  // Verify locale JSON files on disk stay in sync with client bundle dictionaries
  const diskZh = JSON.parse(await readFile(join(rootDir, 'locale', 'zh.json'), 'utf8'));
  const diskEn = JSON.parse(await readFile(join(rootDir, 'locale', 'en.json'), 'utf8'));
  assert.deepEqual(Object.keys(diskZh).sort(), Object.keys(diskEn).sort());
  for (const k of Object.keys(diskZh)) {
    assert.equal(zh[k], diskZh[k]);
    assert.equal(en[k], diskEn[k]);
  }

  // Verify initial hydration does not pop stale toast, while first live SSE alert does pop toast
  const { store, ingestPayload } = mod.__internals;
  ingestPayload({ snapshot: { latestAlert: null } }, { fromStream: false });
  assert.equal(store.toastNotice, null);
  const firstAlert = { callSeq: 3, classification: 'MISS', reasons: ['TOOLS_CHANGED'] };
  ingestPayload({ snapshot: { latestAlert: firstAlert } }, { fromStream: true });
  assert.equal(store.toastNotice.callSeq, 3);

  // Verify toast & modal CSS avoid undefined DSH theme tokens and clear Desktop window caption bar
  assert.ok(!code.includes('--dsw-alias-bg-elevated'));
  assert.ok(code.includes('--dsw-alias-bg-base'));
  assert.ok(code.includes('--dsh-frame-overlay-top'));
  assert.ok(code.includes('data-ds-dark-theme'));

  cleanup();
});
