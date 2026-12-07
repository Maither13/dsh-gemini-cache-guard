import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/config.js';
import { createQqNotifier, readSnowLumaHttpEndpoint, resolveQqTarget } from '../lib/qq-notifier.js';
import { GeminiCacheBreakerError, apply } from '../lib/index.js';

test('resolveQqTarget auto-discovers Aurabot ownerQQ and SnowLuma OneBot HTTP endpoint', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-gcg-qq-'));
  const slDir = join(tempRoot, 'SnowLuma');
  const slCfgDir = join(slDir, 'config');
  const dshHome = join(tempRoot, '.dsh');
  const aurabotData = join(dshHome, 'plugins-data', 'aurabot');

  try {
    await mkdir(slCfgDir, { recursive: true });
    await mkdir(aurabotData, { recursive: true });
    await writeFile(join(slCfgDir, 'onebot_20000002.json'), JSON.stringify({
      mode: 'snapshot',
      networks: {
        httpServers: [{ enable: true, host: '127.0.0.1', port: 3000, path: '/', accessToken: 'secret-tok' }],
      },
    }));
    await writeFile(join(aurabotData, 'config.json'), JSON.stringify({
      enabled: true,
      dryRun: false,
      botQQ: '20000002',
      ownerQQ: '10000001',
      snowluma: { dir: slDir, httpUrl: '' },
    }));

    const ep = readSnowLumaHttpEndpoint(slDir, '20000002');
    assert.equal(ep.httpUrl, 'http://127.0.0.1:3000');
    assert.equal(ep.httpToken, 'secret-tok');

    const target = resolveQqTarget(DEFAULT_CONFIG.qqAlert, dshHome);
    assert.equal(target.ready, true);
    assert.equal(target.ownerQQ, '10000001');
    assert.equal(target.aurabotDryRun, false);

    // Verify QQ notifier skips when dryRun=true and sends cleanly when disabled or ignored
    const sentRequests = [];
    const notifier = createQqNotifier({
      getConfig: () => normalizeConfig({
        ...DEFAULT_CONFIG,
        qqAlert: {
          ...DEFAULT_CONFIG.qqAlert,
          onebotHttpUrl: 'http://127.0.0.1:3000',
          onebotHttpToken: 'tok-123',
          ownerQQ: '10000001',
          respectDryRun: false,
          cooldownSeconds: 60,
        },
      }),
      fetchImpl: async (url, init) => {
        sentRequests.push({ url, init });
        return new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 999 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      dshHome,
    });

    const skipSmall = await notifier.maybeNotify({
      record: { classification: 'MISS', hitRatePct: 0, model: 'gemini-3.8-flash', usage: { promptTokens: 10000, cachedTokens: 0, uncachedTokens: 10000 }, cost: { wastedUsd: 0.005 } },
      snapshot: { stats: { totalWastedUsd: 0.005 } },
      stream: { consecutiveMisses: 1 },
      breakerTripped: false,
    });
    assert.equal(skipSmall.sent, false);
    assert.equal(skipSmall.reason, 'threshold-not-met');

    const sentConsecutive = await notifier.maybeNotify({
      record: {
        streamId: 'stream-group',
        classification: 'MISS',
        hitRatePct: 0,
        model: 'gemini-3.8-flash',
        usage: { promptTokens: 30000, cachedTokens: 0, uncachedTokens: 30000 },
        cost: { wastedUsd: 0.02 },
        fingerprint: { payloadBytes: 12 * 1024 * 1024, imageCount: 3 },
        attribution: { reasons: ['TOOLS_CHANGED'], hints: ['tools dropped'], diff: { imageCountDelta: 2, payloadBytesDelta: 3 * 1024 * 1024 } },
      },
      snapshot: { stats: { totalWastedUsd: 0.025 } },
      stream: { id: 'stream-group', consecutiveMisses: 2 },
      breakerTripped: false,
    });
    assert.equal(sentConsecutive.sent, true);
    assert.equal(sentRequests.length, 1);
    assert.equal(sentRequests[0].url, 'http://127.0.0.1:3000/send_private_msg');
    assert.equal(sentRequests[0].init.headers.authorization, 'Bearer tok-123');
    const body = JSON.parse(sentRequests[0].init.body);
    assert.equal(body.user_id, 10000001);
    assert.ok(body.message[0].data.text.includes('TOOLS_CHANGED'));
    assert.ok(body.message[0].data.text.includes('12.00 MiB'));
    assert.ok(body.message[0].data.text.includes('图片 3张 (+2图 / +3.00 MiB)'));

    // Second alert on the SAME stream within cooldownSeconds should be suppressed
    const cooledDown = await notifier.maybeNotify({
      record: {
        streamId: 'stream-group',
        classification: 'MISS',
        hitRatePct: 0,
        model: 'gemini-3.8-flash',
        usage: { promptTokens: 31000, cachedTokens: 0, uncachedTokens: 31000 },
        cost: { wastedUsd: 0.021 },
        attribution: { reasons: ['TOOLS_CHANGED'], hints: [] },
      },
      snapshot: { stats: { totalWastedUsd: 0.046 } },
      stream: { id: 'stream-group', consecutiveMisses: 3 },
      breakerTripped: false,
    });
    assert.equal(cooledDown.sent, false);
    assert.equal(cooledDown.reason, 'cooldown');

    // Alert on a DIFFERENT stream (e.g. private chat) must NOT be silenced by stream-group cooldown
    const otherStream = await notifier.maybeNotify({
      record: {
        streamId: 'stream-private',
        chatAnchor: 'private:10000001',
        classification: 'MISS',
        hitRatePct: 0,
        model: 'gemini-3.8-flash',
        usage: { promptTokens: 29000, cachedTokens: 0, uncachedTokens: 29000 },
        cost: { wastedUsd: 0.02 },
        attribution: { reasons: ['HISTORY_REWRITTEN'], hints: [] },
      },
      snapshot: { stats: { totalWastedUsd: 0.066 } },
      stream: { id: 'stream-private', consecutiveMisses: 2 },
      breakerTripped: false,
    });
    assert.equal(otherStream.sent, true);
    assert.equal(sentRequests.length, 2);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('circuitBreaker trips on consecutive high-token misses, blocks next request with 0 tokens, and resets cleanly', async () => {
  const prevHome = process.env.DSH_HOME;
  const prevFetch = globalThis.fetch;
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-gcg-brk-'));
  process.env.DSH_HOME = tempHome;

  let geminiApiCalls = 0;
  const qqDeliveries = [];

  globalThis.fetch = async (url, init) => {
    if (String(url).includes('send_private_msg')) {
      qqDeliveries.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ status: 'ok', retcode: 0 }), { status: 200 });
    }
    geminiApiCalls += 1;
    // Call 1 = cold 30k, Call 2 = hit 27k, Call 3 = MISS, Call 4 = MISS -> trips breaker!
    const cached = geminiApiCalls === 2 ? 27000 : 0;
    return new Response(JSON.stringify({
      modelVersion: 'gemini-3.8-flash',
      usageMetadata: { promptTokenCount: 30000, cachedContentTokenCount: cached, candidatesTokenCount: 20 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const routes = new Map();
  const mockCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn) => fn(),
    inject: (deps, cb) => {
      if (deps.includes('webServer')) {
        cb({
          connection: { requestRejection: () => undefined },
          webServer: { register: (s) => { routes.set(s.path, s.handler); return () => {}; } },
        });
      }
      return { dispose: () => {} };
    },
  };

  try {
    const dispose = apply(mockCtx, {
      log: false,
      qqAlert: {
        enabled: true,
        autoDetectAurabot: false,
        respectDryRun: false,
        ownerQQ: '10000001',
        onebotHttpUrl: 'http://127.0.0.1:3000',
        consecutiveMisses: 2,
      },
      circuitBreaker: {
        enabled: true,
        consecutiveMisses: 2,
        minPromptTokens: 25000,
        maxSingleWasteUsd: 0.5,
      },
    });

    const sys = { parts: [{ text: 'Long Persona '.repeat(400) }] };
    const tA = [{ functionDeclarations: [{ name: 'a' }, { name: 'b' }] }];
    const tB = [{ functionDeclarations: [{ name: 'a' }] }];
    const c1 = [{ role: 'user', parts: [{ text: 'hello' }] }];
    const c2 = [...c1, { role: 'model', parts: [{ text: 'hi' }] }, { role: 'user', parts: [{ text: 't2' }] }];
    const c3 = [...c2, { role: 'model', parts: [{ text: 'ok' }] }, { role: 'user', parts: [{ text: 't3' }] }];
    const c4 = [...c3, { role: 'model', parts: [{ text: 'ok2' }] }, { role: 'user', parts: [{ text: 't4' }] }];
    const c5 = [...c4, { role: 'model', parts: [{ text: 'ok3' }] }, { role: 'user', parts: [{ text: 't5' }] }];

    const post = (body) => globalThis.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    await post({ systemInstruction: sys, tools: tA, contents: c1 });
    await post({ systemInstruction: sys, tools: tA, contents: c2 });
    await post({ systemInstruction: sys, tools: tB, contents: c3 }); // MISS #1
    await post({ systemInstruction: sys, tools: tA, contents: c4 }); // MISS #2 -> trips breaker!
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(geminiApiCalls, 4);
    assert.ok(qqDeliveries.length >= 1);
    assert.ok(qqDeliveries.at(-1).message[0].data.text.includes('熔断止损'));

    // Call 5 must be blocked BEFORE touching baseFetch!
    await assert.rejects(
      () => post({ systemInstruction: sys, tools: tA, contents: c5 }),
      (err) => err instanceof GeminiCacheBreakerError && err.code === 'GEMINI_CACHE_BREAKER_TRIPPED',
    );
    assert.equal(geminiApiCalls, 4); // Still 4 — 0 tokens spent on blocked call!

    // Reset via webServer route
    let resetJson = '';
    await routes.get('/dsh-gemini-cache-guard/reset-breaker')(
      { method: 'POST', headers: {} },
      { writeHead: () => {}, end: (b) => { resetJson = b; } },
    );
    assert.equal(JSON.parse(resetJson).snapshot.breakerState.tripped, false);

    // Call 5 now passes
    await post({ systemInstruction: sys, tools: tA, contents: c5 });
    assert.equal(geminiApiCalls, 5);

    dispose();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test('apply() resets cumulative stats to 0 across restarts even if stale stats.json exists', async () => {
  const prevHome = process.env.DSH_HOME;
  const prevFetch = globalThis.fetch;
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-gcg-reset-'));
  process.env.DSH_HOME = tempHome;

  let callNum = 0;
  globalThis.fetch = async () => {
    callNum += 1;
    // Call 1 = cold start 28k, Call 2 = hit 26k (~2k rolling tail), Call 3 = MISS 0 cached -> wasted > 0
    const cached = callNum === 2 ? 26000 : 0;
    return new Response(JSON.stringify({
      modelVersion: 'gemini-3.8-flash',
      usageMetadata: { promptTokenCount: 28000, cachedContentTokenCount: cached, candidatesTokenCount: 20 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let snapHandler = null;
  const makeCtx = () => ({
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn) => fn(),
    inject: (deps, cb) => {
      if (deps.includes('webServer')) {
        cb({
          connection: { requestRejection: () => undefined },
          webServer: {
            register: (s) => {
              if (s.path.endsWith('/snapshot')) snapHandler = s.handler;
              return () => {};
            },
          },
        });
      }
      return { dispose: () => {} };
    },
  });

  try {
    const dataDir = join(tempHome, 'plugins-data', 'dsh-gemini-cache-guard');
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, 'stats.json'), JSON.stringify({ hits: 99, totalWastedUsd: 12.34 }));

    const dispose1 = apply(makeCtx(), { log: false, qqAlert: { enabled: false } });
    const postTurn = async (contents) => {
      const res = await globalThis.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
        method: 'POST',
        body: JSON.stringify({ contents }),
      });
      await res.text();
      await new Promise((r) => setTimeout(r, 15));
    };
    const c1 = [{ role: 'user', parts: [{ text: 'turn 1' }] }];
    const c2 = [...c1, { role: 'model', parts: [{ text: 'ok1' }] }, { role: 'user', parts: [{ text: 'turn 2' }] }];
    const c3 = [...c2, { role: 'model', parts: [{ text: 'ok2' }] }, { role: 'user', parts: [{ text: 'turn 3' }] }];
    await postTurn(c1);
    await postTurn(c2);
    await postTurn(c3);

    let snap1 = '';
    await snapHandler({ method: 'GET', headers: {} }, { writeHead: () => {}, end: (b) => { snap1 = b; } });
    const s1 = JSON.parse(snap1).snapshot.stats;
    assert.equal(s1.hits, 1);
    assert.equal(s1.misses, 1);
    assert.ok(s1.totalWastedUsd > 0);
    dispose1();

    // Re-apply in fresh instance under same DSH_HOME -> stats reset cleanly to 0!
    const dispose2 = apply(makeCtx(), { log: false, qqAlert: { enabled: false } });
    let snap2 = '';
    await snapHandler({ method: 'GET', headers: {} }, { writeHead: () => {}, end: (b) => { snap2 = b; } });
    const s2 = JSON.parse(snap2).snapshot.stats;
    assert.equal(s2.hits, 0);
    assert.equal(s2.misses, 0);
    assert.equal(s2.totalCachedTokens, 0);
    assert.equal(s2.totalWastedUsd, 0);
    dispose2();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});
