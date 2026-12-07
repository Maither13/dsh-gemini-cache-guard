import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCacheGuardFetch, apply } from '../lib/index.js';
import { DEFAULT_CONFIG } from '../lib/config.js';

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('createCacheGuardFetch passes non-Gemini traffic untouched and reads final SSE chunk usageMetadata', async () => {
  let receivedArgs = null;
  let geminiCalls = 0;

  const baseFetch = async (input, init) => {
    receivedArgs = { input, init };
    if (String(input).includes('openai.com')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    geminiCalls += 1;
    return sseResponse([
      {
        candidates: [{ content: { parts: [{ text: 'hi ' }] } }],
        usageMetadata: { promptTokenCount: 12000, candidatesTokenCount: 5 },
      },
      {
        candidates: [{ content: { parts: [{ text: 'there' }] } }],
        usageMetadata: {
          promptTokenCount: 12000,
          candidatesTokenCount: 18,
          cachedContentTokenCount: geminiCalls === 1 ? 0 : 9800,
        },
      },
    ]);
  };

  const completed = [];
  const guard = createCacheGuardFetch(baseFetch, DEFAULT_CONFIG, {
    onComplete(record) {
      completed.push(record);
    },
  });

  // 1. Non-Gemini endpoint must be untouched
  const nonGemInit = { method: 'POST', body: JSON.stringify({ model: 'gpt' }) };
  await guard.fetch('https://api.openai.com/v1/chat/completions', nonGemInit);
  assert.equal(receivedArgs.init, nonGemInit);
  assert.equal(completed.length, 0);

  // 2. Gemini SSE stream on custom proxy host works & passes original init untouched when canonical
  const payload1 = {
    systemInstruction: { parts: [{ text: 'Persona' }] },
    safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }],
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  };
  const init1 = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload1) };
  const res1 = await guard.fetch('https://my-relay.example.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse', init1);
  assert.equal(receivedArgs.init, init1); // Zero-touch byte pass-through!
  const text1 = await res1.text();
  assert.ok(text1.includes('there'));

  // Wait briefly for cloned background reader to finish
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(completed.length, 1);
  assert.equal(completed[0].classification, 'COLD_START');
  assert.equal(completed[0].usage.promptTokens, 12000);

  // 3. Turn 2 via /bili/ relay unwrap should hit cleanly
  const payload2 = {
    ...payload1,
    contents: [...payload1.contents, { role: 'model', parts: [{ text: 'hi there' }] }, { role: 'user', parts: [{ text: 'more' }] }],
  };
  const res2 = await guard.fetch(
    'http://127.0.0.1:8080/bili/https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
    { method: 'POST', body: JSON.stringify(payload2) },
  );
  await res2.text();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(completed.length, 2);
  assert.equal(completed[1].classification, 'HIT');
  assert.equal(completed[1].unwrappedRelay, true);
  assert.equal(completed[1].usage.cachedTokens, 9800);
});

test('apply(ctx) registers fetch, persists alerts.jsonl on MISS, exposes webServer routes, and disposes cleanly', async () => {
  const prevHome = process.env.DSH_HOME;
  const prevFetch = globalThis.fetch;
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-gcg-test-'));
  process.env.DSH_HOME = tempHome;

  let turn = 0;
  const mockOrigFetch = async () => {
    turn += 1;
    const cached = turn === 2 ? 9800 : 0; // Turn 1=0, Turn 2=9800 (HIT), Turn 3=0 (MISS!)
    return new Response(
      JSON.stringify({
        modelVersion: 'gemini-3.8-flash',
        usageMetadata: { promptTokenCount: 12000, cachedContentTokenCount: cached, candidatesTokenCount: 30 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  globalThis.fetch = mockOrigFetch;

  const logs = [];
  const routes = new Map();
  const disposers = [];
  let sessionHandler = null;

  const mockCtx = {
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m]),
    },
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
    on: (ev, cb) => {
      if (ev === 'session/event') sessionHandler = cb;
      return () => { sessionHandler = null; };
    },
    inject: (deps, cb) => {
      if (deps.includes('webServer')) {
        const off = cb({
          connection: { requestRejection: () => undefined },
          webServer: {
            register: (spec) => {
              routes.set(spec.path, spec.handler);
              return () => routes.delete(spec.path);
            },
          },
        });
        disposers.push(off);
      }
      return { dispose: () => {} };
    },
  };

  try {
    const pluginDispose = apply(mockCtx, { log: false });
    assert.notEqual(globalThis.fetch, mockOrigFetch);
    assert.ok(routes.has('/dsh-gemini-cache-guard/snapshot'));
    assert.ok(routes.has('/dsh-gemini-cache-guard/events'));

    const sys = { parts: [{ text: 'Persona '.repeat(100) }] };
    const toolsA = [{ functionDeclarations: [{ name: 'qq_say' }, { name: 'host_read' }] }];
    const toolsB = [{ functionDeclarations: [{ name: 'qq_say' }] }];
    const c1 = [{ role: 'user', parts: [{ text: 'hello 1' }] }];

    // Call 1 (cold start)
    await globalThis.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
      method: 'POST',
      body: JSON.stringify({ systemInstruction: sys, tools: toolsA, contents: c1 }),
    });
    // Call 2 (hit)
    const c2 = [...c1, { role: 'model', parts: [{ text: 'r1' }] }, { role: 'user', parts: [{ text: 'hello 2' }] }];
    await globalThis.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
      method: 'POST',
      body: JSON.stringify({ systemInstruction: sys, tools: toolsA, contents: c2 }),
    });
    // Simulate DSH compaction cue + tools shrink causing Call 3 MISS
    sessionHandler?.({}, { type: 'compaction/prune', data: {} });
    const c3 = [...c2, { role: 'model', parts: [{ text: 'r2' }] }, { role: 'user', parts: [{ text: 'purpose' }] }];
    await globalThis.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
      method: 'POST',
      body: JSON.stringify({ systemInstruction: sys, tools: toolsB, contents: c3 }),
    });

    await new Promise((r) => setTimeout(r, 80));

    // Verify error log emitted & alerts.jsonl persisted
    assert.ok(logs.some(([lvl, msg]) => lvl === 'error' && msg.includes('MISS') && msg.includes('TOOLS_CHANGED')));
    const alertsPath = join(tempHome, 'plugins-data', 'dsh-gemini-cache-guard', 'alerts.jsonl');
    const jsonl = await readFile(alertsPath, 'utf8');
    assert.ok(jsonl.includes('TOOLS_CHANGED'));
    assert.ok(jsonl.includes('host_read'));

    // Verify snapshot webServer route returns live data
    let resBody = '';
    await routes.get('/dsh-gemini-cache-guard/snapshot')(
      { method: 'GET', headers: {} },
      { writeHead: () => {}, end: (b) => { resBody = b; } },
    );
    const snapJson = JSON.parse(resBody);
    assert.equal(snapJson.snapshot.stats.misses, 1);
    assert.equal(snapJson.snapshot.stats.hits, 1);

    pluginDispose();
    for (const d of disposers.reverse()) d?.();
    assert.equal(globalThis.fetch, mockOrigFetch);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test('apply() detects geminiSafetyFetch quietly via info log without noisy order warnings', async () => {
  const prevHome = process.env.DSH_HOME;
  const prevFetch = globalThis.fetch;
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-gcg-param-order-'));
  process.env.DSH_HOME = tempHome;

  const warnings = [];
  const infos = [];
  function geminiSafetyFetch() {
    return Promise.resolve(new Response('{}', { status: 200 }));
  }
  globalThis.fetch = geminiSafetyFetch;

  let snapHandler = null;
  const mockCtx = {
    logger: { info: (m) => infos.push(m), warn: (m) => warnings.push(m), error: () => {} },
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
  };

  try {
    const dispose = apply(mockCtx, { log: false, qqAlert: { enabled: false } });
    assert.equal(warnings.length, 0);
    assert.ok(infos.some((m) => m.includes('dsh-gemini-parameter') && m.includes('geminiSafetyFetch')));
    let snapJson = '';
    await snapHandler({ method: 'GET', headers: {} }, { writeHead: () => {}, end: (b) => { snapJson = b; } });
    const diag = JSON.parse(snapJson).snapshot.diagnostics;
    assert.equal(diag.parameterWrapperDetected, true);
    assert.equal(diag.parameterOrderWarning, undefined);
    dispose();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test('apply() bypasses compaction summarization sub-requests cleanly while still monitoring checkpoint chat turns and logging compaction/end errors', async () => {
  const prevHome = process.env.DSH_HOME;
  const prevFetch = globalThis.fetch;
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-gcg-compaction-'));
  process.env.DSH_HOME = tempHome;

  let callIdx = 0;
  const mockOrigFetch = async (_url, _init) => {
    callIdx += 1;
    // Call 1 cold start (10k), Call 2 HIT (9.8k), Call 3 compaction subrequest (0), Call 4 checkpoint post-compaction chat (0 -> MISS)
    const cached = callIdx === 2 ? 9800 : 0;
    const prompt = callIdx === 4 ? 15000 : 10500;
    return new Response(
      JSON.stringify({
        modelVersion: 'gemini-3.8-flash',
        usageMetadata: { promptTokenCount: prompt, cachedContentTokenCount: cached, candidatesTokenCount: 20 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  globalThis.fetch = mockOrigFetch;

  const logs = [];
  const routes = new Map();
  const disposers = [];
  let sessionHandler = null;
  const activeSession = { id: 'session-main-1' };

  const mockCtx = {
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m]),
    },
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
    on: (ev, cb) => {
      if (ev === 'session/event') sessionHandler = cb;
      return () => { sessionHandler = null; };
    },
    get: (name) => (name === 'agents' ? { currentInitiator: () => ({ session: activeSession }) } : undefined),
    inject: (deps, cb) => {
      if (deps.includes('webServer')) {
        const off = cb({
          connection: { requestRejection: () => undefined },
          webServer: {
            register: (spec) => {
              routes.set(spec.path, spec.handler);
              return () => routes.delete(spec.path);
            },
          },
        });
        disposers.push(off);
      }
      return { dispose: () => {} };
    },
  };

  try {
    const dispose = apply(mockCtx, { log: true, qqAlert: { enabled: false } });
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent';
    const sys = { parts: [{ text: 'Main Persona '.repeat(100) }] };
    const tools = [{ functionDeclarations: [{ name: 'qq_say' }] }];
    const mainGenCfg = { temperature: 0.7, maxOutputTokens: 65536 };

    const c1 = [{ role: 'user', parts: [{ text: 'hello 1' }] }];
    await globalThis.fetch(endpoint, { method: 'POST', body: JSON.stringify({ systemInstruction: sys, tools, generationConfig: mainGenCfg, contents: c1 }) });

    const c2 = [...c1, { role: 'model', parts: [{ text: 'hi' }] }, { role: 'user', parts: [{ text: 'hello 2' }] }];
    await globalThis.fetch(endpoint, { method: 'POST', body: JSON.stringify({ systemInstruction: sys, tools, generationConfig: mainGenCfg, contents: c2 }) });

    // Start compaction window & issue internal compaction summarizer sub-request
    sessionHandler?.(activeSession, { type: 'compaction/start', data: { compactionId: 'cmp_1', turn: 2 } });
    await globalThis.fetch(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        systemInstruction: sys,
        generationConfig: { temperature: 0.2, maxOutputTokens: 2048 },
        contents: [
          ...c2,
          { role: 'user', parts: [{ text: 'You are now acting as a compaction engine. Summarize concisely.' }] },
        ],
      }),
    });
    sessionHandler?.(activeSession, {
      type: 'compaction/end',
      data: { compactionId: 'cmp_1', turn: 2, error: { message: 'upstream 503 during summarization' } },
    });

    await new Promise((r) => setTimeout(r, 40));

    // Must not have triggered any MISS or GENERATION_CONFIG_CHANGED from the compaction sub-request!
    assert.equal(logs.some(([lvl]) => lvl === 'error'), false);

    // Next real user chat turn carries DSH CHECKPOINT_PREAMBLE and MUST still be monitored
    const cPostCompaction = [
      { role: 'user', parts: [{ text: 'This is an automatically generated checkpoint summarizing earlier context.' }] },
      { role: 'user', parts: [{ text: 'real follow-up after compaction' }] },
    ];
    await globalThis.fetch(endpoint, {
      method: 'POST',
      body: JSON.stringify({ systemInstruction: sys, tools, generationConfig: mainGenCfg, contents: cPostCompaction }),
    });

    await new Promise((r) => setTimeout(r, 80));

    let resBody = '';
    await routes.get('/dsh-gemini-cache-guard/snapshot')(
      { method: 'GET', headers: {} },
      { writeHead: () => {}, end: (b) => { resBody = b; } },
    );
    const snap = JSON.parse(resBody).snapshot;
    assert.equal(snap.stats.compactionFiltered, 1);
    assert.equal(snap.stats.matchedRequests, 3);
    assert.equal(snap.stats.misses, 1);
    const latestMiss = snap.latestEligible;
    assert.ok(latestMiss.attribution.reasons.includes('HISTORY_REWRITTEN'));
    assert.ok(!latestMiss.attribution.reasons.includes('GENERATION_CONFIG_CHANGED'));
    assert.ok(latestMiss.aiHandoffPrompt.includes('upstream 503 during summarization'));

    dispose();
    for (const d of disposers.reverse()) d?.();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});
