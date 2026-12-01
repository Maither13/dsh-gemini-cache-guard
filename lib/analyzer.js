/**
 * analyzer.js — Core telemetry, lineage tracking, prefix segment hashing,
 * miss/drop root-cause attribution, AI-handoff prompt synthesis, and safe
 * non-destructive canonicalization guardrails.
 */

import { createHash } from 'node:crypto';
import { isPlainObject } from './config.js';

function sha16(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

/** Deterministic recursive JSON stringifier (treats object key ordering canonically). */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function sanitizePreview(text, maxLen = 80) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

const MAX_TURN_TEXT_CHARS = 32_768;
const MAX_STREAM_TEXT_BUDGET = 131_072;
const MAX_TRACKED_STREAMS = 200;

export function createEmptyStats() {
  return {
    matchedRequests: 0,
    eligibleRequests: 0,
    hits: 0,
    misses: 0,
    partialDrops: 0,
    coldStarts: 0,
    belowThreshold: 0,
    errors: 0,
    breakerTrips: 0,
    guardrailMutations: 0,
    totalPromptTokens: 0,
    totalCachedTokens: 0,
    totalUncachedTokens: 0,
    totalCandidatesTokens: 0,
    estimatedSavedUsd: 0,
    estimatedActualUsd: 0,
    totalWastedUsd: 0,
  };
}

export function normalizeStats(raw) {
  const base = createEmptyStats();
  if (!isPlainObject(raw)) return base;
  for (const key of Object.keys(base)) {
    const val = Number(raw[key]);
    if (Number.isFinite(val) && val >= 0) base[key] = val;
  }
  return base;
}

export function resolveEffectiveMinCacheTokens(model, config) {
  const configured = Number(config?.minCacheTokens ?? 4096);
  if (configured === 4096 && typeof model === 'string' && /gemini-2\.5(?:-|$)/i.test(model)) {
    return 2048;
  }
  return configured;
}

function extractTurnComparableText(entry, remainingBudget) {
  if (!entry || !Array.isArray(entry.parts) || remainingBudget <= 0) return '';
  const chunks = [];
  for (const part of entry.parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') {
      chunks.push(part.text);
    } else if (part.functionCall) {
      chunks.push(JSON.stringify(part.functionCall));
    } else if (part.functionResponse) {
      chunks.push(JSON.stringify(part.functionResponse));
    } else if (part.inlineData) {
      const mime = part.inlineData.mimeType ?? 'bin';
      const len = String(part.inlineData.data ?? '').length;
      chunks.push(`[inline:${mime}:${len}b]`);
    } else {
      chunks.push(JSON.stringify(part));
    }
  }
  const normalized = chunks.join('\n').replace(/\s+/g, ' ').trim();
  return normalized.slice(0, Math.min(MAX_TURN_TEXT_CHARS, remainingBudget));
}

function extractContentsComparableTexts(rawContents) {
  if (!Array.isArray(rawContents) || rawContents.length === 0) return [];
  let budget = MAX_STREAM_TEXT_BUDGET;
  return rawContents.map((entry) => {
    const txt = extractTurnComparableText(entry, budget);
    budget = Math.max(0, budget - txt.length);
    return txt;
  });
}

function extractDiffContext(prevText, currText) {
  if (typeof prevText !== 'string' || typeof currText !== 'string') return null;
  const limit = Math.min(prevText.length, currText.length);
  let diffAt = 0;
  while (diffAt < limit && prevText.charCodeAt(diffAt) === currText.charCodeAt(diffAt)) {
    diffAt += 1;
  }
  if (diffAt < 55) {
    return {
      diffOffset: diffAt,
      prevSnippet: prevText.slice(0, 90),
      currSnippet: currText.slice(0, 90),
    };
  }
  const start = Math.max(0, diffAt - 28);
  const clip = (str) => {
    const body = str.slice(start, diffAt + 64);
    return `${start > 0 ? '...' : ''}${body}${str.length > diffAt + 64 ? '...' : ''}`;
  };
  return {
    diffOffset: diffAt,
    prevSnippet: clip(prevText),
    currSnippet: clip(currText),
  };
}

function summarizeParts(parts, includePreviews) {
  if (!Array.isArray(parts)) return { charLen: 0, partKinds: [], hasThoughtSig: false, preview: '' };
  let charLen = 0;
  const partKinds = [];
  let hasThoughtSig = false;
  let preview = '';

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.thoughtSignature || part.thought) hasThoughtSig = true;
    if (typeof part.text === 'string') {
      partKinds.push(part.thought ? 'thought' : 'text');
      charLen += part.text.length;
      if (includePreviews && !preview && !part.thought) {
        preview = sanitizePreview(part.text);
      }
    } else if (part.functionCall) {
      partKinds.push(`fnCall:${part.functionCall.name ?? '?'}`);
      charLen += JSON.stringify(part.functionCall).length;
    } else if (part.functionResponse) {
      partKinds.push(`fnResp:${part.functionResponse.name ?? '?'}`);
      charLen += JSON.stringify(part.functionResponse).length;
    } else if (part.inlineData) {
      partKinds.push(`inline:${part.inlineData.mimeType ?? 'bin'}`);
      charLen += String(part.inlineData.data ?? '').length;
    } else {
      partKinds.push(Object.keys(part)[0] ?? 'other');
    }
  }
  return { charLen, partKinds, hasThoughtSig, preview };
}

function flattenTextFromField(field) {
  if (field === undefined || field === null) return '';
  if (typeof field === 'string') return field;
  if (typeof field === 'object' && Array.isArray(field.parts)) {
    return field.parts.map((p) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p))).join('\n');
  }
  return JSON.stringify(field);
}

/**
 * Extract Aurabot multi-QQ / group-chat routing metadata from message text
 * so private chats across different QQ accounts and different groups never collide.
 */
export function extractAurabotChatMeta(rawContents) {
  if (!Array.isArray(rawContents) || rawContents.length === 0) {
    return { chatKind: null, chatAnchor: '', senderIsOwner: null };
  }
  const collectText = (entry) =>
    Array.isArray(entry?.parts)
      ? entry.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
      : '';

  const firstText = collectText(rawContents[0]);
  const lastText = collectText(rawContents[rawContents.length - 1]);
  const candidates = [firstText, lastText];

  let chatKind = null;
  let chatAnchor = '';
  for (const txt of candidates) {
    const gm = /【群聊\s+([^】\n]+)】/.exec(txt);
    if (gm) {
      chatKind = 'group';
      chatAnchor = `group:${gm[1].trim()}`;
      break;
    }
    const pm = /【私聊】\[[^\]]+\]\s*[^()\n]*\((\d{5,12})\)：/.exec(txt);
    if (pm) {
      chatKind = 'private';
      chatAnchor = `private:${pm[1]}`;
      break;
    }
  }

  let senderIsOwner = null;
  if (lastText.includes('【本条请求来源·程序校验】')) {
    senderIsOwner = lastText.includes('管理者（程序已核验）');
  }

  return { chatKind, chatAnchor, senderIsOwner };
}

function extractToolsInfo(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return { toolsCount: 0, toolsHash: sha16('[]'), toolsMap: [] };
  }
  const entries = [];
  for (let i = 0; i < tools.length; i++) {
    const block = tools[i];
    if (block && Array.isArray(block.functionDeclarations)) {
      for (const fn of block.functionDeclarations) {
        const name = String(fn?.name ?? `anon_${i}`);
        entries.push({ name, hash: sha16(stableStringify(fn)) });
      }
    } else if (block && typeof block === 'object') {
      const name = `[builtin:${Object.keys(block).sort().join('+')}]`;
      entries.push({ name, hash: sha16(stableStringify(block)) });
    }
  }
  return {
    toolsCount: entries.length,
    toolsHash: sha16(JSON.stringify(tools)),
    toolsMap: entries,
  };
}

/**
 * Apply low/zero-side-effect fragmentation guardrails cleanly.
 * Only replaces fields when an enabled guardrail detects real unsorted drift,
 * returning `changed: false` when incoming JSON already matches canonical form.
 */
export function applyGuardrails(parsedBody, guardrails) {
  if (!isPlainObject(parsedBody) || !guardrails) {
    return { changed: false, applied: [], body: parsedBody };
  }
  const applied = [];
  let next = parsedBody;
  const ensureCopy = () => {
    if (next === parsedBody) next = { ...parsedBody };
    return next;
  };

  if (guardrails.stabilizeSafetyOrder && Array.isArray(parsedBody.safetySettings) && parsedBody.safetySettings.length > 1) {
    const originalJson = JSON.stringify(parsedBody.safetySettings);
    const sorted = [...parsedBody.safetySettings].sort((a, b) => {
      const ca = String(a?.category ?? '');
      const cb = String(b?.category ?? '');
      if (ca !== cb) return ca < cb ? -1 : 1;
      const ta = String(a?.threshold ?? '');
      const tb = String(b?.threshold ?? '');
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
    if (JSON.stringify(sorted) !== originalJson) {
      ensureCopy().safetySettings = sorted;
      applied.push('stabilizeSafetyOrder');
    }
  }

  if (guardrails.stabilizeToolOrder && Array.isArray(parsedBody.tools)) {
    let anyChanged = false;
    const nextTools = parsedBody.tools.map((block) => {
      if (!block || !Array.isArray(block.functionDeclarations) || block.functionDeclarations.length <= 1) {
        return block;
      }
      const before = JSON.stringify(block.functionDeclarations);
      const sortedDecls = [...block.functionDeclarations].sort((a, b) => {
        const na = String(a?.name ?? '');
        const nb = String(b?.name ?? '');
        return na < nb ? -1 : na > nb ? 1 : 0;
      });
      if (JSON.stringify(sortedDecls) !== before) {
        anyChanged = true;
        return { ...block, functionDeclarations: sortedDecls };
      }
      return block;
    });
    if (anyChanged) {
      ensureCopy().tools = nextTools;
      applied.push('stabilizeToolOrder');
    }
  }

  if (guardrails.canonicalizeConfigKeys) {
    const canonicalizeObject = (val) => {
      if (val === null || typeof val !== 'object') return { value: val, changed: false };
      if (Array.isArray(val)) {
        let changed = false;
        const out = val.map((item) => {
          const res = canonicalizeObject(item);
          if (res.changed) changed = true;
          return res.value;
        });
        return { value: changed ? out : val, changed };
      }
      const rawKeys = Object.keys(val);
      const sortedKeys = [...rawKeys].sort();
      let changed = rawKeys.some((k, idx) => k !== sortedKeys[idx]);
      const out = {};
      for (const k of sortedKeys) {
        const res = canonicalizeObject(val[k]);
        if (res.changed) changed = true;
        out[k] = res.value;
      }
      return { value: changed ? out : val, changed };
    };
    for (const key of ['generationConfig', 'toolConfig']) {
      if (isPlainObject(parsedBody[key])) {
        const res = canonicalizeObject(parsedBody[key]);
        if (res.changed) {
          ensureCopy()[key] = res.value;
          if (!applied.includes('canonicalizeConfigKeys')) applied.push('canonicalizeConfigKeys');
        }
      }
    }
  }

  return { changed: applied.length > 0, applied, body: next };
}

/**
 * Extract segment-level hashes & structural fingerprint from a Gemini request body.
 */
export function extractRequestFingerprint(body, meta, config) {
  const sysText = flattenTextFromField(body?.systemInstruction);
  const systemInstructionHash = sha16(JSON.stringify(body?.systemInstruction ?? null));
  const systemInstructionLen = sysText.length;
  const systemPreview = config?.includeContentPreviews !== false ? sanitizePreview(sysText, 100) : '';

  const toolsInfo = extractToolsInfo(body?.tools);
  const safetySettingsHash = sha16(JSON.stringify(body?.safetySettings ?? null));
  const safetyCount = Array.isArray(body?.safetySettings) ? body.safetySettings.length : 0;

  const genCfg = isPlainObject(body?.generationConfig) ? body.generationConfig : {};
  const generationConfigHash = sha16(JSON.stringify(genCfg));
  const generationConfigSubHashes = {};
  for (const k of Object.keys(genCfg).sort()) {
    generationConfigSubHashes[k] = sha16(JSON.stringify(genCfg[k]));
  }

  const toolConfigHash = sha16(JSON.stringify(body?.toolConfig ?? null));
  const serviceTier = typeof body?.serviceTier === 'string' ? body.serviceTier : null;
  const cachedContent = typeof body?.cachedContent === 'string' ? body.cachedContent : null;

  const rawContents = Array.isArray(body?.contents) ? body.contents : [];
  const chatMeta = extractAurabotChatMeta(rawContents);
  const contents = rawContents.map((entry, index) => {
    const role = String(entry?.role ?? 'user');
    const summary = summarizeParts(entry?.parts, config?.includeContentPreviews !== false);
    return {
      index,
      role,
      charLen: summary.charLen,
      partKinds: summary.partKinds,
      hasThoughtSig: summary.hasThoughtSig,
      preview: summary.preview,
      hash: sha16(JSON.stringify(entry)),
    };
  });

  const firstContentHash = contents[0]?.hash ?? 'empty';
  const totalContentChars = contents.reduce((sum, c) => sum + c.charLen, 0);

  const dshSessionId = typeof meta?.dshSessionId === 'string' ? meta.dshSessionId.trim() : '';

  return {
    model: meta.model ?? 'unknown',
    host: meta.host ?? 'unknown',
    effectiveUrl: meta.effectiveUrl ?? '',
    unwrappedRelay: Boolean(meta.unwrappedRelay),
    appliedGuardrails: meta.appliedGuardrails ?? [],
    dshSessionId,
    chatKind: chatMeta.chatKind,
    chatAnchor: chatMeta.chatAnchor,
    senderIsOwner: chatMeta.senderIsOwner,
    systemInstructionHash,
    systemInstructionLen,
    systemPreview,
    toolsHash: toolsInfo.toolsHash,
    toolsCount: toolsInfo.toolsCount,
    toolsMap: toolsInfo.toolsMap,
    safetySettingsHash,
    safetyCount,
    generationConfigHash,
    generationConfigSubHashes,
    generationConfig: genCfg,
    toolConfigHash,
    serviceTier,
    cachedContent,
    contentsCount: contents.length,
    contents,
    firstContentHash,
    totalContentChars,
    streamSignature: dshSessionId
      ? `${meta.model ?? 'unknown'}|sess:${dshSessionId}`
      : `${meta.model ?? 'unknown'}|${chatMeta.chatAnchor}|${firstContentHash}`,
  };
}

/**
 * Diff two request fingerprints segment by segment to pinpoint any prefix divergence.
 */
export function diffFingerprints(prev, curr, textPair = null) {
  if (!prev || !curr) return null;

  const reasons = [];
  const sameSystemInstruction = prev.systemInstructionHash === curr.systemInstructionHash;
  if (!sameSystemInstruction) reasons.push('SYSTEM_INSTRUCTION_CHANGED');

  const sameTools = prev.toolsHash === curr.toolsHash;
  let addedTools = [];
  let removedTools = [];
  let modifiedTools = [];
  if (!sameTools) {
    reasons.push('TOOLS_CHANGED');
    const prevMap = new Map((prev.toolsMap ?? []).map((t) => [t.name, t.hash]));
    const currMap = new Map((curr.toolsMap ?? []).map((t) => [t.name, t.hash]));
    for (const [name, hash] of currMap) {
      if (!prevMap.has(name)) addedTools.push(name);
      else if (prevMap.get(name) !== hash) modifiedTools.push(name);
    }
    for (const name of prevMap.keys()) {
      if (!currMap.has(name)) removedTools.push(name);
    }
  }

  const sameSafetySettings = prev.safetySettingsHash === curr.safetySettingsHash;
  if (!sameSafetySettings) reasons.push('SAFETY_SETTINGS_CHANGED');

  const sameToolConfig = prev.toolConfigHash === curr.toolConfigHash;
  if (!sameToolConfig) reasons.push('TOOL_CONFIG_CHANGED');

  const sameGenerationConfig = prev.generationConfigHash === curr.generationConfigHash;
  const changedGenKeys = [];
  if (!sameGenerationConfig) {
    reasons.push('GENERATION_CONFIG_CHANGED');
    const allKeys = new Set([
      ...Object.keys(prev.generationConfigSubHashes ?? {}),
      ...Object.keys(curr.generationConfigSubHashes ?? {}),
    ]);
    for (const k of [...allKeys].sort()) {
      if (prev.generationConfigSubHashes?.[k] !== curr.generationConfigSubHashes?.[k]) {
        changedGenKeys.push(k);
      }
    }
  }

  const sameServiceTier = prev.serviceTier === curr.serviceTier && prev.cachedContent === curr.cachedContent;
  if (!sameServiceTier) reasons.push('TOP_LEVEL_PARAM_CHANGED');

  const sharedLen = Math.min(prev.contents.length, curr.contents.length);
  let firstDifferingContentIndex = -1;
  for (let i = 0; i < sharedLen; i++) {
    if (prev.contents[i].hash !== curr.contents[i].hash) {
      firstDifferingContentIndex = i;
      break;
    }
  }
  const historyTruncated = curr.contents.length < prev.contents.length;
  const historyRewritten = firstDifferingContentIndex !== -1 || historyTruncated;
  if (historyRewritten) reasons.push('HISTORY_REWRITTEN');

  let differingTurnDetail = null;
  if (firstDifferingContentIndex !== -1) {
    const pTurn = prev.contents[firstDifferingContentIndex];
    const cTurn = curr.contents[firstDifferingContentIndex];
    const snippetCtx = extractDiffContext(
      textPair?.prevTexts?.[firstDifferingContentIndex],
      textPair?.currTexts?.[firstDifferingContentIndex],
    );
    differingTurnDetail = {
      index: firstDifferingContentIndex,
      prevRole: pTurn.role,
      currRole: cTurn.role,
      prevCharLen: pTurn.charLen,
      currCharLen: cTurn.charLen,
      charDelta: cTurn.charLen - pTurn.charLen,
      diffOffset: snippetCtx ? snippetCtx.diffOffset : 0,
      prevPreview: snippetCtx ? snippetCtx.prevSnippet : pTurn.preview,
      currPreview: snippetCtx ? snippetCtx.currSnippet : cTurn.preview,
    };
  } else if (historyTruncated) {
    differingTurnDetail = {
      index: curr.contents.length,
      truncatedFrom: prev.contents.length,
      truncatedTo: curr.contents.length,
    };
  }

  const exactPrefixPreserved =
    sameSystemInstruction &&
    sameTools &&
    sameSafetySettings &&
    sameToolConfig &&
    sameServiceTier &&
    !historyRewritten;

  return {
    reasons,
    sameSystemInstruction,
    systemLenDelta: curr.systemInstructionLen - prev.systemInstructionLen,
    sameTools,
    prevToolsCount: prev.toolsCount,
    currToolsCount: curr.toolsCount,
    addedTools,
    removedTools,
    modifiedTools,
    sameSafetySettings,
    sameToolConfig,
    sameGenerationConfig,
    changedGenKeys,
    sameServiceTier,
    prevContentsCount: prev.contentsCount,
    currContentsCount: curr.contentsCount,
    firstDifferingContentIndex,
    historyTruncated,
    historyRewritten,
    differingTurnDetail,
    exactPrefixPreserved,
  };
}

function inferDshHints(diff, recentDshEvents, prevRecord, currRecord, diagnostics = null) {
  const hints = [];

  if (!diff) return hints;

  if (!diff.sameTools) {
    const qqCount = (arr) => arr.filter((n) => n.startsWith('qq_')).length;
    const currFp = currRecord.fingerprint;
    const prevFp = prevRecord.fingerprint;
    const isGroup = currFp.chatKind === 'group' || prevFp.chatKind === 'group';
    const roleChanged =
      prevFp.senderIsOwner !== null
      && currFp.senderIsOwner !== null
      && prevFp.senderIsOwner !== currFp.senderIsOwner;

    if (isGroup && roleChanged) {
      const fromRole = prevFp.senderIsOwner ? '主人' : '群友';
      const toRole = currFp.senderIsOwner ? '主人' : '群友';
      hints.push(
        `检测到群聊「${currFp.chatAnchor || 'group'}」发言身份从「${fromRole}」切换为「${toRole}」，`
        + `触发了 Aurabot 群聊工具闸 applyGroupGate 动态收放本机工具（${diff.prevToolsCount} -> ${diff.currToolsCount}），`
        + `导致每次身份交替都会打碎 tools 前缀缓存。`,
      );
    } else if (diff.removedTools.length > 0 && qqCount(diff.removedTools) === 0 && diff.currToolsCount > 0) {
      hints.push(
        `tools 数量从 ${diff.prevToolsCount} 降到 ${diff.currToolsCount}（移除了 ${diff.removedTools.length} 个全局工具，保留了 qq_* 工具），`
        + `极可能是 Aurabot 后台轮次（如 purpose 触发 noTools: true）或群聊工具闸（applyGroupGate）调用了 tools.restrict，导致工具 schema 前缀碎裂。`,
      );
    } else if (diff.addedTools.length > 0 && qqCount(diff.addedTools) === 0 && diff.prevToolsCount > 0) {
      hints.push(
        `tools 数量从 ${diff.prevToolsCount} 恢复/增加到 ${diff.currToolsCount}（新增 ${diff.addedTools.length} 个工具），`
        + `属于之前被临时收起工具（purpose/群聊工具闸/模块开关）后的再次前缀重建。`,
      );
    } else {
      hints.push(`tools 声明集合变化（+${diff.addedTools.length} / -${diff.removedTools.length} / ~${diff.modifiedTools.length}），Gemini 会重新编译整段工具定义及之后全部历史。`);
    }
  }

  if (!diff.sameSystemInstruction) {
    hints.push(
      `systemInstruction 发生改变（长度 ${prevRecord.fingerprint.systemInstructionLen} -> ${currRecord.fingerprint.systemInstructionLen}）。`
      + `注意 DSH 对 Google 路由未启用对话中 system update（supportsMidConvoSystemMessages），改动 systemPrompt 会直接替换节点 0 并清空整段缓存。`
    );
  }

  if (diff.historyRewritten) {
    if (diff.historyTruncated) {
      hints.push(
        `会话历史数组长度被截断（contents 从 ${diff.prevContentsCount} 条减至 ${diff.currContentsCount} 条），`
        + `常见原因：触发了 compaction-basic 历史压缩或切换/重置了对话。`
      );
    } else if (diff.differingTurnDetail) {
      const d = diff.differingTurnDetail;
      hints.push(
        `第 contents[${d.index}] 条历史（role=${d.prevRole}->${d.currRole}）内容被原地改写（字符数 ${d.prevCharLen}->${d.currCharLen}）。`
        + `若为 tool 结果变短，通常是 tool-result-pruner 触发原位替换（surfaceOp: replace）；若 index=1（runtime-context），则可能环境快照发生了变化。`
      );
    }
  }

  if (!diff.sameGenerationConfig && diff.changedGenKeys.length > 0) {
    hints.push(`generationConfig 键变化（${diff.changedGenKeys.join(', ')}），部分路线下推理强度（thinkingConfig）等参数变动会影响前缀命中。`);
  }

  if (!diff.sameSafetySettings) {
    hints.push('safetySettings 发生变化，请检查配置或是否有插件排序/覆盖顺序不一致。');
  }

  if (recentDshEvents.length > 0) {
    const names = [...new Set(recentDshEvents.map((e) => e.summary || e.type))];
    hints.push(`期间观测到的 DSH 会话事件：${names.join('；')}。`);
  }

  if (diff.exactPrefixPreserved) {
    const idleSec = Math.round((currRecord.startedAt - prevRecord.startedAt) / 1000);
    const idleStr = idleSec >= 60 ? `${(idleSec / 60).toFixed(1)} 分钟` : `${idleSec} 秒`;
    if (!diff.sameGenerationConfig) {
      hints.push(`systemInstruction / tools / 历史 contents 字节完全一致，仅 generationConfig (${diff.changedGenKeys.join(', ')}) 变化，怀疑该参数变动导致缓存未命中（距上轮间隔 ${idleStr}）。`);
    } else {
      if (diagnostics?.parameterOrderWarning) {
        hints.push(
          '注意：检测到 dsh-gemini-parameter 在本插件之前加载（包裹在更内层），它动态注入或修改的 safetySettings / officialParams（如 thinkingConfig、serviceTier）不会反映在本插件的请求指纹里；建议在 profile package.json 的 dsh.profile.bundles 中把 dsh-gemini-cache-guard 放到 dsh-gemini-parameter 前面。',
        );
      }
      hints.push(
        `systemInstruction、tools、safetySettings 与前面全部历史 contents 字节 100% 一致，但服务端仍返回 0 命中（距上轮 ${idleStr}）。`
        + `这说明并非 DSH/Aurabot 改坏了前缀，而是：1) Google 隐式缓存因空闲/后端调度被自然清理；或 2) 所用 API 中转站/网关对请求做了解析重排、改头尾或路由到了不同后端池。`
      );
    }
  }

  return hints;
}

/**
 * Build a ready-to-paste Markdown prompt so the user can hand any miss/drop
 * straight to an AI assistant for root-cause repair.
 */
export function buildAiHandoffPrompt(record) {
  if (!record) return '';
  const attr = record.attribution;
  const diff = attr?.diff;
  const lines = [
    '# Gemini 隐式缓存异常诊断报告（请帮我定位并修复）',
    '',
    `- **状态**: \`${record.classification}\``,
    `- **时间**: ${record.startedAtIso}`,
    `- **模型 / Host**: \`${record.model}\` @ \`${record.host}\`${record.unwrappedRelay ? ' (经代理路径解包)' : ''}`,
    `- **会话 / Stream**: ${record.chatAnchor ? `\`${record.chatAnchor}\` (` : ''}\`${record.streamId}\`${record.chatAnchor ? ')' : ''}`,
    `- **Token 明细**: 总输入 \`${record.usage.promptTokens}\` | 命中缓存 \`${record.usage.cachedTokens}\` (${record.hitRatePct.toFixed(1)}%) | 未命中原价 \`${record.usage.uncachedTokens}\` | 输出 \`${record.usage.candidatesTokens}\``,
    `- **预估本轮费用 (USD)**: 实际 \`$${record.cost.actualUsd.toFixed(6)}\`（若未命中对比全价省 \`$${record.cost.savedUsd.toFixed(6)}\`，相较上轮可复用前缀额外支出 \`$${record.cost.wastedUsd.toFixed(6)}\`）`,
  ];

  if (attr) {
    lines.push(`- **距上一轮同链请求间隔**: ${attr.idleSeconds.toFixed(1)} 秒`);
    lines.push(`- **归因代码**: ${attr.reasons.length > 0 ? attr.reasons.map((r) => `\`${r}\``).join(', ') : '`NONE`'}`);
  }

  if (diff) {
    lines.push('', '## 前缀段对比（对比上一轮同链请求）');
    lines.push(`| 段 | 是否一致 | 详情 |`);
    lines.push(`|---|---|---|`);
    lines.push(`| \`systemInstruction\` | ${diff.sameSystemInstruction ? '✅ 一致' : '❌ 变化'} | len Δ = ${diff.systemLenDelta} |`);
    lines.push(`| \`tools\` | ${diff.sameTools ? '✅ 一致' : '❌ 变化'} | count: ${diff.prevToolsCount} -> ${diff.currToolsCount}${diff.addedTools.length ? ` (+${diff.addedTools.slice(0, 8).join(',')}${diff.addedTools.length > 8 ? '…' : ''})` : ''}${diff.removedTools.length ? ` (-${diff.removedTools.slice(0, 8).join(',')}${diff.removedTools.length > 8 ? '…' : ''})` : ''} |`);
    lines.push(`| \`safetySettings\` | ${diff.sameSafetySettings ? '✅ 一致' : '❌ 变化'} | - |`);
    lines.push(`| \`generationConfig\` | ${diff.sameGenerationConfig ? '✅ 一致' : '❌ 变化'} | ${diff.changedGenKeys.join(', ') || '-'} |`);
    lines.push(`| \`contents[0..k]\` | ${!diff.historyRewritten ? '✅ 前缀完全一致' : '❌ 前文被改写/截断'} | count: ${diff.prevContentsCount} -> ${diff.currContentsCount}, firstDiffIdx = ${diff.firstDifferingContentIndex} |`);

    if (diff.differingTurnDetail && diff.differingTurnDetail.prevRole) {
      const d = diff.differingTurnDetail;
      const offNote = d.diffOffset > 0 ? ` @ offset ~${d.diffOffset}` : '';
      lines.push('', `> 首个分叉消息 \`contents[${d.index}]\`${offNote}: \`${d.prevRole}\`(${d.prevCharLen} chars) -> \`${d.currRole}\`(${d.currCharLen} chars)`);
      if (d.prevPreview) lines.push(`> 改写前片段: \`${d.prevPreview}\``);
      if (d.currPreview) lines.push(`> 改写后片段: \`${d.currPreview}\``);
    }
  }

  if (attr?.hints?.length) {
    lines.push('', '## 推断根因（供 AI 排查参考）');
    for (const h of attr.hints) lines.push(`- ${h}`);
  }

  lines.push('', '请结合上面归因代码和 DSH / Aurabot 上下文，分析为什么这一轮没有按预期命中前缀缓存，并给出最小副作用的修改建议。');
  return lines.join('\n');
}

function classifyUsageOutcome({ outcome, promptTokens, cachedTokens, minCacheTokens, stream, prevRef, config }) {
  const p = config.pricing;
  const hadPriorEligible = Boolean(stream.lastEligible);
  const prevElig = stream.lastEligible;
  const effectiveMinForGuaranteedCache = minCacheTokens + config.tailAllowanceTokens;

  if (outcome?.status >= 400 || outcome?.status === 0 || outcome?.errorText) {
    return { classification: 'ERROR', statKey: 'errors', eligible: false, wastedUsd: 0 };
  }
  if (!outcome?.usageMetadata) {
    return { classification: 'NO_USAGE_METADATA', statKey: 'errors', eligible: false, wastedUsd: 0 };
  }
  if (promptTokens > 0 && promptTokens < minCacheTokens) {
    if (stream.lastEligible && prevRef && prevRef.usage.promptTokens >= resolveEffectiveMinCacheTokens(prevRef.model, config)) {
      return { classification: 'MISS', statKey: 'misses', eligible: false, wastedUsd: 0 };
    }
    return { classification: 'BELOW_THRESHOLD', statKey: 'belowThreshold', eligible: false, wastedUsd: 0 };
  }
  if (promptTokens < minCacheTokens) {
    return { classification: 'COLD_START', statKey: 'coldStarts', eligible: false, wastedUsd: 0 };
  }

  if (cachedTokens > 0) {
    const prevCached = prevElig?.usage?.cachedTokens ?? 0;
    const prevPrompt = prevElig?.usage?.promptTokens ?? 0;
    const rollingExpectedFloor = Math.max(0, prevPrompt - config.tailAllowanceTokens - config.dropAlertThresholdTokens);
    const shrunkVsPrevCache = prevCached > 0 && cachedTokens < prevCached - config.dropAlertThresholdTokens;
    const shrunkVsRolling = prevPrompt >= effectiveMinForGuaranteedCache && cachedTokens < rollingExpectedFloor;

    if (hadPriorEligible && (shrunkVsPrevCache || shrunkVsRolling)) {
      const expectedTokens = Math.max(prevCached, prevPrompt - config.tailAllowanceTokens);
      const lostTokens = Math.max(0, expectedTokens - cachedTokens);
      const wastedUsd = (lostTokens * Math.max(0, p.uncachedInputPer1M - p.cachedInputPer1M)) / 1_000_000;
      return { classification: 'PARTIAL_DROP', statKey: 'partialDrops', eligible: true, wastedUsd };
    }
    return { classification: 'HIT', statKey: 'hits', eligible: true, wastedUsd: 0 };
  }

  const prevQualified =
    hadPriorEligible
    && (prevElig.usage.cachedTokens > 0 || prevElig.usage.promptTokens >= effectiveMinForGuaranteedCache);
  if (prevQualified) {
    const expectedTokens = Math.max(
      prevElig.usage.cachedTokens,
      Math.max(0, prevElig.usage.promptTokens - config.tailAllowanceTokens),
    );
    const wastedUsd = (expectedTokens * Math.max(0, p.uncachedInputPer1M - p.cachedInputPer1M)) / 1_000_000;
    return { classification: 'MISS', statKey: 'misses', eligible: true, wastedUsd };
  }
  return {
    classification: hadPriorEligible ? 'WARMING' : 'COLD_START',
    statKey: 'coldStarts',
    eligible: true,
    wastedUsd: 0,
  };
}

export class CacheGuardEngine {
  constructor(initialConfig, options = {}) {
    this.config = initialConfig;
    this.diagnostics = {
      parameterOrderWarning: Boolean(options?.parameterOrderWarning),
    };
    this.seq = 0;
    this.history = []; // newest last, capped by maxHistoryEntries
    this.streams = new Map(); // streamId -> { id, model, lastAny, lastEligible, ... }
    this.dshEvents = []; // recent DSH session/event breadcrumbs
    this.alerts = [];
    this.trippedStreams = new Map(); // streamId -> breaker info (isolated per chat/QQ/group)
    this.breakerState = {
      tripped: false,
      trippedAt: 0,
      trippedAtIso: null,
      streamId: null,
      chatAnchor: '',
      model: null,
      consecutiveMisses: 0,
      promptTokens: 0,
      wastedUsd: 0,
      reason: '',
      trippedStreams: [],
    };
    this.stats = normalizeStats(options?.initialStats);
  }

  exportStats() {
    return { ...this.stats };
  }

  updateConfig(nextConfig) {
    this.config = nextConfig;
    if (!nextConfig.circuitBreaker?.enabled && this.breakerState.tripped) {
      this.resetBreaker('disabled-in-config');
    }
  }

  _syncBreakerState() {
    const list = [...this.trippedStreams.values()];
    if (list.length === 0) {
      this.breakerState = {
        tripped: false,
        trippedAt: 0,
        trippedAtIso: null,
        streamId: null,
        chatAnchor: '',
        model: null,
        consecutiveMisses: 0,
        promptTokens: 0,
        wastedUsd: 0,
        reason: '',
        trippedStreams: [],
      };
      return;
    }
    const latest = list[list.length - 1];
    this.breakerState = {
      ...latest,
      tripped: true,
      trippedStreams: list,
    };
  }

  checkPreflightBreaker(streamId) {
    const cb = this.config.circuitBreaker;
    if (!cb?.enabled || this.trippedStreams.size === 0) {
      return { blocked: false };
    }
    if (cb.autoResetMinutes > 0) {
      const now = Date.now();
      let changed = false;
      for (const [sid, b] of this.trippedStreams) {
        if (now - b.trippedAt >= cb.autoResetMinutes * 60_000) {
          this.trippedStreams.delete(sid);
          const s = this.streams.get(sid);
          if (s) s.consecutiveMisses = 0;
          changed = true;
        }
      }
      if (changed) this._syncBreakerState();
    }
    if (streamId && this.trippedStreams.has(streamId)) {
      return { blocked: true, breaker: { ...this.trippedStreams.get(streamId) } };
    }
    return { blocked: false };
  }

  resetBreaker(_reason = 'manual', streamId = null) {
    if (streamId) {
      this.trippedStreams.delete(streamId);
      const s = this.streams.get(streamId);
      if (s) s.consecutiveMisses = 0;
    } else {
      this.trippedStreams.clear();
      for (const s of this.streams.values()) s.consecutiveMisses = 0;
    }
    this._syncBreakerState();
  }

  recordDshEvent(event) {
    if (!event || !event.type) return;
    let summary = event.type;
    if (event.type === 'request/header') {
      const reason = event.data?.reason ?? '';
      const toolCount = Array.isArray(event.data?.header?.tools) ? event.data.header.tools.length : undefined;
      summary = `request/header(${reason}${toolCount !== undefined ? `,tools=${toolCount}` : ''})`;
    } else if (event.type === 'developer/message' && event.data?.message?.source?.kind === 'tool-registry') {
      summary = 'tool-registry 变更';
    } else if (event.type === 'system/message') {
      summary = 'system/message 重置或更新';
    } else if (String(event.type).startsWith('compaction/')) {
      summary = `${event.type}`;
    } else {
      return; // only track cache-relevant events
    }
    this.dshEvents.push({ at: Date.now(), type: event.type, summary });
    if (this.dshEvents.length > 60) this.dshEvents.splice(0, this.dshEvents.length - 60);
  }

  /** Find the best matching existing stream by DSH sessionId, Aurabot chat anchor, and content lineage. */
  _resolveStream(fingerprint) {
    // 0. Authoritative DSH sessionId match (from AsyncLocalStorage currentInitiator)
    if (fingerprint.dshSessionId) {
      for (const stream of this.streams.values()) {
        if (stream.dshSessionId === fingerprint.dshSessionId && stream.model === fingerprint.model) {
          if (!stream.chatAnchor && fingerprint.chatAnchor) stream.chatAnchor = fingerprint.chatAnchor;
          if (!stream.chatKind && fingerprint.chatKind) stream.chatKind = fingerprint.chatKind;
          return stream;
        }
      }
      const id = `stream-${this.streams.size + 1}-${sha16(fingerprint.streamSignature).slice(0, 6)}`;
      const stream = {
        id,
        signature: fingerprint.streamSignature,
        dshSessionId: fingerprint.dshSessionId,
        chatAnchor: fingerprint.chatAnchor,
        chatKind: fingerprint.chatKind,
        model: fingerprint.model,
        lastAny: null,
        lastEligible: null,
        lastWithCache: null,
        consecutiveMisses: 0,
      };
      this.streams.set(id, stream);
      return stream;
    }

    const sessionCompatible = (stream) =>
      !stream.dshSessionId;

    const anchorCompatible = (stream) =>
      !stream.chatAnchor
      || !fingerprint.chatAnchor
      || stream.chatAnchor === fingerprint.chatAnchor;

    // 1. Exact streamSignature match (`model|chatAnchor|firstContentHash`)
    for (const stream of this.streams.values()) {
      if (sessionCompatible(stream) && stream.signature === fingerprint.streamSignature && fingerprint.contentsCount > 0) {
        return stream;
      }
    }
    // 2. Prefix lineage match: same model, compatible chatAnchor, & shared leading content hashes
    if (fingerprint.contentsCount >= 2) {
      let best = null;
      let bestScore = 0;
      for (const stream of this.streams.values()) {
        const ref = stream.lastAny;
        if (!ref || !sessionCompatible(stream) || ref.model !== fingerprint.model || !anchorCompatible(stream)) continue;
        const limit = Math.min(ref.fingerprint.contents.length, fingerprint.contents.length);
        let matches = 0;
        for (let i = 0; i < limit; i++) {
          if (ref.fingerprint.contents[i].hash === fingerprint.contents[i].hash) matches++;
          else if (i === 0) break;
        }
        if (matches > bestScore) {
          bestScore = matches;
          best = stream;
        }
      }
      if (best && bestScore >= 1) return best;
    }
    // 3. Fallback when first content was rewritten (e.g. compaction):
    //    never cross-merge two streams that have different explicit Aurabot chatAnchors!
    let fallback = null;
    let fallbackAt = -1;
    for (const stream of this.streams.values()) {
      const ref = stream.lastAny;
      if (!ref || !sessionCompatible(stream) || ref.model !== fingerprint.model || !anchorCompatible(stream)) continue;
      if (fingerprint.chatAnchor && stream.chatAnchor === fingerprint.chatAnchor) {
        if (ref.startedAt > fallbackAt) {
          fallback = stream;
          fallbackAt = ref.startedAt;
        }
        continue;
      }
      if (
        !fingerprint.chatAnchor
        && !stream.chatAnchor
        && ref.fingerprint.systemInstructionHash === fingerprint.systemInstructionHash
        && ref.fingerprint.systemInstructionLen >= 200
        && fingerprint.contentsCount > 1
        && ref.fingerprint.contentsCount > 1
        && ref.startedAt > fallbackAt
      ) {
        fallback = stream;
        fallbackAt = ref.startedAt;
      }
    }
    if (fallback) {
      this._touchStream(fallback);
      return fallback;
    }
    const id = `stream-${this.streams.size + 1}-${sha16(fingerprint.streamSignature).slice(0, 6)}`;
    const stream = {
      id,
      signature: fingerprint.streamSignature,
      dshSessionId: '',
      chatAnchor: fingerprint.chatAnchor,
      chatKind: fingerprint.chatKind,
      model: fingerprint.model,
      lastAny: null,
      lastAnyTexts: null,
      lastEligible: null,
      lastEligibleTexts: null,
      lastWithCache: null,
      consecutiveMisses: 0,
    };
    this.streams.set(id, stream);
    this._pruneStreamsIfNeeded();
    return stream;
  }

  _touchStream(stream) {
    if (!stream || !this.streams.has(stream.id)) return stream;
    this.streams.delete(stream.id);
    this.streams.set(stream.id, stream);
    return stream;
  }

  _pruneStreamsIfNeeded() {
    if (this.streams.size <= MAX_TRACKED_STREAMS) return;
    for (const [id] of this.streams) {
      if (this.streams.size <= MAX_TRACKED_STREAMS) break;
      if (!this.trippedStreams.has(id)) {
        this.streams.delete(id);
      }
    }
  }

  beginRequest(parsedBody, meta) {
    this.stats.matchedRequests += 1;
    if (meta.appliedGuardrails?.length) this.stats.guardrailMutations += 1;

    const fingerprint = extractRequestFingerprint(parsedBody, meta, this.config);
    const stream = this._touchStream(this._resolveStream(fingerprint));
    const prevRef = stream.lastEligible ?? stream.lastAny;
    const currTurnTexts = this.config.includeContentPreviews !== false
      ? extractContentsComparableTexts(parsedBody?.contents)
      : null;
    const prevTexts = prevRef
      ? (prevRef === stream.lastEligible ? stream.lastEligibleTexts : stream.lastAnyTexts)
      : null;
    const textPair = prevTexts || currTurnTexts ? { prevTexts, currTexts: currTurnTexts } : null;
    const preflightDiff = prevRef ? diffFingerprints(prevRef.fingerprint, fingerprint, textPair) : null;

    return {
      callSeq: ++this.seq,
      startedAt: Date.now(),
      stream,
      prevRef,
      fingerprint,
      currTurnTexts,
      preflightDiff,
    };
  }

  completeRequest(pending, outcome) {
    const { callSeq, startedAt, stream, prevRef, fingerprint } = pending;
    const finishedAt = Date.now();
    const u = outcome?.usageMetadata ?? {};
    const promptTokens = Number(u.promptTokenCount ?? 0);
    const cachedTokens = Number(u.cachedContentTokenCount ?? 0);
    const candidatesTokens = Number(u.candidatesTokenCount ?? 0);
    const thoughtsTokens = Number(u.thoughtsTokenCount ?? 0);
    const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
    const hitRatePct = promptTokens > 0 ? (cachedTokens / promptTokens) * 100 : 0;

    const p = this.config.pricing;
    const actualUsd =
      (uncachedTokens * p.uncachedInputPer1M
        + cachedTokens * p.cachedInputPer1M
        + (candidatesTokens + thoughtsTokens) * p.outputPer1M) / 1_000_000;
    const savedUsd = (cachedTokens * Math.max(0, p.uncachedInputPer1M - p.cachedInputPer1M)) / 1_000_000;

    const resolvedModel = outcome?.modelVersion || fingerprint.model;
    const effectiveMinTokens = resolveEffectiveMinCacheTokens(resolvedModel, this.config);

    const outcomeInfo = classifyUsageOutcome({
      outcome,
      promptTokens,
      cachedTokens,
      minCacheTokens: effectiveMinTokens,
      stream,
      prevRef,
      config: this.config,
    });
    const { classification, wastedUsd } = outcomeInfo;
    if (outcomeInfo.eligible) this.stats.eligibleRequests += 1;
    this.stats[outcomeInfo.statKey] += 1;

    if (promptTokens > 0) {
      this.stats.totalPromptTokens += promptTokens;
      this.stats.totalCachedTokens += cachedTokens;
      this.stats.totalUncachedTokens += uncachedTokens;
      this.stats.totalCandidatesTokens += candidatesTokens + thoughtsTokens;
      this.stats.estimatedSavedUsd += savedUsd;
      this.stats.estimatedActualUsd += actualUsd;
      this.stats.totalWastedUsd += wastedUsd;
    }

    const compareRef = stream.lastEligible ?? prevRef;
    const compareTexts = compareRef
      ? (compareRef === stream.lastEligible ? stream.lastEligibleTexts : stream.lastAnyTexts)
      : null;
    const diff = compareRef
      ? (compareRef === prevRef && pending.preflightDiff
          ? pending.preflightDiff
          : diffFingerprints(
              compareRef.fingerprint,
              fingerprint,
              compareTexts || pending.currTurnTexts ? { prevTexts: compareTexts, currTexts: pending.currTurnTexts } : null,
            ))
      : null;

    const idleSeconds = compareRef ? Number(Math.max(0, (startedAt - compareRef.startedAt) / 1000).toFixed(1)) : null;
    let attribution = null;
    if ((classification === 'MISS' || classification === 'PARTIAL_DROP') && compareRef) {
      const relevantDsh = this.dshEvents.filter(
        (ev) => ev.at >= compareRef.startedAt - 2000 && ev.at <= startedAt + 1000,
      );
      const reasons = [...diff.reasons];
      if (reasons.length === 0 && diff.exactPrefixPreserved) {
        reasons.push('UPSTREAM_EVICTED_OR_RELAY_MISMATCH');
      }
      attribution = {
        comparedAgainstSeq: compareRef.callSeq,
        idleSeconds,
        reasons,
        diff,
        hints: inferDshHints(diff, relevantDsh, compareRef, { startedAt, fingerprint }, this.diagnostics),
      };
    } else if (diff && diff.reasons.length > 0 && classification !== 'BELOW_THRESHOLD') {
      attribution = {
        comparedAgainstSeq: compareRef.callSeq,
        idleSeconds,
        reasons: diff.reasons,
        diff,
        hints: [],
      };
    }

    const record = {
      callSeq,
      streamId: stream.id,
      dshSessionId: fingerprint.dshSessionId || stream.dshSessionId || '',
      chatKind: fingerprint.chatKind || stream.chatKind || null,
      chatAnchor: fingerprint.chatAnchor || stream.chatAnchor || '',
      startedAt,
      startedAtIso: new Date(startedAt).toISOString(),
      elapsedMs: Math.max(0, finishedAt - startedAt),
      idleSeconds,
      model: resolvedModel,
      host: fingerprint.host,
      endpoint: pending.fingerprint.effectiveUrl,
      unwrappedRelay: fingerprint.unwrappedRelay,
      appliedGuardrails: fingerprint.appliedGuardrails,
      status: outcome?.status ?? 0,
      classification,
      usage: {
        promptTokens,
        cachedTokens,
        uncachedTokens,
        candidatesTokens,
        thoughtsTokens,
        totalTokens: Number(u.totalTokenCount ?? promptTokens + candidatesTokens),
        serviceTier: u.serviceTier ?? fingerprint.serviceTier ?? null,
      },
      hitRatePct,
      cost: { actualUsd, savedUsd, wastedUsd },
      errorText: outcome?.errorText ?? null,
      streamAborted: Boolean(outcome?.streamAborted),
      fingerprint: {
        systemInstructionHash: fingerprint.systemInstructionHash,
        systemInstructionLen: fingerprint.systemInstructionLen,
        toolsHash: fingerprint.toolsHash,
        toolsCount: fingerprint.toolsCount,
        toolsMap: fingerprint.toolsMap,
        safetySettingsHash: fingerprint.safetySettingsHash,
        generationConfigHash: fingerprint.generationConfigHash,
        generationConfigSubHashes: fingerprint.generationConfigSubHashes,
        toolConfigHash: fingerprint.toolConfigHash,
        serviceTier: fingerprint.serviceTier,
        cachedContent: fingerprint.cachedContent,
        contentsCount: fingerprint.contentsCount,
        contents: fingerprint.contents,
        model: fingerprint.model,
        chatKind: fingerprint.chatKind,
        chatAnchor: fingerprint.chatAnchor,
        senderIsOwner: fingerprint.senderIsOwner,
      },
      attribution,
      aiHandoffPrompt: '',
    };

    if (classification === 'MISS' || classification === 'PARTIAL_DROP') {
      record.aiHandoffPrompt = buildAiHandoffPrompt(record);
    }

    const turnTexts = pending.currTurnTexts ?? null;
    pending.currTurnTexts = null;
    stream.lastAny = record;
    stream.lastAnyTexts = turnTexts;
    if (promptTokens >= effectiveMinTokens && classification !== 'ERROR') {
      stream.lastEligible = record;
      stream.lastEligibleTexts = turnTexts;
      if (cachedTokens > 0) stream.lastWithCache = record;
    }
    if (classification === 'HIT') {
      stream.consecutiveMisses = 0;
    } else if (classification === 'MISS') {
      stream.consecutiveMisses += 1;
    }

    let breakerTrippedNow = false;
    const cb = this.config.circuitBreaker;
    if (cb?.enabled && !this.trippedStreams.has(stream.id) && (classification === 'MISS' || classification === 'PARTIAL_DROP')) {
      const hitsTokenFloor = promptTokens >= cb.minPromptTokens;
      const hitConsecutive = classification === 'MISS' && stream.consecutiveMisses >= cb.consecutiveMisses;
      const hitWasteCap = cb.maxSingleWasteUsd > 0 && wastedUsd >= cb.maxSingleWasteUsd;
      if (hitsTokenFloor && (hitConsecutive || hitWasteCap)) {
        breakerTrippedNow = true;
        this.stats.breakerTrips += 1;
        this.trippedStreams.set(stream.id, {
          tripped: true,
          trippedAt: finishedAt,
          trippedAtIso: new Date(finishedAt).toISOString(),
          streamId: stream.id,
          chatAnchor: record.chatAnchor || stream.id,
          model: record.model,
          consecutiveMisses: stream.consecutiveMisses,
          promptTokens,
          wastedUsd,
          reason: hitWasteCap && !hitConsecutive
            ? `[${record.chatAnchor || stream.id}] 单轮多花 $${wastedUsd.toFixed(4)} 达到上限 ($${cb.maxSingleWasteUsd})`
            : `[${record.chatAnchor || stream.id}] 连续 ${stream.consecutiveMisses} 轮 MISS (${promptTokens} tokens)`,
        });
        this._syncBreakerState();
      }
    }

    this.history.push(record);
    if (this.history.length > this.config.maxHistoryEntries) {
      this.history.splice(0, this.history.length - this.config.maxHistoryEntries);
    }

    const isAlert =
      (classification === 'MISS' && this.config.alertOnMiss)
      || (classification === 'PARTIAL_DROP' && this.config.alertOnPartialDrop);
    if (isAlert) {
      this.alerts.push({
        callSeq: record.callSeq,
        startedAtIso: record.startedAtIso,
        streamId: record.streamId,
        chatKind: record.chatKind,
        chatAnchor: record.chatAnchor,
        idleSeconds,
        model: record.model,
        classification,
        hitRatePct: Number(hitRatePct.toFixed(1)),
        promptTokens,
        cachedTokens,
        uncachedTokens,
        wastedUsd,
        consecutiveMisses: stream.consecutiveMisses,
        breakerTripped: breakerTrippedNow,
        reasons: attribution?.reasons ?? ['UNKNOWN'],
        hints: attribution?.hints ?? [],
        aiHandoffPrompt: record.aiHandoffPrompt,
      });
      if (this.alerts.length > 50) this.alerts.splice(0, this.alerts.length - 50);
    }

    return { record, isAlert, stream, breakerTrippedNow };
  }

  getSnapshot() {
    const eligible = [...this.history].reverse().find((r) =>
      r.classification === 'HIT'
      || r.classification === 'MISS'
      || r.classification === 'PARTIAL_DROP'
      || r.classification === 'COLD_START'
      || r.classification === 'WARMING'
    );
    const latest = this.history[this.history.length - 1] ?? null;
    const latestAlert = this.alerts[this.alerts.length - 1] ?? null;

    const toLightRecord = (r) => ({
      callSeq: r.callSeq,
      streamId: r.streamId,
      chatKind: r.chatKind,
      chatAnchor: r.chatAnchor,
      startedAt: r.startedAt,
      startedAtIso: r.startedAtIso,
      elapsedMs: r.elapsedMs,
      idleSeconds: r.idleSeconds ?? r.attribution?.idleSeconds ?? null,
      model: r.model,
      host: r.host,
      unwrappedRelay: r.unwrappedRelay,
      appliedGuardrails: r.appliedGuardrails,
      status: r.status,
      classification: r.classification,
      usage: r.usage,
      hitRatePct: Number(r.hitRatePct.toFixed(1)),
      cost: r.cost,
      errorText: r.errorText,
      toolsCount: r.fingerprint.toolsCount,
      contentsCount: r.fingerprint.contentsCount,
      attribution: r.attribution
        ? {
            comparedAgainstSeq: r.attribution.comparedAgainstSeq,
            idleSeconds: r.attribution.idleSeconds,
            reasons: r.attribution.reasons,
            hints: r.attribution.hints,
            diffSummary: r.attribution.diff
              ? {
                  sameSystemInstruction: r.attribution.diff.sameSystemInstruction,
                  sameTools: r.attribution.diff.sameTools,
                  prevToolsCount: r.attribution.diff.prevToolsCount,
                  currToolsCount: r.attribution.diff.currToolsCount,
                  addedTools: r.attribution.diff.addedTools.slice(0, 20),
                  removedTools: r.attribution.diff.removedTools.slice(0, 20),
                  sameSafetySettings: r.attribution.diff.sameSafetySettings,
                  sameGenerationConfig: r.attribution.diff.sameGenerationConfig,
                  changedGenKeys: r.attribution.diff.changedGenKeys,
                  historyRewritten: r.attribution.diff.historyRewritten,
                  firstDifferingContentIndex: r.attribution.diff.firstDifferingContentIndex,
                  exactPrefixPreserved: r.attribution.diff.exactPrefixPreserved,
                  differingTurnDetail: r.attribution.diff.differingTurnDetail,
                }
              : null,
          }
        : null,
      aiHandoffPrompt: r.aiHandoffPrompt || (r.attribution ? buildAiHandoffPrompt(r) : ''),
    });

    return {
      stats: { ...this.stats },
      diagnostics: { ...this.diagnostics },
      breakerState: { ...this.breakerState },
      latestEligible: eligible ? toLightRecord(eligible) : null,
      latestAny: latest ? toLightRecord(latest) : null,
      latestAlert,
      alertsCount: this.alerts.length,
      recentAlerts: this.alerts.slice(-20).reverse(),
      recentHistory: this.history.slice(-25).reverse().map(toLightRecord),
    };
  }

  clearHistory() {
    this.history = [];
    this.streams.clear();
    this.dshEvents = [];
    this.alerts = [];
    this.resetBreaker('clear-history');
    for (const k of Object.keys(this.stats)) this.stats[k] = 0;
  }
}
