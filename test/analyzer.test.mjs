import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/config.js';
import {
  CacheGuardEngine,
  applyGuardrails,
  buildAiHandoffPrompt,
  resolveEffectiveMinCacheTokens,
} from '../lib/analyzer.js';

function makeBody({ sys = 'System Persona '.repeat(200), tools = 47, contents = [], genCfg = { maxOutputTokens: 65536, thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' } }, safety }) {
  const fnDecls = [];
  for (let i = 0; i < tools; i++) {
    const name = i < 33 ? `qq_tool_${i}` : `host_tool_${i}`;
    fnDecls.push({ name, description: `Tool ${name}`, parameters: { type: 'OBJECT', properties: { x: { type: 'STRING' } } } });
  }
  return {
    systemInstruction: { parts: [{ text: sys }] },
    tools: tools > 0 ? [{ functionDeclarations: fnDecls }] : undefined,
    safetySettings: safety ?? [
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
    ],
    generationConfig: genCfg,
    contents,
  };
}

function runTurn(engine, body, usage, model = 'gemini-3.8-flash') {
  const pending = engine.beginRequest(body, {
    model,
    host: 'generativelanguage.googleapis.com',
    effectiveUrl: `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    unwrappedRelay: false,
    appliedGuardrails: [],
  });
  return engine.completeRequest(pending, {
    status: 200,
    usageMetadata: usage,
    modelVersion: model,
  });
}

test('healthy multi-turn RP with ~2020 uncached rolling tail is classified as HIT without false alarms', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const baseContents = [
    { role: 'user', parts: [{ text: 'context bootstrap 1' }] },
    { role: 'user', parts: [{ text: 'runtime context working dir' }] },
    { role: 'user', parts: [{ text: '今晚想吃什么' }] },
  ];

  const r1 = runTurn(engine, makeBody({ contents: baseContents }), {
    promptTokenCount: 11669,
    candidatesTokenCount: 53,
  });
  assert.equal(r1.record.classification, 'COLD_START');
  assert.equal(r1.isAlert, false);

  const c2 = [...baseContents, { role: 'model', parts: [{ text: '大米饭' }] }, { role: 'user', parts: [{ text: '真可爱' }] }];
  const r2 = runTurn(engine, makeBody({ contents: c2 }), {
    promptTokenCount: 11897,
    cachedContentTokenCount: 9646,
    candidatesTokenCount: 58,
  });
  assert.equal(r2.record.classification, 'HIT');
  assert.equal(r2.isAlert, false);

  // Interleaved short session-title-llm call (< 4096 tokens) stays isolated
  const titleRes = runTurn(engine, {
    contents: [{ role: 'user', parts: [{ text: 'Summarize title: dinner chat' }] }],
  }, {
    promptTokenCount: 140,
    candidatesTokenCount: 8,
  });
  assert.equal(titleRes.record.classification, 'BELOW_THRESHOLD');
  assert.equal(titleRes.isAlert, false);

  // Next main RP turn still hits against main stream cleanly
  const c3 = [...c2, { role: 'model', parts: [{ text: '哼哼' }] }, { role: 'user', parts: [{ text: '周末去玩' }] }];
  const r3 = runTurn(engine, makeBody({ contents: c3 }), {
    promptTokenCount: 12191,
    cachedContentTokenCount: 9881,
    candidatesTokenCount: 68,
  });
  assert.equal(r3.record.classification, 'HIT');
  assert.equal(r3.isAlert, false);
});

test('warming range (~5000 tokens < 4096+2200) does not trigger false MISS alarm', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const c1 = [{ role: 'user', parts: [{ text: 'hello' }] }];
  const r1 = runTurn(engine, makeBody({ contents: c1 }), { promptTokenCount: 4800, candidatesTokenCount: 20 });
  assert.equal(r1.record.classification, 'COLD_START');

  const c2 = [...c1, { role: 'model', parts: [{ text: 'hi' }] }, { role: 'user', parts: [{ text: 'how are you' }] }];
  const r2 = runTurn(engine, makeBody({ contents: c2 }), { promptTokenCount: 5100, cachedContentTokenCount: 0, candidatesTokenCount: 20 });
  assert.equal(r2.record.classification, 'WARMING');
  assert.equal(r2.isAlert, false);
});

test('TOOLS_CHANGED detects Aurabot 47->33 drop keeping qq_* tools and builds AI handoff report', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const c1 = [
    { role: 'user', parts: [{ text: 'bootstrap' }] },
    { role: 'user', parts: [{ text: 'hi bot' }] },
  ];
  runTurn(engine, makeBody({ tools: 47, contents: c1 }), {
    promptTokenCount: 12000,
    cachedContentTokenCount: 9800,
    candidatesTokenCount: 40,
  });

  const c2 = [...c1, { role: 'model', parts: [{ text: 'hello' }] }, { role: 'user', parts: [{ text: 'purpose tick' }] }];
  const miss = runTurn(engine, makeBody({ tools: 33, contents: c2 }), {
    promptTokenCount: 9500,
    cachedContentTokenCount: 0,
    candidatesTokenCount: 25,
  });

  assert.equal(miss.isAlert, true);
  assert.equal(miss.record.classification, 'MISS');
  assert.ok(miss.record.attribution.reasons.includes('TOOLS_CHANGED'));
  assert.equal(miss.record.attribution.diff.removedTools.length, 14);
  assert.ok(miss.record.attribution.hints.some((h) => h.includes('tools.restrict') || h.includes('purpose')));
  assert.ok(miss.record.aiHandoffPrompt.includes('TOOLS_CHANGED'));
  assert.ok(buildAiHandoffPrompt(miss.record).includes('host_tool_33'));
});

test('SYSTEM_INSTRUCTION_CHANGED, HISTORY_REWRITTEN, and UPSTREAM_EVICTED_OR_RELAY_MISMATCH attributions', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const c1 = [
    { role: 'user', parts: [{ text: 'seed 0' }] },
    { role: 'user', parts: [{ text: 'tool result'.repeat(500) }] },
    { role: 'user', parts: [{ text: 'turn 1' }] },
  ];
  runTurn(engine, makeBody({ contents: c1 }), { promptTokenCount: 12000, cachedContentTokenCount: 9800, candidatesTokenCount: 30 });

  // 1) History rewritten in-place (tool-result-pruner simulation)
  const cPruned = [
    c1[0],
    { role: 'user', parts: [{ text: '[pruned]' }] },
    c1[2],
    { role: 'user', parts: [{ text: 'turn 2' }] },
  ];
  const rPrune = runTurn(engine, makeBody({ contents: cPruned }), {
    promptTokenCount: 9000,
    cachedContentTokenCount: 3000,
    candidatesTokenCount: 20,
  });
  assert.equal(rPrune.record.classification, 'PARTIAL_DROP');
  assert.equal(rPrune.isAlert, true);
  assert.ok(rPrune.record.attribution.reasons.includes('HISTORY_REWRITTEN'));
  assert.equal(rPrune.record.attribution.diff.firstDifferingContentIndex, 1);

  // 2) Byte-identical prefix yet 0 cache -> upstream eviction or relay mismatch
  const cNext = [...cPruned, { role: 'model', parts: [{ text: 'ok' }] }, { role: 'user', parts: [{ text: 'turn 3' }] }];
  // Prime cached hit first so prevCached > 0
  runTurn(engine, makeBody({ contents: cPruned }), { promptTokenCount: 10000, cachedContentTokenCount: 7800, candidatesTokenCount: 20 });
  const rEvicted = runTurn(engine, makeBody({ contents: cNext }), { promptTokenCount: 10200, cachedContentTokenCount: 0, candidatesTokenCount: 20 });
  assert.equal(rEvicted.record.classification, 'MISS');
  assert.ok(rEvicted.record.attribution.reasons.includes('UPSTREAM_EVICTED_OR_RELAY_MISMATCH'));
  assert.equal(rEvicted.record.attribution.diff.exactPrefixPreserved, true);

  // 3) System instruction change
  const rSys = runTurn(engine, makeBody({ sys: 'Changed Persona '.repeat(200), contents: cNext }), {
    promptTokenCount: 10500,
    cachedContentTokenCount: 0,
    candidatesTokenCount: 20,
  });
  assert.equal(rSys.record.classification, 'MISS');
  assert.ok(rSys.record.attribution.reasons.includes('SYSTEM_INSTRUCTION_CHANGED'));
});

test('NO_USAGE_METADATA flags stripped responses cleanly', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const pending = engine.beginRequest(makeBody({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }), {
    model: 'gemini-3.8-flash',
    host: 'proxy.example.com',
    effectiveUrl: 'https://proxy.example.com/v1beta/models/gemini-3.8-flash:generateContent',
  });
  const res = engine.completeRequest(pending, { status: 200, usageMetadata: null });
  assert.equal(res.record.classification, 'NO_USAGE_METADATA');
});

test('applyGuardrails is zero-touch when already canonical and sorts only when drifted', () => {
  const untouchedDefault = applyGuardrails(
    makeBody({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      safety: [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
      ],
    }),
    DEFAULT_CONFIG.guardrails,
  );
  assert.equal(untouchedDefault.changed, false);

  const unsortedBody = makeBody({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    genCfg: {
      thinkingConfig: { thinkingLevel: 'LOW', includeThoughts: true },
      maxOutputTokens: 65536,
    },
    safety: [
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
    ],
  });
  const sortedRes = applyGuardrails(unsortedBody, {
    stabilizeSafetyOrder: true,
    stabilizeToolOrder: true,
    canonicalizeConfigKeys: true,
  });
  assert.equal(sortedRes.changed, true);
  assert.ok(sortedRes.applied.includes('stabilizeSafetyOrder'));
  assert.ok(sortedRes.applied.includes('stabilizeToolOrder'));
  assert.ok(sortedRes.applied.includes('canonicalizeConfigKeys'));
  assert.equal(sortedRes.body.safetySettings[0].category, 'HARM_CATEGORY_DANGEROUS_CONTENT');
  assert.equal(sortedRes.body.tools[0].functionDeclarations[0].name, 'host_tool_33');
});

test('mid-turn diff snippet pinpoints exact change offset past 80 chars, adapts gemini-2.5 floor, and clears dshEvents', () => {
  assert.equal(resolveEffectiveMinCacheTokens('gemini-2.5-flash', DEFAULT_CONFIG), 2048);
  assert.equal(resolveEffectiveMinCacheTokens('gemini-3.8-flash', DEFAULT_CONFIG), 4096);
  assert.equal(resolveEffectiveMinCacheTokens('gemini-2.5-pro', { ...DEFAULT_CONFIG, minCacheTokens: 1500 }), 1500);

  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const sharedHead = 'runtime-context-header '.repeat(8); // ~184 chars identical head
  const c1 = [
    { role: 'user', parts: [{ text: 'seed 0' }] },
    { role: 'user', parts: [{ text: `${sharedHead}cwd=old-dir` }] },
    { role: 'user', parts: [{ text: 'turn 1' }] },
  ];
  runTurn(engine, makeBody({ contents: c1 }), { promptTokenCount: 12000, cachedContentTokenCount: 9500, candidatesTokenCount: 20 });

  engine.recordDshEvent({ type: 'compaction/prune', data: {} });
  assert.equal(engine.dshEvents.length, 1);

  const c2 = [
    c1[0],
    { role: 'user', parts: [{ text: `${sharedHead}cwd=new-dir` }] },
    c1[2],
    { role: 'user', parts: [{ text: 'turn 2' }] },
  ];
  const miss = runTurn(engine, makeBody({ contents: c2 }), { promptTokenCount: 12100, cachedContentTokenCount: 0, candidatesTokenCount: 20 });
  const detail = miss.record.attribution.diff.differingTurnDetail;
  assert.equal(detail.index, 1);
  assert.ok(detail.diffOffset >= sharedHead.length, `expected diffOffset >= ${sharedHead.length}, got ${detail.diffOffset}`);
  assert.ok(detail.prevPreview.includes('old-dir'));
  assert.ok(detail.currPreview.includes('new-dir'));
  assert.ok(miss.record.aiHandoffPrompt.includes(`offset ~${detail.diffOffset}`));

  engine.clearHistory();
  assert.equal(engine.dshEvents.length, 0);
  assert.equal(engine.history.length, 0);
});
