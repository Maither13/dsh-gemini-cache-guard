/**
 * qq-notifier.js — Standalone OneBot v11 HTTP private-message notifier.
 *
 * Sends cache-miss / circuit-breaker alerts directly to the owner's QQ via
 * OneBot HTTP (`/send_private_msg`) using the unwrapped `baseFetch`, completely
 * bypassing Aurabot's `hub` and DSH sessions so alerts NEVER enter RP context,
 * chat logs, or AI memory, and consume zero LLM tokens.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDshHome } from './config.js';
import { formatBytesSize } from './analyzer.js';

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    let text = readFileSync(filePath, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function readSnowLumaHttpEndpoint(dir, botUin) {
  if (!dir) return null;
  const cfgDir = join(dir, 'config');
  const globalCfg = readJsonSafe(join(cfgDir, 'onebot.json'));
  const perCfg = botUin ? readJsonSafe(join(cfgDir, `onebot_${botUin}.json`)) : null;
  const sources = perCfg?.mode === 'snapshot' ? [perCfg] : [globalCfg, perCfg].filter(Boolean);

  let httpCfg = null;
  for (const s of sources) {
    const servers = s?.networks?.httpServers;
    if (!Array.isArray(servers) || servers.length === 0) continue;
    httpCfg = servers.find((x) => x && x.enable !== false) ?? servers[0];
  }
  if (!httpCfg || !httpCfg.port) return null;

  const rawHost = String(httpCfg.host || '127.0.0.1');
  const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
  const path = httpCfg.path && httpCfg.path !== '/' ? httpCfg.path : '';
  return {
    httpUrl: `http://${host}:${httpCfg.port}${path}`,
    httpToken: String(httpCfg.accessToken || ''),
  };
}

export function resolveQqTarget(qqConfig, dshHome = resolveDshHome()) {
  const aurabotCfg = qqConfig.autoDetectAurabot !== false
    ? readJsonSafe(join(dshHome, 'plugins-data', 'aurabot', 'config.json'))
    : null;

  const ownerQQ = String(qqConfig.ownerQQ || aurabotCfg?.ownerQQ || '').trim();
  const botQQ = String(aurabotCfg?.botQQ || '').trim();
  const aurabotEnabled = aurabotCfg ? aurabotCfg.enabled !== false : true;
  const aurabotDryRun = Boolean(aurabotCfg?.dryRun);

  let httpUrl = String(qqConfig.onebotHttpUrl || '').trim();
  let httpToken = String(qqConfig.onebotHttpToken || '').trim();

  if (!httpUrl && aurabotCfg) {
    const sl = aurabotCfg.snowluma || {};
    if (sl.httpUrl) {
      httpUrl = String(sl.httpUrl).trim();
      httpToken = String(sl.httpToken || '');
    } else if (sl.dir) {
      const discovered = readSnowLumaHttpEndpoint(String(sl.dir), botQQ);
      if (discovered) {
        httpUrl = discovered.httpUrl;
        httpToken = discovered.httpToken;
      }
    }
  }

  return {
    ownerQQ,
    botQQ,
    httpUrl,
    httpToken,
    aurabotEnabled,
    aurabotDryRun,
    ready: Boolean(ownerQQ && httpUrl),
  };
}

export function formatQqAlertMessage({ record, snapshot, breakerTripped }) {
  const u = record.usage;
  const reasons = record.attribution?.reasons?.join(', ') || 'UNKNOWN';
  const hint = record.attribution?.hints?.[0] || '';
  const wasted = Number(record.cost?.wastedUsd ?? 0);
  const totalWasted = Number(snapshot?.stats?.totalWastedUsd ?? wasted);
  const payloadBytes = Number(record.fingerprint?.payloadBytes ?? 0);
  const imageCount = Number(record.fingerprint?.imageCount ?? 0);
  const diff = record.attribution?.diff;
  const imgDelta = Number(diff?.imageCountDelta ?? 0);
  const bytesDelta = Number(diff?.payloadBytesDelta ?? 0);

  const header = breakerTripped
    ? '🛑【Gemini 缓存卫士 · 已熔断止损】'
    : '⚠【Gemini 缓存卫士 · 失效警告】';

  const lines = [
    header,
    `会话: ${record.chatAnchor || record.streamId} | 模型: ${record.model}`,
    `状态: ${record.classification} (命中率 ${record.hitRatePct.toFixed(1)}%)`,
    `Token: 总=${u.promptTokens} | 缓存=${u.cachedTokens} | 原价=${u.uncachedTokens}`,
  ];
  if (payloadBytes >= 1024 * 1024 || imageCount > 0 || imgDelta !== 0) {
    const deltaNote = diff
      ? ` (${imgDelta >= 0 ? '+' : ''}${imgDelta}图 / ${bytesDelta >= 0 ? '+' : ''}${formatBytesSize(bytesDelta)})`
      : '';
    lines.push(`负载: 请求体 ${formatBytesSize(payloadBytes)} | 图片 ${imageCount}张${deltaNote}`);
  }
  lines.push(
    `多花预估: 本轮 $${wasted.toFixed(4)} / 本次运行累计 $${totalWasted.toFixed(4)}`,
    `归因: ${reasons}`,
  );
  if (hint) lines.push(`排查: ${hint.slice(0, 220)}`);
  if (breakerTripped) {
    lines.push('已拦截后续高费率请求以止损。请前往 DSH 网页查看报告并点击「解除熔断」。');
  } else {
    lines.push('完整 AI 修复报告已写入 alerts.jsonl，可在 DSH 侧边栏左下角「缓存」弹窗一键复制。');
  }
  return lines.join('\n');
}

export function createQqNotifier({ getConfig, fetchImpl, logger, dshHome }) {
  const lastSentAtByStream = new Map();

  async function sendPrivateText(text, { ignoreCooldown = false, ignoreDryRun = false, streamKey = '' } = {}) {
    const cfg = getConfig();
    const qqCfg = cfg.qqAlert;
    if (!qqCfg || !qqCfg.enabled) {
      return { sent: false, reason: 'qq-alert-disabled' };
    }

    const now = Date.now();
    const cooldownMs = Math.max(0, Number(qqCfg.cooldownSeconds ?? 120) * 1000);
    const key = streamKey ? String(streamKey) : '__global__';
    const lastSentAt = lastSentAtByStream.get(key) ?? 0;
    if (!ignoreCooldown && now - lastSentAt < cooldownMs) {
      return { sent: false, reason: 'cooldown' };
    }

    const target = resolveQqTarget(qqCfg, dshHome);
    if (!target.aurabotEnabled) return { sent: false, reason: 'aurabot-disabled' };
    if (!ignoreDryRun && qqCfg.respectDryRun !== false && target.aurabotDryRun) {
      return { sent: false, reason: 'aurabot-dry-run' };
    }
    if (!target.ready) {
      return { sent: false, reason: 'missing-owner-or-onebot-http' };
    }

    const base = target.httpUrl.replace(/\/+$/, '');
    const url = `${base}/send_private_msg`;
    const headers = { 'content-type': 'application/json' };
    if (target.httpToken) headers.authorization = `Bearer ${target.httpToken}`;

    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          user_id: Number(target.ownerQQ) || target.ownerQQ,
          message: [{ type: 'text', data: { text } }],
        }),
        signal: AbortSignal.timeout(8000),
      });
      const json = await res.json().catch(() => null);
      const ok = res.ok && (!json || json.status === 'ok' || json.retcode === 0);
      if (!ok) {
        const msg = json?.message || json?.wording || `HTTP ${res.status}`;
        logger?.warn?.(`[gemini-cache-guard] QQ alert failed: ${msg}`);
        return { sent: false, reason: msg };
      }
      lastSentAtByStream.delete(key);
      lastSentAtByStream.set(key, now);
      if (lastSentAtByStream.size > 200) {
        const oldest = lastSentAtByStream.keys().next().value;
        if (oldest !== undefined) lastSentAtByStream.delete(oldest);
      }
      return { sent: true, messageId: json?.data?.message_id ?? null };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger?.warn?.(`[gemini-cache-guard] QQ alert error: ${msg}`);
      return { sent: false, reason: msg };
    }
  }

  function shouldNotify(record, stream, breakerTripped) {
    const qqCfg = getConfig().qqAlert;
    if (!qqCfg?.enabled) return false;
    if (breakerTripped) return true;
    if (record.classification !== 'MISS' && record.classification !== 'PARTIAL_DROP') return false;

    const mode = qqCfg.notifyOn || 'spike_or_consecutive';
    if (mode === 'breaker_only') return false;
    if (mode === 'every_miss') return record.classification === 'MISS';
    if (mode === 'every_alert') return true;

    // 'spike_or_consecutive'
    const consecutiveHit = (stream?.consecutiveMisses ?? 0) >= (qqCfg.consecutiveMisses ?? 2);
    const wasteHit = (record.cost?.wastedUsd ?? 0) >= (qqCfg.singleMissWasteUsd ?? 0.02);
    const largePromptHit = record.classification === 'MISS' && record.usage.promptTokens >= (qqCfg.largePromptTokens ?? 25000);
    return consecutiveHit || wasteHit || largePromptHit;
  }

  async function maybeNotify({ record, snapshot, stream, breakerTripped }) {
    if (!shouldNotify(record, stream, breakerTripped)) {
      return { sent: false, reason: 'threshold-not-met' };
    }
    const text = formatQqAlertMessage({ record, snapshot, breakerTripped });
    const streamKey = stream?.id || record?.streamId || record?.chatAnchor || '';
    return sendPrivateText(text, { ignoreCooldown: breakerTripped, streamKey });
  }

  async function sendTestAlert() {
    const target = resolveQqTarget(getConfig().qqAlert, dshHome);
    if (!target.ready) {
      return {
        ok: false,
        reason: target.ownerQQ
          ? '未检测到 OneBot HTTP 地址（请检查 SnowLuma HTTP 服务或在设置中手动填写 onebotHttpUrl）'
          : '未找到 ownerQQ，请在设置填写 QQ 号或先配置 Aurabot',
      };
    }
    const text = '✅【Gemini 缓存卫士】QQ 直连告警测试成功（本消息直走 OneBot HTTP，不会写入 AI 对话或记忆，0 token 消耗）。';
    const r = await sendPrivateText(text, { ignoreCooldown: true, ignoreDryRun: true });
    return r.sent ? { ok: true, target: target.ownerQQ, httpUrl: target.httpUrl } : { ok: false, reason: r.reason };
  }

  return { sendPrivateText, maybeNotify, sendTestAlert };
}
