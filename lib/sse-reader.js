/**
 * sse-reader.js — Non-blocking cloned Response telemetry reader for Gemini
 * `:generateContent` JSON responses and `:streamGenerateContent?alt=sse` streams.
 *
 * Uses `response.clone()` so the caller receives and consumes the original
 * streaming `Response` with zero added buffering or latency.
 */

function mergeUsage(acc, next) {
  if (!next || typeof next !== 'object') return acc;
  const out = acc ? { ...acc } : {};
  for (const key of [
    'promptTokenCount',
    'cachedContentTokenCount',
    'candidatesTokenCount',
    'thoughtsTokenCount',
    'totalTokenCount',
    'toolUsePromptTokenCount',
    'serviceTier',
    'promptTokensDetails',
    'cacheTokensDetails',
    'candidatesTokensDetails',
  ]) {
    if (next[key] !== undefined) out[key] = next[key];
  }
  return out;
}

function consumeSseLine(line, state) {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith(':')) return;
  if (!trimmed.startsWith('data:')) return;
  const payload = trimmed.slice(5).trim();
  if (payload === '' || payload === '[DONE]') return;
  try {
    const parsed = JSON.parse(payload);
    if (parsed?.usageMetadata) {
      state.chunkCount += 1;
      state.usageMetadata = mergeUsage(state.usageMetadata, parsed.usageMetadata);
    }
    if (typeof parsed?.modelVersion === 'string') {
      state.modelVersion = parsed.modelVersion;
    }
    if (parsed?.error) {
      state.upstreamError = parsed.error;
    }
  } catch {
    /* ignore partial or non-JSON SSE keepalive comments/events */
  }
}

export async function extractUsageFromResponse(response) {
  const status = response?.status ?? 0;
  const contentType = String(response?.headers?.get?.('content-type') ?? '').toLowerCase();

  let clone;
  try {
    clone = response.clone();
  } catch {
    return { status, usageMetadata: null, modelVersion: null, chunkCount: 0, streamReadFailed: true };
  }

  // Error HTTP responses: capture bounded body snippet without blocking caller.
  if (!response.ok) {
    try {
      const errText = await clone.text();
      let errMsg = errText.slice(0, 400);
      try {
        const parsed = JSON.parse(errText);
        if (parsed?.error?.message) errMsg = String(parsed.error.message).slice(0, 400);
      } catch { /* plain text error */ }
      return { status, usageMetadata: null, modelVersion: null, chunkCount: 0, errorText: errMsg };
    } catch {
      return { status, usageMetadata: null, modelVersion: null, chunkCount: 0, errorText: `HTTP ${status}` };
    }
  }

  // Non-streaming JSON response
  if (contentType.includes('application/json') || !clone.body) {
    try {
      const text = await clone.text();
      const parsed = JSON.parse(text);
      return {
        status,
        usageMetadata: parsed?.usageMetadata ? mergeUsage(null, parsed.usageMetadata) : null,
        modelVersion: typeof parsed?.modelVersion === 'string' ? parsed.modelVersion : null,
        chunkCount: parsed?.usageMetadata ? 1 : 0,
      };
    } catch {
      return { status, usageMetadata: null, modelVersion: null, chunkCount: 0 };
    }
  }

  // Streaming SSE response (`alt=sse` or raw chunked SSE)
  const state = {
    status,
    usageMetadata: null,
    modelVersion: null,
    chunkCount: 0,
    upstreamError: null,
  };

  const reader = clone.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) consumeSseLine(line, state);
    }
    buffer += decoder.decode();
    if (buffer.trim() !== '') {
      // Handle rare endpoints that send plain JSON without application/json content-type
      const trimmed = buffer.trim();
      if (trimmed.startsWith('{') && state.chunkCount === 0) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed?.usageMetadata) {
            state.usageMetadata = mergeUsage(state.usageMetadata, parsed.usageMetadata);
            state.chunkCount += 1;
          }
          if (typeof parsed?.modelVersion === 'string') state.modelVersion = parsed.modelVersion;
        } catch {
          consumeSseLine(trimmed, state);
        }
      } else {
        for (const line of buffer.split(/\r?\n/)) consumeSseLine(line, state);
      }
    }
  } catch (error) {
    state.streamAborted = true;
    state.streamError = error instanceof Error ? error.message : String(error);
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  return state;
}
