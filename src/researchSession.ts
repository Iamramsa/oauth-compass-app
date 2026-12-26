import { syncChecklistAttribution } from '../shared/checklist';
import type { LiveGenerationResponse, UrlInspectionResult } from '../shared/types';
import { normalizeInspectionsMap, tryNormalizeSourceUrl } from '../shared/url';

export interface ResearchSessionState {
  appName: string;
  websiteUrl: string;
  docsFallbackUrl: string;
  mode: 'research' | 'docs_fallback';
  result: LiveGenerationResponse | null;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  inspectionErrorsByUrl?: Record<string, string>;
  activeInspectionUrl: string | null;
  inspectionError: { url: string; message: string } | null;
}

export const RESEARCH_SESSION_STORAGE_KEY = 'oauth_compass_research_session_v1';

export function createEmptyResearchSession(appName = ''): ResearchSessionState {
  return {
    appName,
    websiteUrl: '',
    docsFallbackUrl: '',
    mode: 'research',
    result: null,
    inspectionsByUrl: {},
    inspectionErrorsByUrl: {},
    activeInspectionUrl: null,
    inspectionError: null
  };
}

export function getActiveSessionAppName(session: ResearchSessionState): string {
  return (
    session.result?.researchPending?.appName ||
    session.result?.guide?.appName ||
    session.appName ||
    ''
  ).trim();
}

function normalizeErrorsMap(
  raw: Record<string, string> | null | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = tryNormalizeSourceUrl(k);
    if (key && typeof v === 'string' && v.trim()) {
      out[key] = v;
    }
  }
  return out;
}

export function loadResearchSession(): ResearchSessionState {
  try {
    const raw = window.sessionStorage.getItem(RESEARCH_SESSION_STORAGE_KEY);
    if (!raw) return createEmptyResearchSession();
    const parsed = JSON.parse(raw) as Partial<ResearchSessionState>;
    if (!parsed || typeof parsed !== 'object') return createEmptyResearchSession();
    const rawResult = parsed.result ?? null;
    const result = rawResult?.researchPending
      ? {
          ...rawResult,
          researchPending: syncChecklistAttribution(rawResult.researchPending)
        }
      : rawResult;
    const inspectionsByUrl = normalizeInspectionsMap(parsed.inspectionsByUrl);
    const inspectionErrorsByUrl = normalizeErrorsMap(parsed.inspectionErrorsByUrl);
    const activeInspectionUrl = tryNormalizeSourceUrl(parsed.activeInspectionUrl);
    const inspectionError =
      parsed.inspectionError &&
      typeof parsed.inspectionError.url === 'string' &&
      typeof parsed.inspectionError.message === 'string'
        ? {
            url: tryNormalizeSourceUrl(parsed.inspectionError.url) ?? parsed.inspectionError.url.trim(),
            message: parsed.inspectionError.message
          }
        : null;
    const hasActiveResults = Boolean(
      result?.discovery || result?.researchPending || Object.keys(inspectionsByUrl).length > 0
    );
    return {
      appName: typeof parsed.appName === 'string' ? parsed.appName : '',
      websiteUrl: typeof parsed.websiteUrl === 'string' ? parsed.websiteUrl : '',
      docsFallbackUrl: typeof parsed.docsFallbackUrl === 'string' ? parsed.docsFallbackUrl : '',
      // Never drop users with an active research session back onto the Create Pending Guide tab.
      mode: hasActiveResults
        ? 'research'
        : parsed.mode === 'docs_fallback'
          ? 'docs_fallback'
          : 'research',
      result,
      inspectionsByUrl,
      inspectionErrorsByUrl,
      activeInspectionUrl,
      inspectionError
    };
  } catch {
    return createEmptyResearchSession();
  }
}

export function saveResearchSession(session: ResearchSessionState): void {
  try {
    const normalizedResult = session.result?.researchPending
      ? {
          ...session.result,
          researchPending: syncChecklistAttribution(session.result.researchPending)
        }
      : session.result;
    const normalized: ResearchSessionState = {
      ...session,
      result: normalizedResult,
      inspectionsByUrl: normalizeInspectionsMap(session.inspectionsByUrl),
      inspectionErrorsByUrl: normalizeErrorsMap(session.inspectionErrorsByUrl),
      activeInspectionUrl: tryNormalizeSourceUrl(session.activeInspectionUrl)
    };
    window.sessionStorage.setItem(RESEARCH_SESSION_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota or private-mode errors gracefully.
  }
}

export function clearResearchSession(): void {
  try {
    window.sessionStorage.removeItem(RESEARCH_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}
