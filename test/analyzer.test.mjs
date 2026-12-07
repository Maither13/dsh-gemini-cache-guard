import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/config.js';
import {
  CacheGuardEngine,
  applyGuardrails,
  buildAiHandoffPrompt,
  formatBytesSize,
  isCompactionSubrequest,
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

test('SYSTEM_INSTRUCTION_CHANGED captures lightweight ~40-char divergence snippet and isCompactionSubrequest distinguishes summarizer vs checkpoint', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const sysHead = 'You are Aurabot companion persona with rich memories and workspace guidelines. '.repeat(3); // >220 chars
  const removedBlock = '[DELETED_RULE: never skip daily memory reflection!!] ';
  const sysTail = 'Always keep responses warm and concise.';
  const c1 = [
    { role: 'user', parts: [{ text: 'seed 0' }] },
    { role: 'user', parts: [{ text: 'turn 1' }] },
  ];
  runTurn(engine, makeBody({ sys: `${sysHead}${removedBlock}${sysTail}`, contents: c1 }), {
    promptTokenCount: 10000,
    cachedContentTokenCount: 0,
    candidatesTokenCount: 30,
  });

  const c2 = [...c1, { role: 'model', parts: [{ text: 'hi' }] }, { role: 'user', parts: [{ text: 'turn 2' }] }];
  const sysMiss = runTurn(engine, makeBody({ sys: `${sysHead}${sysTail}`, contents: c2 }), {
    promptTokenCount: 10100,
    cachedContentTokenCount: 0,
    candidatesTokenCount: 25,
  });
  assert.equal(sysMiss.record.classification, 'MISS');
  const sDiff = sysMiss.record.attribution.diff.systemDiffDetail;
  assert.ok(sDiff, 'expected systemDiffDetail to be populated');
  assert.equal(sDiff.structureOrWhitespaceOnly, false);
  assert.ok(sDiff.diffOffset >= 200, `expected diffOffset >= 200, got ${sDiff.diffOffset}`);
  assert.ok(sDiff.prevSnippet.includes('DELETED_RULE'), `expected prevSnippet to include deleted block: ${sDiff.prevSnippet}`);
  assert.ok(sDiff.currSnippet.includes('Always keep responses'), `expected currSnippet to include post-split tail: ${sDiff.currSnippet}`);
  assert.ok(sysMiss.record.aiHandoffPrompt.includes('systemInstruction` 首处分叉'));
  assert.ok(sysMiss.record.aiHandoffPrompt.includes('变化前片段'));

  // Compaction helper contract: must match engine instruction, never match checkpoint preamble
  assert.equal(
    isCompactionSubrequest({
      contents: [
        { role: 'user', parts: [{ text: 'old turn' }] },
        { role: 'user', parts: [{ text: 'You are now acting as a compaction engine. Summarize cleanly.' }] },
      ],
    }).skip,
    true,
  );
  assert.equal(
    isCompactionSubrequest({
      contents: [
        { role: 'user', parts: [{ text: 'This is an automatically generated checkpoint of the preceding conversation.' }] },
        { role: 'user', parts: [{ text: 'new normal chat message' }] },
      ],
    }).skip,
    false,
  );
});

test('multimodal payloadBytes & imageCount metrics flag 20 MiB image kicks, upstream large-payload eviction, and session-scoped compaction failures', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  assert.equal(formatBytesSize(1536), '1.5 KiB');
  assert.equal(formatBytesSize(18 * 1024 * 1024), '18.00 MiB');

  const imgPart = { inlineData: { mimeType: 'image/png', data: 'QUJDREVGRw==' } };
  const audioPart = { inlineData: { mimeType: 'audio/ogg', data: 'T2dnUw==' } }; // voice must NOT count as image
  const c1 = [
    { role: 'user', parts: [{ text: 'seed 0' }, imgPart, audioPart] },
    { role: 'user', parts: [{ text: 'turn 1' }] },
  ];
  const runWithBytes = (body, usage, payloadBytes, dshSessionId = 'sess-A') => {
    const pending = engine.beginRequest(body, {
      model: 'gemini-3.8-flash',
      host: 'generativelanguage.googleapis.com',
      effectiveUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
      unwrappedRelay: false,
      appliedGuardrails: [],
      dshSessionId,
      payloadBytes,
    });
    return engine.completeRequest(pending, { status: 200, usageMetadata: usage, modelVersion: 'gemini-3.8-flash' });
  };

  // Turn 1: 1 image, 6 MiB
  const t1 = runWithBytes(makeBody({ contents: c1 }), { promptTokenCount: 15000, cachedContentTokenCount: 0, candidatesTokenCount: 20 }, 6 * 1024 * 1024);
  assert.equal(t1.record.fingerprint.imageCount, 1);
  assert.equal(t1.record.fingerprint.payloadBytes, 6 * 1024 * 1024);

  // Turn 2: +2 images => 3 images, 12 MiB HIT
  const c2 = [...c1, { role: 'model', parts: [{ text: 'nice pic' }] }, { role: 'user', parts: [{ text: 'more pics' }, imgPart, imgPart] }];
  const t2 = runWithBytes(makeBody({ contents: c2 }), { promptTokenCount: 18000, cachedContentTokenCount: 14500, candidatesTokenCount: 20 }, 12 * 1024 * 1024);
  assert.equal(t2.record.fingerprint.imageCount, 3);

  // Turn 3: +3 images => 6 images, 18.5 MiB exactPrefixPreserved MISS -> multimodal large-payload hint
  const c3 = [...c2, { role: 'model', parts: [{ text: 'seen' }] }, { role: 'user', parts: [{ text: 'burst' }, imgPart, imgPart, imgPart] }];
  const t3 = runWithBytes(makeBody({ contents: c3 }), { promptTokenCount: 22000, cachedContentTokenCount: 0, candidatesTokenCount: 20 }, Math.round(18.5 * 1024 * 1024));
  assert.equal(t3.record.classification, 'MISS');
  assert.ok(t3.record.aiHandoffPrompt.includes('18.50 MiB'));
  assert.ok(t3.record.aiHandoffPrompt.includes('图片 `6` 张 (本轮 +3 张'));
  assert.ok(t3.record.attribution.hints.some((h) => h.includes('换机调度')));

  // Session-scoped compaction/end failure on sess-B must NOT pollute sess-A, while sess-A failure appears in hints
  engine.recordDshEvent({ type: 'compaction/end', data: { error: { message: 'other session failed' } } }, 'sess-B');
  engine.recordDshEvent({ type: 'compaction/end', data: { error: { message: 'token budget overflow in summary' } } }, 'sess-A');

  // Turn 4: previous image stripped -> -2 images from 18.5 MiB turn => 20 MiB image kick hint + compaction/end error correlation
  const c4 = [
    { role: 'user', parts: [{ text: 'seed 0' }] }, // image stripped
    c1[1],
    c2[2],
    { role: 'user', parts: [{ text: 'more pics' }, imgPart] }, // 1 image stripped
    c3[4],
    c3[5],
    { role: 'model', parts: [{ text: 'ok' }] },
    { role: 'user', parts: [{ text: 'next' }] },
  ];
  const t4 = runWithBytes(makeBody({ contents: c4 }), { promptTokenCount: 19000, cachedContentTokenCount: 0, candidatesTokenCount: 20 }, 13 * 1024 * 1024);
  const hintsJoined = t4.record.attribution.hints.join('\n');
  assert.ok(hintsJoined.includes('20 MiB 踢图'), `expected 20 MiB hint in:\n${hintsJoined}`);
  assert.ok(hintsJoined.includes('token budget overflow in summary'), `expected sess-A compaction error in:\n${hintsJoined}`);
  assert.ok(!hintsJoined.includes('other session failed'), 'sess-B event leaked into sess-A');

  // Subsequent successful compaction/end clears remembered failure
  engine.recordDshEvent({ type: 'compaction/end', data: {} }, 'sess-A');
  assert.equal(engine._getRecentCompactionFailure('sess-A', Date.now()), null);
});

test('high-token >= 150k UPSTREAM_EVICTED hint, 15 MiB payload floor, failure clearing on shrinkage/reset/15m expiry, and >65k sys truncation notice', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const sysPrefix = 'A'.repeat(66_000);
  const imgPart = { inlineData: { mimeType: 'image/png', data: 'QUJDREVGRw==' } };
  const cBase = [
    { role: 'user', parts: [{ text: 'seed 0' }, imgPart] },
    { role: 'user', parts: [{ text: 'u1' }] },
    { role: 'model', parts: [{ text: 'm1' }] },
    { role: 'user', parts: [{ text: 'u2' }] },
    { role: 'model', parts: [{ text: 'm2' }] },
    { role: 'user', parts: [{ text: 'u3' }] },
  ];
  const runCustom = (body, usage, payloadBytes, sid = 'sess-hi') => {
    const pending = engine.beginRequest(body, {
      model: 'gemini-3.8-flash',
      host: 'generativelanguage.googleapis.com',
      effectiveUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
      dshSessionId: sid,
      payloadBytes,
    });
    return engine.completeRequest(pending, { status: 200, usageMetadata: usage, modelVersion: 'gemini-3.8-flash' });
  };

  // Prime HIT at 12 MiB
  runCustom(makeBody({ sys: `${sysPrefix} tail-one`, contents: cBase }), { promptTokenCount: 138000, cachedContentTokenCount: 130000, candidatesTokenCount: 20 }, 12 * 1024 * 1024);

  // 138k tokens & 12.1 MiB (< 15 MiB, delta < 2 MiB, +0 images) => neither >=150k compaction hint nor >=15 MiB payload-swap hint
  const cMid = [...cBase, { role: 'model', parts: [{ text: 'm3' }] }, { role: 'user', parts: [{ text: 'u4' }] }];
  const midMiss = runCustom(makeBody({ sys: `${sysPrefix} tail-one`, contents: cMid }), { promptTokenCount: 138500, cachedContentTokenCount: 0, candidatesTokenCount: 20 }, 12 * 1024 * 1024 + 100_000);
  const midHints = midMiss.record.attribution.hints.join('\n');
  assert.ok(!midHints.includes('150k'), `should not warn <150k at 138k: ${midHints}`);
  assert.ok(!midHints.includes('换机调度'), `should not trigger payload swap hint at 12.1 MiB: ${midHints}`);

  // Prime HIT again, then 155k MISS @ 15.5 MiB => triggers BOTH >=150k compaction hint and >=15 MiB payload-swap hint
  runCustom(makeBody({ sys: `${sysPrefix} tail-one`, contents: cMid }), { promptTokenCount: 152000, cachedContentTokenCount: 145000, candidatesTokenCount: 20 }, Math.round(15.2 * 1024 * 1024));
  const cHigh = [...cMid, { role: 'model', parts: [{ text: 'm4' }] }, { role: 'user', parts: [{ text: 'u5' }] }];
  const highMiss = runCustom(makeBody({ sys: `${sysPrefix} tail-one`, contents: cHigh }), { promptTokenCount: 155000, cachedContentTokenCount: 0, candidatesTokenCount: 20 }, Math.round(15.5 * 1024 * 1024));
  const highHints = highMiss.record.attribution.hints.join('\n');
  assert.ok(highHints.includes('150k') && highHints.includes('compaction'), `expected >=150k compaction hint: ${highHints}`);
  assert.ok(highHints.includes('换机调度'), `expected >=15 MiB swap hint: ${highHints}`);

  // System instruction diff beyond 65,536 chars prints truncation notice instead of misleading whitespace notice
  const cNext = [...cHigh, { role: 'model', parts: [{ text: 'm5' }] }, { role: 'user', parts: [{ text: 'u6' }] }];
  const truncMiss = runCustom(makeBody({ sys: `${sysPrefix} tail-two`, contents: cNext }), { promptTokenCount: 156000, cachedContentTokenCount: 0, candidatesTokenCount: 20 }, 16 * 1024 * 1024);
  assert.equal(truncMiss.record.attribution.diff.systemDiffDetail.truncatedBeyondLimit, true);
  assert.ok(truncMiss.record.aiHandoffPrompt.includes('65,536 字符截断窗口之后'));

  // Compaction failure clears after 15m TTL, system/message reset, or >=4 turn shrinkage
  engine.recordDshEvent({ type: 'compaction/end', data: { error: { message: 'err-a' } } }, 'sess-hi');
  assert.ok(engine._getRecentCompactionFailure('sess-hi', Date.now()));
  assert.equal(engine._getRecentCompactionFailure('sess-hi', Date.now() + 16 * 60_000), null);

  engine.recordDshEvent({ type: 'compaction/end', data: { error: { message: 'err-b' } } }, 'sess-hi');
  engine.recordDshEvent({ type: 'system/message', data: {} }, 'sess-hi');
  assert.equal(engine._getRecentCompactionFailure('sess-hi', Date.now()), null);

  engine.recordDshEvent({ type: 'compaction/end', data: { error: { message: 'err-c' } } }, 'sess-hi');
  // Significant contents shrinkage (12 -> 3 turns) clears stale compaction failure automatically
  runCustom(makeBody({ sys: `${sysPrefix} tail-two`, contents: cBase.slice(0, 3) }), { promptTokenCount: 65000, cachedContentTokenCount: 0, candidatesTokenCount: 20 }, 1024 * 1024);
  assert.equal(engine._getRecentCompactionFailure('sess-hi', Date.now()), null);
});
