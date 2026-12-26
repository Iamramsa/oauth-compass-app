import type { LiveGenerationResponse } from './types';

export type LiveResearchErrorReason = NonNullable<LiveGenerationResponse['errorReason']>;

export interface ClassifiedResearchError {
  reason: LiveResearchErrorReason;
  isQuota: boolean;
  isTimeout: boolean;
  isCancelled: boolean;
  isNetwork: boolean;
  isAuth: boolean;
  statusCode?: number;
  message: string;
}

function collectErrorText(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();

  function visit(value: unknown, depth: number) {
    if (value == null || depth > 4 || seen.has(value)) return;
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (typeof value === 'number') {
      if (value === 429 || value === 408 || value === 504 || value === 401 || value === 403) {
        parts.push(String(value));
      }
      return;
    }
    if (typeof value !== 'object') return;
    seen.add(value);

    const record = value as Record<string, unknown>;
    for (const key of ['name', 'message', 'status', 'statusText', 'code', 'statusCode', 'reason']) {
      if (record[key] !== undefined) {
        visit(record[key], depth + 1);
      }
    }
    if (record.error !== undefined) visit(record.error, depth + 1);
    if (record.cause !== undefined) visit(record.cause, depth + 1);
    if (record.response !== undefined) visit(record.response, depth + 1);
  }

  visit(err, 0);
  return parts.join(' ').trim();
}

function extractStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as Record<string, unknown>;
  for (const candidate of [
    record.status,
    record.statusCode,
    record.code,
    (record.error as Record<string, unknown> | undefined)?.code,
    (record.response as Record<string, unknown> | undefined)?.status
  ]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function isQuotaError(err: unknown, statusCode?: number): boolean {
  const code = statusCode ?? extractStatusCode(err);
  if (code === 429) return true;
  const text = collectErrorText(err);
  return (
    /\b429\b/.test(text) ||
    /RESOURCE_EXHAUSTED/i.test(text) ||
    /too many requests/i.test(text) ||
    /quota|rate[\s_-]?limit|usage[\s_-]?limit|limit exceeded|exceeded.*quota/i.test(text)
  );
}

export function isTimeoutError(err: unknown, statusCode?: number): boolean {
  const code = statusCode ?? extractStatusCode(err);
  if (code === 408 || code === 504) return true;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (rec.name === 'TimeoutError' || rec.isTimeout === true || rec.errorReason === 'timeout') {
      return true;
    }
  }
  const text = collectErrorText(err);
  return /timed?\s*out|timeout|deadline[\s_-]?exceeded|ETIMEDOUT/i.test(text);
}

export function isCancelError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (rec.isCancelled === true || rec.errorReason === 'cancelled') return true;
    if (rec.name === 'AbortError' && !isTimeoutError(err)) return true;
  }
  return false;
}

export function isNetworkError(err: unknown): boolean {
  const text = collectErrorText(err);
  if (err instanceof TypeError && /fetch|network|load/i.test(text)) {
    return true;
  }
  return /failed to fetch|network\s?error|network request failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN/i.test(
    text
  );
}

export function isAuthError(err: unknown, statusCode?: number): boolean {
  const code = statusCode ?? extractStatusCode(err);
  if (code === 401 || code === 403) return true;
  const text = collectErrorText(err);
  return /PERMISSION_DENIED|API_KEY_INVALID|invalid api key|unauthenticated/i.test(text);
}

export function classifyLiveResearchError(
  err: unknown,
  explicitStatusCode?: number
): ClassifiedResearchError {
  const statusCode = explicitStatusCode ?? extractStatusCode(err);

  if (isCancelError(err)) {
    return {
      reason: 'cancelled',
      isQuota: false,
      isTimeout: false,
      isCancelled: true,
      isNetwork: false,
      isAuth: false,
      statusCode,
      message: 'Live research was cancelled. You can retry anytime or continue with an official documentation URL.'
    };
  }

  if (isQuotaError(err, statusCode)) {
    return {
      reason: 'quota_exceeded',
      isQuota: true,
      isTimeout: false,
      isCancelled: false,
      isNetwork: false,
      isAuth: false,
      statusCode: statusCode ?? 429,
      message:
        'Live research is temporarily unavailable because the Gemini API usage limit (quota / HTTP 429 RESOURCE_EXHAUSTED) has been reached. No instructions were fabricated. Retry live research later or continue with an official documentation URL below.'
    };
  }

  if (isTimeoutError(err, statusCode)) {
    return {
      reason: 'timeout',
      isQuota: false,
      isTimeout: true,
      isCancelled: false,
      isNetwork: false,
      isAuth: false,
      statusCode,
      message:
        'Live research timed out before completing. No instructions were fabricated. You can retry live research or continue with an official documentation URL below.'
    };
  }

  if (isAuthError(err, statusCode)) {
    return {
      reason: 'credentials_invalid',
      isQuota: false,
      isTimeout: false,
      isCancelled: false,
      isNetwork: false,
      isAuth: true,
      statusCode,
      message:
        'Live research is temporarily unavailable because the research service credentials could not be accepted. No instructions were fabricated. You can continue with an official documentation URL below to create a research-pending reference.'
    };
  }

  if (isNetworkError(err)) {
    return {
      reason: 'network_error',
      isQuota: false,
      isTimeout: false,
      isCancelled: false,
      isNetwork: true,
      isAuth: false,
      statusCode,
      message:
        'Could not reach the live research service due to a network error. No instructions were fabricated. Check your connection and retry, or continue with an official documentation URL below.'
    };
  }

  return {
    reason: 'provider_error',
    isQuota: false,
    isTimeout: false,
    isCancelled: false,
    isNetwork: false,
    isAuth: false,
    statusCode,
    message:
      'Live research is temporarily unavailable right now. No instructions were fabricated. Retry live research or continue with an official documentation URL below to create a research-pending reference.'
  };
}
