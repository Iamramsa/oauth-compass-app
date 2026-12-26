import type {
  AgentTraceEntry,
  DiscoveryResult,
  FallbackGuideResponse,
  HealthStatus,
  IntegrationGuide,
  LiveGenerationResponse,
  UrlInspectionResult
} from '../../shared/types';
import { classifyLiveResearchError, type LiveResearchErrorReason } from '../../shared/errors';

export const LIVE_RESEARCH_TIMEOUT_MS = 100_000;
export const STAGE_RESEARCH_TIMEOUT_MS = 35_000;
export const DOCS_FALLBACK_TIMEOUT_MS = 20_000;

export interface VerifiedUrlRef {
  title: string;
  url: string;
  origin: 'HTTP Discovery' | 'Live Doc Inspection' | 'Web Discovery';
}

export interface StageDiscoverResponse {
  status: 'ok' | 'local_match' | 'unavailable';
  appName: string;
  websiteUrl?: string;
  aiConfigured: boolean;
  errorReason?: LiveGenerationResponse['errorReason'];
  message?: string;
  discovery: DiscoveryResult | null;
  docUrlsToInspect: string[];
  verifiedUrls: VerifiedUrlRef[];
  trace: AgentTraceEntry[];
  localGuide?: IntegrationGuide | null;
}

export interface StageRetrieveResponse {
  status: 'ok';
  appName: string;
  websiteUrl?: string;
  discovery: DiscoveryResult | null;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  setupProbe: unknown;
  verifiedUrls: VerifiedUrlRef[];
  trace: AgentTraceEntry[];
}

export class LiveResearchRequestError extends Error {
  reason: LiveResearchErrorReason;
  statusCode?: number;
  isTimeout: boolean;
  isCancelled: boolean;
  isQuota: boolean;
  isNetwork: boolean;

  constructor(
    message: string,
    options: {
      reason: LiveResearchErrorReason;
      statusCode?: number;
      isTimeout?: boolean;
      isCancelled?: boolean;
      isQuota?: boolean;
      isNetwork?: boolean;
    }
  ) {
    super(message);
    this.name = 'LiveResearchRequestError';
    this.reason = options.reason;
    this.statusCode = options.statusCode;
    this.isTimeout = Boolean(options.isTimeout);
    this.isCancelled = Boolean(options.isCancelled);
    this.isQuota = Boolean(options.isQuota);
    this.isNetwork = Boolean(options.isNetwork);
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

function createTimedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      window.clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

async function parseJsonSafely(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { error: text.slice(0, 240) };
  }
}

function toRequestError(
  err: unknown,
  didTimeout: boolean,
  externalAborted: boolean,
  explicitStatus?: number
): LiveResearchRequestError {
  if (err instanceof LiveResearchRequestError) return err;

  if (didTimeout) {
    return new LiveResearchRequestError(
      'Live research timed out before completing. No instructions were fabricated. You can retry live research or continue with an official documentation URL below.',
      { reason: 'timeout', isTimeout: true, statusCode: 504 }
    );
  }

  if (externalAborted) {
    return new LiveResearchRequestError(
      'Live research was cancelled. You can retry anytime or continue with an official documentation URL.',
      { reason: 'cancelled', isCancelled: true }
    );
  }

  const classified = classifyLiveResearchError(err, explicitStatus);
  return new LiveResearchRequestError(classified.message, {
    reason: classified.reason,
    statusCode: classified.statusCode,
    isQuota: classified.isQuota,
    isTimeout: classified.isTimeout,
    isCancelled: classified.isCancelled,
    isNetwork: classified.isNetwork
  });
}

export function safeExternalHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export async function fetchHealth(): Promise<HealthStatus> {
  const res = await fetch('/api/health');
  if (!res.ok) throw new Error('Failed to fetch server health');
  return res.json();
}

export async function fetchGuides(query = ''): Promise<IntegrationGuide[]> {
  const url = query.trim()
    ? `/api/guides?q=${encodeURIComponent(query.trim())}`
    : '/api/guides';
  const res = await fetch(url);
  if (!res.ok) throw new Error('Failed to load guides');
  return res.json();
}

export async function fetchGuideBySlug(slug: string): Promise<IntegrationGuide> {
  const res = await fetch(`/api/guides/${encodeURIComponent(slug)}`);
  if (!res.ok) throw new Error('Guide not found');
  return res.json();
}

export async function requestLiveGuide(
  appName: string,
  websiteUrl?: string,
  options: RequestOptions = {}
): Promise<LiveGenerationResponse> {
  const timeoutMs = options.timeoutMs ?? LIVE_RESEARCH_TIMEOUT_MS;
  const timed = createTimedSignal(timeoutMs, options.signal);

  try {
    const res = await fetch('/api/generate-guide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: timed.signal,
      body: JSON.stringify({ appName, websiteUrl })
    });
    const payload = await parseJsonSafely(res);

    if (!res.ok) {
      const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const errText =
        typeof obj?.error === 'string'
          ? obj.error
          : typeof obj?.message === 'string'
            ? obj.message
            : `Live research request failed (HTTP ${res.status}).`;
      const rawReason = typeof obj?.errorReason === 'string' ? obj.errorReason : undefined;
      const syntheticErr = Object.assign(new Error(errText), {
        status: res.status,
        reason: rawReason
      });
      throw toRequestError(syntheticErr, false, false, res.status);
    }

    if (!payload || typeof payload !== 'object' || !('status' in payload)) {
      throw new LiveResearchRequestError(
        'Live research returned an unexpected response format. No instructions were fabricated.',
        { reason: 'provider_error' }
      );
    }

    return payload as LiveGenerationResponse;
  } catch (err) {
    throw toRequestError(err, timed.didTimeout(), Boolean(options.signal?.aborted));
  } finally {
    timed.cleanup();
  }
}

export async function requestResearchStageDiscover(
  appName: string,
  websiteUrl?: string,
  options: RequestOptions = {}
): Promise<StageDiscoverResponse> {
  const timeoutMs = options.timeoutMs ?? STAGE_RESEARCH_TIMEOUT_MS;
  const timed = createTimedSignal(timeoutMs, options.signal);

  try {
    const res = await fetch('/api/research/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: timed.signal,
      body: JSON.stringify({ appName, websiteUrl })
    });
    const payload = await parseJsonSafely(res);

    if (!res.ok) {
      const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const errText =
        typeof obj?.error === 'string'
          ? obj.error
          : typeof obj?.message === 'string'
            ? obj.message
            : `Documentation discovery failed (HTTP ${res.status}).`;
      const rawReason = typeof obj?.errorReason === 'string' ? obj.errorReason : undefined;
      throw toRequestError(
        Object.assign(new Error(errText), { status: res.status, reason: rawReason }),
        false,
        false,
        res.status
      );
    }

    if (!payload || typeof payload !== 'object' || !('status' in payload)) {
      throw new LiveResearchRequestError(
        'Documentation discovery returned an unexpected response format.',
        { reason: 'provider_error' }
      );
    }

    return payload as StageDiscoverResponse;
  } catch (err) {
    throw toRequestError(err, timed.didTimeout(), Boolean(options.signal?.aborted));
  } finally {
    timed.cleanup();
  }
}

export async function requestResearchStageRetrieve(
  input: {
    appName: string;
    websiteUrl?: string;
    discovery: DiscoveryResult | null;
    docUrlsToInspect: string[];
    verifiedUrls: VerifiedUrlRef[];
    trace: AgentTraceEntry[];
  },
  options: RequestOptions = {}
): Promise<StageRetrieveResponse> {
  const timeoutMs = options.timeoutMs ?? STAGE_RESEARCH_TIMEOUT_MS;
  const timed = createTimedSignal(timeoutMs, options.signal);

  try {
    const res = await fetch('/api/research/retrieve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: timed.signal,
      body: JSON.stringify(input)
    });
    const payload = await parseJsonSafely(res);

    if (!res.ok) {
      const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const errText =
        typeof obj?.error === 'string'
          ? obj.error
          : typeof obj?.message === 'string'
            ? obj.message
            : `Evidence retrieval failed (HTTP ${res.status}).`;
      const rawReason = typeof obj?.errorReason === 'string' ? obj.errorReason : undefined;
      throw toRequestError(
        Object.assign(new Error(errText), { status: res.status, reason: rawReason }),
        false,
        false,
        res.status
      );
    }

    if (!payload || typeof payload !== 'object' || !('inspectionsByUrl' in payload)) {
      throw new LiveResearchRequestError(
        'Evidence retrieval returned an unexpected response format.',
        { reason: 'provider_error' }
      );
    }

    return payload as StageRetrieveResponse;
  } catch (err) {
    throw toRequestError(err, timed.didTimeout(), Boolean(options.signal?.aborted));
  } finally {
    timed.cleanup();
  }
}

export async function requestResearchStageSynthesize(
  input: {
    appName: string;
    websiteUrl?: string;
    discovery: DiscoveryResult | null;
    inspectionsByUrl: Record<string, UrlInspectionResult>;
    setupProbe: unknown;
    verifiedUrls: VerifiedUrlRef[];
    trace: AgentTraceEntry[];
  },
  options: RequestOptions = {}
): Promise<LiveGenerationResponse> {
  const timeoutMs = options.timeoutMs ?? STAGE_RESEARCH_TIMEOUT_MS;
  const timed = createTimedSignal(timeoutMs, options.signal);

  try {
    const res = await fetch('/api/research/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: timed.signal,
      body: JSON.stringify(input)
    });
    const payload = await parseJsonSafely(res);

    if (!res.ok) {
      const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const errText =
        typeof obj?.error === 'string'
          ? obj.error
          : typeof obj?.message === 'string'
            ? obj.message
            : `Guide generation failed (HTTP ${res.status}).`;
      const rawReason = typeof obj?.errorReason === 'string' ? obj.errorReason : undefined;
      throw toRequestError(
        Object.assign(new Error(errText), { status: res.status, reason: rawReason }),
        false,
        false,
        res.status
      );
    }

    if (!payload || typeof payload !== 'object' || !('status' in payload)) {
      throw new LiveResearchRequestError(
        'Guide generation returned an unexpected response format.',
        { reason: 'provider_error' }
      );
    }

    return payload as LiveGenerationResponse;
  } catch (err) {
    throw toRequestError(err, timed.didTimeout(), Boolean(options.signal?.aborted));
  } finally {
    timed.cleanup();
  }
}

export async function requestResearchPending(
  appName: string,
  documentationUrl: string,
  options: RequestOptions = {}
): Promise<LiveGenerationResponse> {
  const timeoutMs = options.timeoutMs ?? DOCS_FALLBACK_TIMEOUT_MS;
  const timed = createTimedSignal(timeoutMs, options.signal);

  try {
    const res = await fetch('/api/research-pending', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: timed.signal,
      body: JSON.stringify({ appName, documentationUrl })
    });
    const payload = await parseJsonSafely(res);

    if (!res.ok) {
      const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const msg =
        typeof obj?.error === 'string'
          ? obj.error
          : 'Please enter a valid public http:// or https:// documentation URL.';
      throw new Error(msg);
    }

    if (!payload || typeof payload !== 'object' || !('status' in payload)) {
      throw new Error('Could not create a research-pending reference right now.');
    }

    return payload as LiveGenerationResponse;
  } catch (err) {
    if (timed.didTimeout()) {
      throw new Error('Checking that documentation URL timed out. Please try again.');
    }
    if (options.signal?.aborted) {
      throw new Error('Documentation URL check was cancelled.');
    }
    throw err instanceof Error
      ? err
      : new Error('Please enter a valid public http:// or https:// documentation URL.');
  } finally {
    timed.cleanup();
  }
}

export const FALLBACK_GUIDE_TIMEOUT_MS = 65_000;
export const INSPECT_URL_TIMEOUT_MS = 25_000;

export async function requestFallbackGuide(
  appName: string,
  documentationUrl: string,
  options: RequestOptions = {}
): Promise<FallbackGuideResponse> {
  const timeoutMs = options.timeoutMs ?? FALLBACK_GUIDE_TIMEOUT_MS;
  const timed = createTimedSignal(timeoutMs, options.signal);

  try {
    const res = await fetch('/api/fallback-guide', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache'
      },
      cache: 'no-store',
      signal: timed.signal,
      body: JSON.stringify({ appName, documentationUrl })
    });
    const payload = await parseJsonSafely(res);

    if (!res.ok) {
      const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const msg =
        typeof obj?.error === 'string'
          ? obj.error
          : 'Please enter a valid public http:// or https:// documentation URL.';
      throw new Error(msg);
    }

    if (!payload || typeof payload !== 'object' || !('status' in payload)) {
      throw new Error('Could not generate an evidence-based fallback guide right now.');
    }

    return payload as FallbackGuideResponse;
  } catch (err) {
    if (timed.didTimeout()) {
      throw new Error(
        'Multi-page documentation inspection timed out before finishing. Try again or inspect individual URLs manually.'
      );
    }
    if (options.signal?.aborted) {
      throw new Error('Evidence-based fallback guide generation was cancelled.');
    }
    throw err instanceof Error
      ? err
      : new Error('Please enter a valid public http:// or https:// documentation URL.');
  } finally {
    timed.cleanup();
  }
}

export async function requestInspectUrl(
  appName: string,
  url: string,
  signal?: AbortSignal,
  timeoutMs: number = INSPECT_URL_TIMEOUT_MS,
  requestId?: string
): Promise<UrlInspectionResult> {
  const timed = createTimedSignal(timeoutMs, signal);

  try {
    const res = await fetch('/api/inspect-url', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        ...(requestId ? { 'X-Request-Id': requestId } : {})
      },
      cache: 'no-store',
      signal: timed.signal,
      body: JSON.stringify({ appName, url, ...(requestId ? { requestId } : {}) })
    });
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      throw new Error(`Inspection server returned an unreadable response (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      const errMsg =
        payload && typeof payload === 'object' && 'error' in payload && typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : `Could not inspect that URL (HTTP ${res.status}).`;
      throw new Error(errMsg);
    }
    const result = payload as UrlInspectionResult;
    return {
      ...result,
      requestId: result.requestId || res.headers.get('x-request-id') || requestId
    };
  } catch (err) {
    if (timed.didTimeout()) {
      throw new Error('URL inspection timed out before the documentation server responded. Please try again.');
    }
    if (signal?.aborted) {
      throw new Error('URL inspection was cancelled.');
    }
    throw err instanceof Error ? err : new Error('Unable to inspect that URL.');
  } finally {
    timed.cleanup();
  }
}
