/**
 * config.js — Configuration normalization, URL matching, safe request-body
 * extraction, and atomic JSON settings persistence in $DSH_HOME/plugins-data.
 */

import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';

export const PACKAGE_NAME = 'dsh-gemini-cache-guard';
export const SERVICE_NAME = 'geminiCacheGuardPanel';

const HOSTNAME_PATTERN = /^(\*|(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)$/i;

export const DEFAULT_CONFIG = Object.freeze({
  hosts: Object.freeze(['*']),
  endpoints: Object.freeze([':generateContent', ':streamGenerateContent']),
  relayUnwrap: Object.freeze(['/bili/']),
  minCacheTokens: 4096,
  tailAllowanceTokens: 2200,
  dropAlertThresholdTokens: 512,
  alertOnMiss: true,
  alertOnPartialDrop: true,
  persistAlerts: true,
  maxHistoryEntries: 80,
  includeContentPreviews: true,
  guardrails: Object.freeze({
    stabilizeSafetyOrder: false,
    stabilizeToolOrder: false,
    canonicalizeConfigKeys: false,
  }),
  pricing: Object.freeze({
    uncachedInputPer1M: 0.75,
    cachedInputPer1M: 0.075,
    outputPer1M: 3.75,
  }),
  qqAlert: Object.freeze({
    enabled: true,
    autoDetectAurabot: true,
    respectDryRun: true,
    notifyOn: 'spike_or_consecutive',
    consecutiveMisses: 2,
    singleMissWasteUsd: 0.02,
    largePromptTokens: 25000,
    cooldownSeconds: 120,
    ownerQQ: '',
    onebotHttpUrl: '',
    onebotHttpToken: '',
  }),
  circuitBreaker: Object.freeze({
    enabled: false,
    consecutiveMisses: 3,
    minPromptTokens: 25000,
    maxSingleWasteUsd: 0.10,
    autoResetMinutes: 0,
  }),
  log: true,
});

export function resolveDshHome(env = process.env) {
  const override = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return override !== '' ? override : join(homedir(), '.dsh');
}

export function resolveDataDir(env = process.env) {
  return join(resolveDshHome(env), 'plugins-data', PACKAGE_NAME);
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function assertFiniteNumber(value, label, min = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new Error(`${label} must be a finite number >= ${min}, received: ${String(value)}`);
  }
  return value;
}

function assertPositiveInt(value, label, min = 1, max = 10_000_000) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}, received: ${String(value)}`);
  }
  return value;
}

function assertBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw new Error(`${label} must be a boolean, received: ${typeof value}`);
  }
  return value;
}

function normalizeStringList(raw, fallback, label, validator) {
  if (raw === undefined) return Object.freeze([...fallback]);
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label} must be a non-empty string array`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = typeof raw[i] === 'string' ? raw[i].trim() : '';
    if (item === '') throw new Error(`${label}[${i}] must be a non-empty string`);
    if (validator) validator(item, `${label}[${i}]`);
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return Object.freeze(out);
}

function normalizeRelayUnwrap(raw) {
  if (raw === undefined || raw === null || raw === false) return Object.freeze([]);
  if (!Array.isArray(raw)) throw new Error('relayUnwrap must be an array of path prefixes');
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = typeof raw[i] === 'string' ? raw[i].trim() : '';
    if (!item.startsWith('/') || !item.endsWith('/')) {
      throw new Error(`relayUnwrap[${i}] must start and end with "/", received: ${JSON.stringify(raw[i])}`);
    }
    if (!out.includes(item)) out.push(item);
  }
  return Object.freeze(out);
}

export function normalizeConfig(raw = {}) {
  if (raw === null || raw === undefined) raw = {};
  if (!isPlainObject(raw)) {
    throw new Error(`config must be an object, received: ${typeof raw}`);
  }

  const hosts = normalizeStringList(raw.hosts, DEFAULT_CONFIG.hosts, 'hosts', (host, loc) => {
    if (!HOSTNAME_PATTERN.test(host)) {
      throw new Error(`${loc} is not a valid hostname or wildcard ("*" / "*.domain"): ${JSON.stringify(host)}`);
    }
  }).map((h) => h.toLowerCase());

  const endpoints = normalizeStringList(raw.endpoints, DEFAULT_CONFIG.endpoints, 'endpoints');
  const relayUnwrap = raw.relayUnwrap === undefined
    ? DEFAULT_CONFIG.relayUnwrap
    : normalizeRelayUnwrap(raw.relayUnwrap);

  const minCacheTokens = raw.minCacheTokens === undefined
    ? DEFAULT_CONFIG.minCacheTokens
    : assertPositiveInt(raw.minCacheTokens, 'minCacheTokens', 0, 2_000_000);

  const tailAllowanceTokens = raw.tailAllowanceTokens === undefined
    ? DEFAULT_CONFIG.tailAllowanceTokens
    : assertPositiveInt(raw.tailAllowanceTokens, 'tailAllowanceTokens', 0, 100_000);

  const dropAlertThresholdTokens = raw.dropAlertThresholdTokens === undefined
    ? DEFAULT_CONFIG.dropAlertThresholdTokens
    : assertPositiveInt(raw.dropAlertThresholdTokens, 'dropAlertThresholdTokens', 0, 1_000_000);

  const alertOnMiss = raw.alertOnMiss === undefined
    ? DEFAULT_CONFIG.alertOnMiss
    : assertBoolean(raw.alertOnMiss, 'alertOnMiss');

  const alertOnPartialDrop = raw.alertOnPartialDrop === undefined
    ? DEFAULT_CONFIG.alertOnPartialDrop
    : assertBoolean(raw.alertOnPartialDrop, 'alertOnPartialDrop');

  const persistAlerts = raw.persistAlerts === undefined
    ? DEFAULT_CONFIG.persistAlerts
    : assertBoolean(raw.persistAlerts, 'persistAlerts');

  const maxHistoryEntries = raw.maxHistoryEntries === undefined
    ? DEFAULT_CONFIG.maxHistoryEntries
    : assertPositiveInt(raw.maxHistoryEntries, 'maxHistoryEntries', 10, 2000);

  const includeContentPreviews = raw.includeContentPreviews === undefined
    ? DEFAULT_CONFIG.includeContentPreviews
    : assertBoolean(raw.includeContentPreviews, 'includeContentPreviews');

  const rawGuard = raw.guardrails === undefined ? {} : raw.guardrails;
  if (!isPlainObject(rawGuard)) throw new Error('guardrails must be an object');
  const guardrails = Object.freeze({
    stabilizeSafetyOrder: rawGuard.stabilizeSafetyOrder === undefined
      ? DEFAULT_CONFIG.guardrails.stabilizeSafetyOrder
      : assertBoolean(rawGuard.stabilizeSafetyOrder, 'guardrails.stabilizeSafetyOrder'),
    stabilizeToolOrder: rawGuard.stabilizeToolOrder === undefined
      ? DEFAULT_CONFIG.guardrails.stabilizeToolOrder
      : assertBoolean(rawGuard.stabilizeToolOrder, 'guardrails.stabilizeToolOrder'),
    canonicalizeConfigKeys: rawGuard.canonicalizeConfigKeys === undefined
      ? DEFAULT_CONFIG.guardrails.canonicalizeConfigKeys
      : assertBoolean(rawGuard.canonicalizeConfigKeys, 'guardrails.canonicalizeConfigKeys'),
  });

  const rawPrice = raw.pricing === undefined ? {} : raw.pricing;
  if (!isPlainObject(rawPrice)) throw new Error('pricing must be an object');
  const pricing = Object.freeze({
    uncachedInputPer1M: rawPrice.uncachedInputPer1M === undefined
      ? DEFAULT_CONFIG.pricing.uncachedInputPer1M
      : assertFiniteNumber(rawPrice.uncachedInputPer1M, 'pricing.uncachedInputPer1M', 0),
    cachedInputPer1M: rawPrice.cachedInputPer1M === undefined
      ? DEFAULT_CONFIG.pricing.cachedInputPer1M
      : assertFiniteNumber(rawPrice.cachedInputPer1M, 'pricing.cachedInputPer1M', 0),
    outputPer1M: rawPrice.outputPer1M === undefined
      ? DEFAULT_CONFIG.pricing.outputPer1M
      : assertFiniteNumber(rawPrice.outputPer1M, 'pricing.outputPer1M', 0),
  });

  const rawQq = raw.qqAlert === undefined ? {} : raw.qqAlert;
  if (!isPlainObject(rawQq)) throw new Error('qqAlert must be an object');
  const VALID_NOTIFY_MODES = new Set(['spike_or_consecutive', 'every_miss', 'every_alert', 'breaker_only']);
  const notifyOn = rawQq.notifyOn === undefined ? DEFAULT_CONFIG.qqAlert.notifyOn : String(rawQq.notifyOn);
  if (!VALID_NOTIFY_MODES.has(notifyOn)) {
    throw new Error(`qqAlert.notifyOn must be one of ${[...VALID_NOTIFY_MODES].join(', ')}`);
  }
  const qqAlert = Object.freeze({
    enabled: rawQq.enabled === undefined ? DEFAULT_CONFIG.qqAlert.enabled : assertBoolean(rawQq.enabled, 'qqAlert.enabled'),
    autoDetectAurabot: rawQq.autoDetectAurabot === undefined
      ? DEFAULT_CONFIG.qqAlert.autoDetectAurabot
      : assertBoolean(rawQq.autoDetectAurabot, 'qqAlert.autoDetectAurabot'),
    respectDryRun: rawQq.respectDryRun === undefined
      ? DEFAULT_CONFIG.qqAlert.respectDryRun
      : assertBoolean(rawQq.respectDryRun, 'qqAlert.respectDryRun'),
    notifyOn,
    consecutiveMisses: rawQq.consecutiveMisses === undefined
      ? DEFAULT_CONFIG.qqAlert.consecutiveMisses
      : assertPositiveInt(rawQq.consecutiveMisses, 'qqAlert.consecutiveMisses', 1, 100),
    singleMissWasteUsd: rawQq.singleMissWasteUsd === undefined
      ? DEFAULT_CONFIG.qqAlert.singleMissWasteUsd
      : assertFiniteNumber(rawQq.singleMissWasteUsd, 'qqAlert.singleMissWasteUsd', 0),
    largePromptTokens: rawQq.largePromptTokens === undefined
      ? DEFAULT_CONFIG.qqAlert.largePromptTokens
      : assertPositiveInt(rawQq.largePromptTokens, 'qqAlert.largePromptTokens', 0, 2_000_000),
    cooldownSeconds: rawQq.cooldownSeconds === undefined
      ? DEFAULT_CONFIG.qqAlert.cooldownSeconds
      : assertPositiveInt(rawQq.cooldownSeconds, 'qqAlert.cooldownSeconds', 0, 86400),
    ownerQQ: rawQq.ownerQQ === undefined ? '' : String(rawQq.ownerQQ).trim(),
    onebotHttpUrl: rawQq.onebotHttpUrl === undefined ? '' : String(rawQq.onebotHttpUrl).trim(),
    onebotHttpToken: rawQq.onebotHttpToken === undefined ? '' : String(rawQq.onebotHttpToken).trim(),
  });

  const rawBreaker = raw.circuitBreaker === undefined ? {} : raw.circuitBreaker;
  if (!isPlainObject(rawBreaker)) throw new Error('circuitBreaker must be an object');
  const circuitBreaker = Object.freeze({
    enabled: rawBreaker.enabled === undefined
      ? DEFAULT_CONFIG.circuitBreaker.enabled
      : assertBoolean(rawBreaker.enabled, 'circuitBreaker.enabled'),
    consecutiveMisses: rawBreaker.consecutiveMisses === undefined
      ? DEFAULT_CONFIG.circuitBreaker.consecutiveMisses
      : assertPositiveInt(rawBreaker.consecutiveMisses, 'circuitBreaker.consecutiveMisses', 1, 100),
    minPromptTokens: rawBreaker.minPromptTokens === undefined
      ? DEFAULT_CONFIG.circuitBreaker.minPromptTokens
      : assertPositiveInt(rawBreaker.minPromptTokens, 'circuitBreaker.minPromptTokens', 0, 2_000_000),
    maxSingleWasteUsd: rawBreaker.maxSingleWasteUsd === undefined
      ? DEFAULT_CONFIG.circuitBreaker.maxSingleWasteUsd
      : assertFiniteNumber(rawBreaker.maxSingleWasteUsd, 'circuitBreaker.maxSingleWasteUsd', 0),
    autoResetMinutes: rawBreaker.autoResetMinutes === undefined
      ? DEFAULT_CONFIG.circuitBreaker.autoResetMinutes
      : assertPositiveInt(rawBreaker.autoResetMinutes, 'circuitBreaker.autoResetMinutes', 0, 1440),
  });

  const log = raw.log === undefined ? DEFAULT_CONFIG.log : assertBoolean(raw.log, 'log');

  return Object.freeze({
    hosts: Object.freeze(hosts),
    endpoints,
    relayUnwrap,
    minCacheTokens,
    tailAllowanceTokens,
    dropAlertThresholdTokens,
    alertOnMiss,
    alertOnPartialDrop,
    persistAlerts,
    maxHistoryEntries,
    includeContentPreviews,
    guardrails,
    pricing,
    qqAlert,
    circuitBreaker,
    log,
  });
}

export function mergeConfigs(baseRaw, overrideRaw) {
  const b = isPlainObject(baseRaw) ? baseRaw : {};
  const o = isPlainObject(overrideRaw) ? overrideRaw : {};
  return normalizeConfig({
    ...b,
    ...o,
    guardrails: { ...(isPlainObject(b.guardrails) ? b.guardrails : {}), ...(isPlainObject(o.guardrails) ? o.guardrails : {}) },
    pricing: { ...(isPlainObject(b.pricing) ? b.pricing : {}), ...(isPlainObject(o.pricing) ? o.pricing : {}) },
    qqAlert: { ...(isPlainObject(b.qqAlert) ? b.qqAlert : {}), ...(isPlainObject(o.qqAlert) ? o.qqAlert : {}) },
    circuitBreaker: { ...(isPlainObject(b.circuitBreaker) ? b.circuitBreaker : {}), ...(isPlainObject(o.circuitBreaker) ? o.circuitBreaker : {}) },
  });
}

export async function readOverrideConfig(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return { exists: true, config: isPlainObject(parsed) ? parsed : {} };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, config: null };
    throw error;
  }
}

export async function writeOverrideConfigAtomic(filePath, candidate) {
  const normalized = normalizeConfig(candidate);
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const content = JSON.stringify(normalized, null, 2) + '\n';
  await writeFile(tmpPath, content, 'utf8');
  try {
    const readBack = JSON.parse(await readFile(tmpPath, 'utf8'));
    normalizeConfig(readBack);
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  return normalized;
}

export function resolveUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  if (input && typeof input === 'object' && typeof input.url === 'string') return input.url;
  return undefined;
}

export function unwrapRelayUrl(rawUrl, prefixes) {
  if (!prefixes || prefixes.length === 0) return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const pathWithQuery = parsed.pathname + parsed.search;
  for (const prefix of prefixes) {
    if (!pathWithQuery.startsWith(prefix)) continue;
    const candidate = pathWithQuery.slice(prefix.length);
    if (/^https?:\/\//i.test(candidate)) return candidate;
  }
  return rawUrl;
}

function hostMatches(hostname, patterns) {
  const h = hostname.toLowerCase();
  for (const pattern of patterns) {
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (h === suffix || h.endsWith(`.${suffix}`)) return true;
    } else if (h === pattern) {
      return true;
    }
  }
  return false;
}

export function matchesUrl(rawUrl, config) {
  const effectiveUrl = unwrapRelayUrl(rawUrl, config.relayUnwrap);
  let parsed;
  try {
    parsed = new URL(effectiveUrl);
  } catch {
    return { matched: false, effectiveUrl };
  }
  if (!hostMatches(parsed.hostname, config.hosts)) {
    return { matched: false, effectiveUrl, host: parsed.hostname };
  }
  const matchedEndpoint = config.endpoints.find((suffix) => parsed.pathname.endsWith(suffix));
  if (!matchedEndpoint) {
    return { matched: false, effectiveUrl, host: parsed.hostname };
  }
  return {
    matched: true,
    effectiveUrl,
    host: parsed.hostname,
    pathname: parsed.pathname,
    endpoint: matchedEndpoint,
    isStream: matchedEndpoint === ':streamGenerateContent' || parsed.searchParams.get('alt') === 'sse',
    unwrappedRelay: effectiveUrl !== rawUrl,
  };
}

export function extractModelFromUrl(effectiveUrl) {
  try {
    const { pathname } = new URL(effectiveUrl);
    const m = /\/models\/([^/:]+)(?::|$)/.exec(pathname);
    return m ? decodeURIComponent(m[1]) : 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function readBodyText(body, requestLike) {
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return new TextDecoder('utf-8').decode(body);
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return body.text();
  }
  if ((body === undefined || body === null) && requestLike !== undefined) {
    try {
      return await requestLike.clone().text();
    } catch {
      return null;
    }
  }
  return null;
}
