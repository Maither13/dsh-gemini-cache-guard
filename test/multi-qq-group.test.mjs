import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { CacheGuardEngine, extractAurabotChatMeta } from '../lib/analyzer.js';
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/config.js';
import { GeminiCacheBreakerError, apply } from '../lib/index.js';

function toolSet(names) {
  return [{ functionDeclarations: names.map((name) => ({ name, description: name })) }];
}

const OWNER_TOOLS = toolSet(['qq_send_message', 'qq_list_stickers', 'read', 'write', 'bash', 'web_search']);
const SOCIAL_TOOLS = toolSet(['qq_send_message', 'qq_list_stickers']);
const GROUP_GUEST_TOOLS = toolSet(['qq_send_message', 'qq_list_stickers', 'web_search']);

const PRIVATE_SYS = { parts: [{ text: 'Persona + Private Rules '.repeat(120) }] };
const SOCIAL_SYS = { parts: [{ text: 'Persona + Social Rules '.repeat(120) }] };

function ownerPrivateTurn(qq, text) {
  return {
    role: 'user',
    parts: [{
      text: `【私聊】[22:10] 主人(${qq})：${text}\n【本条请求来源·程序校验】管理者（程序已核验）。只描述本条触发来源。`,
    }],
  };
}

function friendPrivateTurn(nick, qq, text) {
  return {
    role: 'user',
    parts: [{
      text: `【私聊】[22:11] ${nick}(${qq})：${text}\n【本条请求来源·程序校验】非主人普通用户，无主机与特权权限。`,
    }],
  };
}

function groupTurn(groupName, speakerNick, speakerQQ, text, isOwner) {
  const sourceNote = isOwner
    ? '【本条请求来源·程序校验】管理者（程序已核验）。只描述本条触发来源。'
    : '【本条请求来源·程序校验】非主人群友，仅限社交工具。';
  return {
    role: 'user',
    parts: [{
      text: `【注意：群友内容】\n【群聊 ${groupName}】刚才新说的（1 条）\n[1] [22:12] ${speakerNick}(${speakerQQ})：${text}\n${sourceNote}`,
    }],
  };
}

test('extractAurabotChatMeta parses private QQ, group chat name, and owner vs guest identity', () => {
  const mOwner = extractAurabotChatMeta([ownerPrivateTurn('10000001', 'hi')]);
  assert.deepEqual(mOwner, { chatKind: 'private', chatAnchor: 'private:10000001', senderIsOwner: true });

  const mFriend = extractAurabotChatMeta([friendPrivateTurn('小明', '88888888', '在吗')]);
  assert.deepEqual(mFriend, { chatKind: 'private', chatAnchor: 'private:88888888', senderIsOwner: false });

  const mGroupGuest = extractAurabotChatMeta([groupTurn('摸鱼技术群', '路人甲', '99999999', '看看', false)]);
  assert.deepEqual(mGroupGuest, { chatKind: 'group', chatAnchor: 'group:摸鱼技术群', senderIsOwner: false });

  const mGroupOwner = extractAurabotChatMeta([
    groupTurn('摸鱼技术群', '路人甲', '99999999', '看看', false),
    { role: 'model', parts: [{ text: '好哦' }] },
    groupTurn('摸鱼技术群', '主人', '10000001', '帮我查个日志', true),
  ]);
  assert.deepEqual(mGroupOwner, { chatKind: 'group', chatAnchor: 'group:摸鱼技术群', senderIsOwner: true });
});

test('multi-QQ private chats (owner + friendA + friendB sharing social systemPrompt) never cross-contaminate even after compaction', () => {
  const engine = new CacheGuardEngine(normalizeConfig(DEFAULT_CONFIG));
  const call = (body, usage) => {
    const p = engine.beginRequest(body, {
      model: 'gemini-3.8-flash',
      host: 'generativelanguage.googleapis.com',
      effectiveUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
    });
    return engine.completeRequest(p, { status: 200, usageMetadata: usage });
  };

  // Owner turn 1 & 2
  const oC1 = [ownerPrivateTurn('10000001', '你好'), { role: 'user', parts: [{ text: 'runtime' }] }];
  const rO1 = call({ systemInstruction: PRIVATE_SYS, tools: OWNER_TOOLS, contents: oC1 }, { promptTokenCount: 12000, candidatesTokenCount: 20 });
  const oC2 = [...oC1, { role: 'model', parts: [{ text: '早啊' }] }, ownerPrivateTurn('10000001', '吃饭了吗')];
  const rO2 = call({ systemInstruction: PRIVATE_SYS, tools: OWNER_TOOLS, contents: oC2 }, { promptTokenCount: 12300, cachedContentTokenCount: 9900, candidatesTokenCount: 20 });
  assert.equal(rO2.record.classification, 'HIT');

  // Friend A & Friend B share the EXACT same SOCIAL_SYS and SOCIAL_TOOLS!
  const aC1 = [friendPrivateTurn('朋友A', '88888888', '在吗'), { role: 'user', parts: [{ text: 'runtime' }] }];
  const rA1 = call({ systemInstruction: SOCIAL_SYS, tools: SOCIAL_TOOLS, contents: aC1 }, { promptTokenCount: 11000, candidatesTokenCount: 20 });
  const aC2 = [...aC1, { role: 'model', parts: [{ text: '在的' }] }, friendPrivateTurn('朋友A', '88888888', '玩啥呢')];
  const rA2 = call({ systemInstruction: SOCIAL_SYS, tools: SOCIAL_TOOLS, contents: aC2 }, { promptTokenCount: 11300, cachedContentTokenCount: 9000, candidatesTokenCount: 20 });
  assert.equal(rA2.record.classification, 'HIT');

  const bC1 = [friendPrivateTurn('朋友B', '77777777', '哈喽'), { role: 'user', parts: [{ text: 'runtime' }] }];
  const rB1 = call({ systemInstruction: SOCIAL_SYS, tools: SOCIAL_TOOLS, contents: bC1 }, { promptTokenCount: 11000, candidatesTokenCount: 20 });
  assert.equal(rB1.record.classification, 'COLD_START');
  assert.notEqual(rB1.record.streamId, rA1.record.streamId);
  assert.notEqual(rB1.record.streamId, rO1.record.streamId);

  // Now simulate Friend A compaction (contents[0] completely rewritten -> only anchor `private:88888888` preserves identity)
  // Even though Friend B was active MORE RECENTLY, Friend A must resolve back to Friend A's stream, NEVER Friend B!
  const aCompacted = [
    { role: 'user', parts: [{ text: '【摘要】之前和 朋友A(88888888) 聊过游戏' }] },
    friendPrivateTurn('朋友A', '88888888', '继续说刚才那局'),
  ];
  const rA3 = call({ systemInstruction: SOCIAL_SYS, tools: SOCIAL_TOOLS, contents: aCompacted }, { promptTokenCount: 7000, cachedContentTokenCount: 0, candidatesTokenCount: 20 });
  assert.equal(rA3.record.streamId, rA1.record.streamId);
  assert.equal(rA3.record.chatAnchor, 'private:88888888');
  assert.equal(rA3.record.classification, 'MISS');
  assert.ok(rA3.record.attribution.reasons.includes('HISTORY_REWRITTEN'));

  // Friend B's next turn must STILL HIT Friend B's own stream cleanly!
  const bC2 = [...bC1, { role: 'model', parts: [{ text: '嗨' }] }, friendPrivateTurn('朋友B', '77777777', '今天好冷')];
  const rB2 = call({ systemInstruction: SOCIAL_SYS, tools: SOCIAL_TOOLS, contents: bC2 }, { promptTokenCount: 11300, cachedContentTokenCount: 9000, candidatesTokenCount: 20 });
  assert.equal(rB2.record.streamId, rB1.record.streamId);
  assert.equal(rB2.record.classification, 'HIT');
});

test('group chat detects applyGroupGate owner/guest flips, alerts owner QQ naming group, and isolates breaker per stream', async () => {
  const prevHome = process.env.DSH_HOME;
  const prevFetch = globalThis.fetch;
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-gcg-group-'));
  process.env.DSH_HOME = tempHome;

  const qqMessages = [];
  let geminiCalls = 0;

  globalThis.fetch = async (url, init) => {
    if (String(url).includes('send_private_msg')) {
      qqMessages.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ status: 'ok', retcode: 0 }), { status: 200 });
    }
    geminiCalls += 1;
    const body = JSON.parse(init.body);
    const txt = JSON.stringify(body.contents);
    const lastTxt = JSON.stringify(body.contents.at(-1) ?? '');
    // Owner private chat always hits after turn 1; group chat breaks whenever tools flip!
    const isOwnerPrivate = txt.includes('主人(10000001)') && !txt.includes('【群聊');
    const cached = isOwnerPrivate
      ? (txt.includes('私聊第二句') ? 27500 : 0)
      : (lastTxt.includes('群友连续第二句') ? 27000 : 0);
    return new Response(JSON.stringify({
      modelVersion: 'gemini-3.8-flash',
      usageMetadata: { promptTokenCount: 30000, cachedContentTokenCount: cached, candidatesTokenCount: 25 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let snapRef = null;
  let resetRef = null;
  const mockCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn) => fn(),
    inject: (deps, cb) => {
      if (deps.includes('webServer')) {
        cb({
          connection: { requestRejection: () => undefined },
          webServer: {
            register: (s) => {
              if (s.path.endsWith('/snapshot')) snapRef = s.handler;
              if (s.path.endsWith('/reset-breaker')) resetRef = s.handler;
              return () => {};
            },
          },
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

    const post = (body) => globalThis.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    // 1) Owner private chat warms up cleanly
    const o1 = [ownerPrivateTurn('10000001', '私聊第一句')];
    const o2 = [...o1, { role: 'model', parts: [{ text: '好' }] }, ownerPrivateTurn('10000001', '私聊第二句')];
    await post({ systemInstruction: PRIVATE_SYS, tools: OWNER_TOOLS, contents: o1 });
    await post({ systemInstruction: PRIVATE_SYS, tools: OWNER_TOOLS, contents: o2 });

    // 2) Group chat starts with guest -> warms up with guest turn 2 -> flips to owner -> flips back to guest (2 consecutive MISSes -> trips group breaker!)
    const g1 = [groupTurn('测试吹水群', '路人甲', '11111111', '群友第一句', false)];
    const g2 = [...g1, { role: 'model', parts: [{ text: '嗯' }] }, groupTurn('测试吹水群', '路人乙', '22222222', '群友连续第二句', false)];
    const g3Owner = [...g2, { role: 'model', parts: [{ text: '嗯嗯' }] }, groupTurn('测试吹水群', '主人', '10000001', '主人插话', true)];
    const g4Guest = [...g3Owner, { role: 'model', parts: [{ text: '好的主人' }] }, groupTurn('测试吹水群', '路人甲', '11111111', '路人接话', false)];
    const g5Next = [...g4Guest, { role: 'model', parts: [{ text: '哈哈' }] }, groupTurn('测试吹水群', '路人乙', '22222222', '再发一句', false)];

    await post({ systemInstruction: SOCIAL_SYS, tools: GROUP_GUEST_TOOLS, contents: g1 }); // COLD
    await post({ systemInstruction: SOCIAL_SYS, tools: GROUP_GUEST_TOOLS, contents: g2 }); // HIT
    await post({ systemInstruction: SOCIAL_SYS, tools: OWNER_TOOLS, contents: g3Owner }); // MISS #1 (group guest->owner)
    await post({ systemInstruction: SOCIAL_SYS, tools: GROUP_GUEST_TOOLS, contents: g4Guest }); // MISS #2 (group owner->guest) -> Trips group breaker!
    await new Promise((r) => setTimeout(r, 80));

    // Verify QQ alert went ONLY to ownerQQ 10000001 and explicitly names group:测试吹水群
    assert.ok(qqMessages.length >= 1);
    const lastQq = qqMessages.at(-1);
    assert.equal(lastQq.user_id, 10000001);
    assert.ok(lastQq.message[0].data.text.includes('group:测试吹水群'));
    assert.ok(lastQq.message[0].data.text.includes('applyGroupGate') || lastQq.message[0].data.text.includes('TOOLS_CHANGED'));

    // Group chat turn 5 MUST be blocked BEFORE hitting API!
    await assert.rejects(
      () => post({ systemInstruction: SOCIAL_SYS, tools: GROUP_GUEST_TOOLS, contents: g5Next }),
      (err) => err instanceof GeminiCacheBreakerError && err.code === 'GEMINI_CACHE_BREAKER_TRIPPED',
    );

    // CRITICAL: Owner's private chat (`private:10000001`) must STILL succeed unimpeded!
    const callsBeforeOwner = geminiCalls;
    const o3 = [...o2, { role: 'model', parts: [{ text: '吃过了' }] }, ownerPrivateTurn('10000001', '私聊第二句延续')];
    await post({ systemInstruction: PRIVATE_SYS, tools: OWNER_TOOLS, contents: o3 });
    assert.equal(geminiCalls, callsBeforeOwner + 1);

    // Check snapshot alerts contain explicit applyGroupGate flip hint
    let snapJson = '';
    await snapRef({ method: 'GET', headers: {} }, { writeHead: () => {}, end: (b) => { snapJson = b; } });
    const parsed = JSON.parse(snapJson);
    const groupAlert = parsed.snapshot.recentAlerts.find((a) => a.chatAnchor === 'group:测试吹水群');
    assert.ok(groupAlert);
    assert.ok(groupAlert.hints.some((h) => h.includes('applyGroupGate')));

    // Per-stream reset via reset-breaker { streamId } unblocks group stream cleanly
    assert.equal(parsed.snapshot.breakerState.trippedStreams.length, 1);
    let resetBody = '';
    await resetRef(
      { method: 'POST', body: { streamId: groupAlert.streamId } },
      { writeHead: () => {}, end: (b) => { resetBody = b; } },
    );
    assert.equal(JSON.parse(resetBody).snapshot.breakerState.tripped, false);
    await post({ systemInstruction: SOCIAL_SYS, tools: GROUP_GUEST_TOOLS, contents: g5Next });

    dispose();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test('two distinct QQ groups sharing identical group name remain strictly isolated via DSH currentInitiator sessionId', async () => {
  const prevHome = process.env.DSH_HOME;
  const prevFetch = globalThis.fetch;
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-gcg-samesess-'));
  process.env.DSH_HOME = tempHome;

  const als = new AsyncLocalStorage();
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const txt = JSON.stringify(body.contents);
    const cached = txt.includes('第二句') ? 9000 : 0;
    return new Response(JSON.stringify({
      modelVersion: 'gemini-3.8-flash',
      usageMetadata: { promptTokenCount: 11000, cachedContentTokenCount: cached, candidatesTokenCount: 20 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let snapHandler = null;
  const mockCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn) => fn(),
    get: (name) => (name === 'agents' ? { currentInitiator: () => als.getStore() } : undefined),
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
    const post = (sessionId, body) =>
      als.run({ session: { id: sessionId } }, () =>
        globalThis.fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      );

    // Two DIFFERENT groups both named "同名群" -> distinct DSH sessionIds!
    await post('session-group-111', {
      systemInstruction: SOCIAL_SYS,
      tools: GROUP_GUEST_TOOLS,
      contents: [groupTurn('同名群', '路人', '10001', '群1第一句', false)],
    });
    await post('session-group-222', {
      systemInstruction: SOCIAL_SYS,
      tools: GROUP_GUEST_TOOLS,
      contents: [groupTurn('同名群', '路人', '20002', '群2第一句', false)],
    });
    // Group 1 compacts & rewrites contents[0] completely (even though group name matches Group 2!)
    await post('session-group-111', {
      systemInstruction: SOCIAL_SYS,
      tools: GROUP_GUEST_TOOLS,
      contents: [{ role: 'user', parts: [{ text: '【摘要】群1压缩后的新开头' }] }],
    });
    // Group 2 continues cleanly with HIT
    await post('session-group-222', {
      systemInstruction: SOCIAL_SYS,
      tools: GROUP_GUEST_TOOLS,
      contents: [
        groupTurn('同名群', '路人', '20002', '群2第一句', false),
        { role: 'model', parts: [{ text: '嗯' }] },
        groupTurn('同名群', '路人', '20002', '群2第二句', false),
      ],
    });
    await new Promise((r) => setTimeout(r, 60));

    let snapJson = '';
    await snapHandler({ method: 'GET', headers: {} }, { writeHead: () => {}, end: (b) => { snapJson = b; } });
    const hist = JSON.parse(snapJson).snapshot.recentHistory;
    assert.equal(hist.length, 4);

    // Latest call (#4) is session-group-222 -> must be HIT on Group 2's own stream!
    const call4 = hist.find((h) => h.callSeq === 4);
    const call3 = hist.find((h) => h.callSeq === 3);
    const call2 = hist.find((h) => h.callSeq === 2);
    const call1 = hist.find((h) => h.callSeq === 1);
    assert.equal(call4.classification, 'HIT');
    assert.equal(call4.streamId, call2.streamId);
    assert.equal(call3.streamId, call1.streamId);
    assert.notEqual(call3.streamId, call4.streamId);

    dispose();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});
