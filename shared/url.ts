import type { UrlInspectionResult } from './types.ts';

/**
 * Canonicalizes an http/https documentation URL so inspection results are keyed
 * and compared strictly by the exact source URL (without hash fragments,
 * redundant default ports, uppercase hostnames, or non-root trailing slashes).
 */
export function tryNormalizeSourceUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizeSourceUrl(raw: string): string {
  return tryNormalizeSourceUrl(raw) ?? raw.trim();
}

/**
 * Looks up an inspection result strictly by normalized source URL (actual retrieved
 * inspectedUrl first, then the most recently inspected record whose requestedUrl
 * matches if a redirect occurred) to prevent returning stale data from another URL.
 */
export function getInspectionForUrl(
  inspectionsByUrl: Record<string, UrlInspectionResult>,
  targetUrl: string | null | undefined
): UrlInspectionResult | null {
  const normalizedTarget = tryNormalizeSourceUrl(targetUrl);
  if (!normalizedTarget) return null;

  const direct = inspectionsByUrl[normalizedTarget];
  if (direct && tryNormalizeSourceUrl(direct.inspectedUrl) === normalizedTarget) {
    return direct;
  }

  for (const candidate of Object.values(inspectionsByUrl)) {
    if (candidate && tryNormalizeSourceUrl(candidate.inspectedUrl) === normalizedTarget) {
      return candidate;
    }
  }

  let latestRedirectMatch: UrlInspectionResult | null = null;
  let latestTimestamp = -Infinity;
  for (const candidate of Object.values(inspectionsByUrl)) {
    if (
      candidate &&
      candidate.requestedUrl &&
      tryNormalizeSourceUrl(candidate.requestedUrl) === normalizedTarget
    ) {
      const ts = Date.parse(candidate.inspectedAt || '');
      const comparable = Number.isNaN(ts) ? 0 : ts;
      if (!latestRedirectMatch || comparable >= latestTimestamp) {
        latestRedirectMatch = candidate;
        latestTimestamp = comparable;
      }
    }
  }

  return latestRedirectMatch;
}

/**
 * Re-keys any stored inspections strictly by their normalized inspectedUrl
 * (the actual retrieved URL) while preserving normalized requestedUrl and trace fields,
 * dropping malformed entries so stale cache collisions cannot persist.
 */
export function normalizeInspectionsMap(
  rawMap: Record<string, UrlInspectionResult> | null | undefined
): Record<string, UrlInspectionResult> {
  const normalized: Record<string, UrlInspectionResult> = {};
  if (!rawMap || typeof rawMap !== 'object') return normalized;

  for (const item of Object.values(rawMap)) {
    if (!item || typeof item !== 'object') continue;
    const key = tryNormalizeSourceUrl(item.inspectedUrl);
    if (!key) continue;
    const requestedUrl = tryNormalizeSourceUrl(item.requestedUrl);
    const fetchedUrl = tryNormalizeSourceUrl(item.fetchedUrl);
    const responseUrl = tryNormalizeSourceUrl(item.responseUrl);
    normalized[key] = {
      ...item,
      ...(requestedUrl ? { requestedUrl } : {}),
      ...(fetchedUrl ? { fetchedUrl } : {}),
      ...(responseUrl ? { responseUrl } : {}),
      inspectedUrl: key
    };
  }

  return normalized;
}
