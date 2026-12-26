import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  Code2,
  ExternalLink,
  FileText,
  Info,
  Link2,
  Loader2,
  RotateCcw,
  Search,
  X
} from 'lucide-react';
import type {
  DiscoveryResult,
  InspectionDebugInfo,
  IntegrationGuide,
  LiveGenerationResponse,
  SourceRelevanceAssessment
} from '../../shared/types';
import {
  applyEvidenceToChecklist,
  computeChecklistSummary,
  getSourceAttributionLabel,
  isOAuthReferenceUrl,
  mergeInspectionsIntoResearchPending
} from '../../shared/checklist';
import {
  buildFallbackGuideFromInspections,
  buildStartHereForLiveGuide,
  formatLiveGuideMarkdown,
  slugifyAppName
} from '../../shared/fallbackGuide';
import { getProviderDomain } from '../../shared/evidence';
import { classifyLiveResearchError } from '../../shared/errors';
import {
  getInspectionForUrl,
  normalizeInspectionsMap,
  normalizeSourceUrl,
  tryNormalizeSourceUrl
} from '../../shared/url';
import {
  LiveResearchRequestError,
  requestFallbackGuide,
  requestInspectUrl,
  requestResearchStageDiscover,
  requestResearchStageRetrieve,
  requestResearchStageSynthesize,
  safeExternalHref
} from '../api/client';
import { findLocalGuide } from '../data/library';
import {
  clearResearchSession,
  createEmptyResearchSession,
  getActiveSessionAppName,
  type ResearchSessionState
} from '../researchSession';
import { EpistemicBadge, VerificationBadge } from './EpistemicBadge';
import { FallbackGuideView, GuideExportButtons } from './FallbackGuideView';
import { InspectionOutcomePanel } from './InspectionOutcomePanel';
import { StartHereSection } from './StartHereSection';

function getFallbackLinkRelevance(title: string, url: string): string {
  const haystack = `${title} ${url}`.toLowerCase();
  if (haystack.includes('oauth')) {
    return 'Mentions OAuth in the link text or path — may describe authorization flows, endpoints, or scopes (not yet inspected).';
  }
  if (haystack.includes('auth')) {
    return 'Mentions auth in the link text or path — may cover authentication setup; confirm whether it documents OAuth 2.0.';
  }
  if (haystack.includes('api')) {
    return 'Mentions API — may lead to API reference docs, credential setup, or permission scopes.';
  }
  if (haystack.includes('developer')) {
    return 'Mentions developer resources — may lead to a developer portal, app registration, or integration guides.';
  }
  return 'Mentions docs — may contain general integration or setup documentation worth inspecting.';
}

function deriveAppNameFromUrl(normalizedUrl: string): string {
  try {
    const parsed = new URL(normalizedUrl);
    const host = parsed.hostname.toLowerCase().replace(/^(www|docs|developer|developers|api|app)\./, '');
    const primary = host.split('.')[0] || host;
    const words = primary
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
    return words.join(' ') || host;
  } catch {
    return normalizedUrl;
  }
}

export function parseResearchInput(raw: string): {
  appName: string;
  websiteUrl?: string;
  isUrl: boolean;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { appName: '', isUrl: false };
  const hasWhitespace = /\s/.test(trimmed);
  const looksLikeUrl =
    /^https?:\/\//i.test(trimmed) ||
    (!hasWhitespace && /^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#].*)?$/i.test(trimmed));
  if (looksLikeUrl) {
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const normalized = tryNormalizeSourceUrl(candidate);
    if (normalized) {
      return {
        appName: deriveAppNameFromUrl(normalized),
        websiteUrl: normalized,
        isUrl: true
      };
    }
  }
  return { appName: trimmed, websiteUrl: undefined, isUrl: false };
}

function DiscoveryStatusBadge({ discovery }: { discovery: DiscoveryResult }) {
  const hasLinks = discovery.discoveredLinks.length > 0;
  const hasWellKnown = Boolean(
    discovery.wellKnownOAuthUrl ||
      discovery.wellKnownOidcUrl ||
      discovery.authorizationEndpoint ||
      discovery.tokenEndpoint
  );
  const retrieved = Boolean(discovery.pageRetrieved || hasWellKnown);

  if (hasLinks) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-700 whitespace-nowrap shrink-0">
        <Link2 size={13} aria-hidden="true" />
        Links Extracted
      </span>
    );
  }
  if (retrieved) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-700 whitespace-nowrap shrink-0">
        <FileText size={13} aria-hidden="true" />
        Page Retrieved
      </span>
    );
  }
  return <EpistemicBadge status="unverified" />;
}

interface Props {
  session: ResearchSessionState;
  onUpdateSession: (updater: (prev: ResearchSessionState) => ResearchSessionState) => void;
  onOpenLocalGuide: (guide: IntegrationGuide) => void;
  onBack: () => void;
}

export function LiveGeneratorView({
  session,
  onUpdateSession,
  onOpenLocalGuide,
  onBack
}: Props) {
  const {
    appName,
    websiteUrl,
    docsFallbackUrl,
    mode,
    result,
    inspectionsByUrl,
    inspectionErrorsByUrl = {},
    activeInspectionUrl,
    inspectionError
  } = session;

  const [loading, setLoading] = useState(false);
  const [researchStageLabel, setResearchStageLabel] = useState('Researching...');
  const [fallbackLoading, setFallbackLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fallbackError, setFallbackError] = useState<string | null>(null);
  const [inspectingUrl, setInspectingUrl] = useState<string | null>(null);
  const [inspectionDebug, setInspectionDebug] = useState<InspectionDebugInfo | null>(null);
  const [inspectionDebugHistory, setInspectionDebugHistory] = useState<InspectionDebugInfo[]>([]);
  const [queryInput, setQueryInput] = useState(() =>
    session.websiteUrl && !session.appName ? session.websiteUrl : session.appName || session.websiteUrl
  );
  const [clarifyWebsiteUrl, setClarifyWebsiteUrl] = useState(session.websiteUrl || '');

  const recordDebugTrace = (entry: InspectionDebugInfo) => {
    setInspectionDebug(entry);
    setInspectionDebugHistory((prev) => [...prev.slice(-9), entry]);
  };

  const inspectAbortRef = useRef<AbortController | null>(null);
  const inspectRequestSeqRef = useRef(0);
  const inFlightUrlRef = useRef<string | null>(null);

  const researchAbortRef = useRef<AbortController | null>(null);
  const researchSeqRef = useRef(0);
  const researchInFlightRef = useRef(false);
  const autoStartedRef = useRef(false);

  const fallbackAbortRef = useRef<AbortController | null>(null);
  const fallbackSeqRef = useRef(0);
  const fallbackInFlightRef = useRef(false);

  useEffect(() => {
    return () => {
      if (researchAbortRef.current) researchAbortRef.current.abort();
      if (fallbackAbortRef.current) fallbackAbortRef.current.abort();
      if (inspectAbortRef.current) inspectAbortRef.current.abort();
      researchInFlightRef.current = false;
      fallbackInFlightRef.current = false;
      inFlightUrlRef.current = null;
    };
  }, []);

  const localMatch = findLocalGuide(queryInput.trim() || appName);
  const activeSessionAppName = getActiveSessionAppName(session);
  const hasInspections = Object.keys(inspectionsByUrl).length > 0;
  const hasSuggestedOAuthDocs = Boolean(
    result?.discovery?.sourceRelevance?.suggestedOfficialDocs?.length
  );
  const isAmbiguousDiscovery = Boolean(
    result?.discovery &&
      (result.discovery.sourceRelevance?.level === 'low' ||
        (!result.discovery.pageRetrieved &&
          !result.discovery.wellKnownOAuthUrl &&
          !result.discovery.authorizationEndpoint &&
          !result.discovery.tokenEndpoint &&
          result.discovery.discoveredLinks.length === 0))
  );
  const needsOfficialWebsiteUrl = Boolean(
    result &&
      !localMatch &&
      ((!result.guide &&
        !result.fallbackGuide &&
        (result.status === 'unavailable' ||
          result.status === 'error' ||
          result.status === 'discovery_only' ||
          isAmbiguousDiscovery)) ||
        (result.guide && (result.guide.sources.length === 0 || isAmbiguousDiscovery)))
  );
  const isSameAppSessionActive =
    Boolean(activeSessionAppName) &&
    Boolean(appName.trim()) &&
    activeSessionAppName.toLowerCase() === appName.trim().toLowerCase() &&
    Boolean(result?.researchPending || hasInspections);
  const checklistSummary = result?.researchPending
    ? computeChecklistSummary(result.researchPending.itemsToVerify)
    : null;
  const verifiedClaimSourceByKey: Record<string, string> = {};
  if (result?.researchPending) {
    for (const item of result.researchPending.itemsToVerify) {
      for (const claim of item.claims || []) {
        if (claim.status === 'fact' && claim.evidenceQuote?.trim() && claim.sourceUrl) {
          const norm = tryNormalizeSourceUrl(claim.sourceUrl);
          if (norm) verifiedClaimSourceByKey[claim.key] = norm;
        }
      }
    }
  }

  const setAppName = (val: string) => onUpdateSession((prev) => ({ ...prev, appName: val }));
  const setDocsFallbackUrl = (val: string) =>
    onUpdateSession((prev) => ({ ...prev, docsFallbackUrl: val }));

  const handleQueryInputChange = (val: string) => {
    setQueryInput(val);
    const parsed = parseResearchInput(val);
    onUpdateSession((prev) => ({
      ...prev,
      appName: parsed.appName,
      websiteUrl: parsed.websiteUrl ?? ''
    }));
    if (parsed.websiteUrl) {
      setClarifyWebsiteUrl(parsed.websiteUrl);
    }
  };

  const cancelActiveResearch = (preserveBanner = true) => {
    if (!researchAbortRef.current && !researchInFlightRef.current) return;
    researchSeqRef.current += 1;
    const controller = researchAbortRef.current;
    researchAbortRef.current = null;
    researchInFlightRef.current = false;
    setLoading(false);
    setResearchStageLabel('Researching...');
    if (controller) controller.abort();
    if (preserveBanner) {
      onUpdateSession((prev) => ({
        ...prev,
        result: {
          status: 'unavailable',
          aiConfigured: prev.result?.aiConfigured ?? true,
          errorReason: 'cancelled',
          message:
            'Live research was cancelled. You can retry anytime or continue with an official documentation URL below.',
          discovery: prev.result?.discovery ?? null,
          guide: null,
          researchPending: prev.result?.researchPending ?? null,
          fallbackGuide: prev.result?.fallbackGuide ?? null
        }
      }));
    }
  };

  const cancelActiveFallback = () => {
    if (!fallbackAbortRef.current && !fallbackInFlightRef.current) return;
    fallbackSeqRef.current += 1;
    const controller = fallbackAbortRef.current;
    fallbackAbortRef.current = null;
    fallbackInFlightRef.current = false;
    setFallbackLoading(false);
    if (controller) controller.abort();
    setFallbackError('Documentation inspection was cancelled. You can retry anytime.');
  };

  const setMode = (val: 'research' | 'docs_fallback') => {
    setError(null);
    setFallbackError(null);
    if (val === 'docs_fallback' && researchInFlightRef.current) {
      cancelActiveResearch(false);
    }
    onUpdateSession((prev) => ({ ...prev, mode: val }));
  };

  const handleClearForm = () => {
    researchSeqRef.current += 1;
    fallbackSeqRef.current += 1;
    inspectRequestSeqRef.current += 1;
    if (researchAbortRef.current) researchAbortRef.current.abort();
    if (fallbackAbortRef.current) fallbackAbortRef.current.abort();
    if (inspectAbortRef.current) inspectAbortRef.current.abort();
    researchAbortRef.current = null;
    fallbackAbortRef.current = null;
    inspectAbortRef.current = null;
    researchInFlightRef.current = false;
    fallbackInFlightRef.current = false;
    inFlightUrlRef.current = null;
    setLoading(false);
    setResearchStageLabel('Researching...');
    setFallbackLoading(false);
    setInspectingUrl(null);
    setInspectionDebug(null);
    setInspectionDebugHistory([]);
    setError(null);
    setFallbackError(null);
    setQueryInput('');
    setClarifyWebsiteUrl('');
    autoStartedRef.current = true;
    clearResearchSession();
    onUpdateSession(() => createEmptyResearchSession());
  };

  const hasFormOrSessionData = Boolean(
    queryInput ||
      appName ||
      websiteUrl ||
      docsFallbackUrl ||
      result ||
      hasInspections ||
      error ||
      fallbackError ||
      inspectionError
  );

  const continueWithOfficialDocsUrl = () => {
    setError(null);
    setFallbackError(null);
    if (researchInFlightRef.current) {
      cancelActiveResearch(false);
    }
    onUpdateSession((prev) => {
      const candidateUrl =
        prev.docsFallbackUrl.trim() ||
        prev.websiteUrl.trim() ||
        prev.result?.discovery?.sourceRelevance?.suggestedOfficialDocs?.[0]?.url ||
        prev.result?.discovery?.checkedUrl ||
        '';
      return {
        ...prev,
        mode: 'docs_fallback',
        docsFallbackUrl: candidateUrl
      };
    });
    window.setTimeout(() => {
      const el = document.getElementById('fallback-docs-url');
      el?.focus();
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 50);
  };

  const scrollToInspectionPanel = () => {
    window.setTimeout(() => {
      document.getElementById('inspection-outcome-panel')?.scrollIntoView({
        behavior: 'smooth',
        block: 'start'
      });
    }, 60);
  };

  const handleInspectUrl = async (targetUrl: string) => {
    const normalizedUrl = tryNormalizeSourceUrl(targetUrl);
    const resolvedAppName = (appName.trim() || result?.researchPending?.appName || result?.guide?.appName || '').trim();
    const clickTimeIso = new Date().toISOString();

    if (!normalizedUrl) {
      recordDebugTrace({
        requestId: null,
        requestedUrl: targetUrl,
        fetchedUrl: null,
        responseUrl: null,
        activeTabUrl: null,
        cacheStatus: 'none',
        requestedAt: clickTimeIso,
        respondedAt: clickTimeIso,
        status: 'error',
        note: 'Invalid URL rejected before fetch.'
      });
      onUpdateSession((prev) => ({
        ...prev,
        activeInspectionUrl: null,
        inspectionError: {
          url: targetUrl,
          message: 'No valid http:// or https:// documentation URL was found on this card to inspect.'
        }
      }));
      scrollToInspectionPanel();
      return;
    }

    if (!resolvedAppName) {
      recordDebugTrace({
        requestId: null,
        requestedUrl: normalizedUrl,
        fetchedUrl: null,
        responseUrl: null,
        activeTabUrl: normalizedUrl,
        cacheStatus: 'none',
        requestedAt: clickTimeIso,
        respondedAt: clickTimeIso,
        status: 'error',
        note: 'Missing application name; fetch skipped.'
      });
      onUpdateSession((prev) => ({
        ...prev,
        activeInspectionUrl: normalizedUrl,
        inspectionError: {
          url: normalizedUrl,
          message: 'Please enter an application name above before inspecting a documentation URL.'
        }
      }));
      scrollToInspectionPanel();
      return;
    }

    // Ignore duplicate double-clicks on the exact same URL while already in flight.
    if (inFlightUrlRef.current === normalizedUrl) return;

    // Abort any prior in-flight request when the user selects a different URL so stale responses never win.
    if (inspectAbortRef.current) {
      inspectAbortRef.current.abort();
    }
    const controller = new AbortController();
    inspectAbortRef.current = controller;
    inFlightUrlRef.current = normalizedUrl;
    const seq = inspectRequestSeqRef.current + 1;
    inspectRequestSeqRef.current = seq;
    const requestId = `insp-${seq}-${Date.now().toString(36)}`;
    const requestedAt = new Date().toISOString();

    // Clear the previous source from the outcome panel immediately and stay in the active research flow.
    setInspectingUrl(normalizedUrl);
    recordDebugTrace({
      requestId,
      requestedUrl: normalizedUrl,
      fetchedUrl: normalizedUrl,
      responseUrl: null,
      activeTabUrl: normalizedUrl,
      cacheStatus: 'miss',
      requestedAt,
      respondedAt: null,
      status: 'loading',
      note: 'Dispatched live POST /api/inspect-url (cache: no-store).'
    });
    onUpdateSession((prev) => {
      const nextErrors = { ...(prev.inspectionErrorsByUrl ?? {}) };
      delete nextErrors[normalizedUrl];
      return {
        ...prev,
        mode: 'research',
        activeInspectionUrl: normalizedUrl,
        inspectionError: null,
        inspectionErrorsByUrl: nextErrors
      };
    });
    setError(null);
    setFallbackError(null);
    scrollToInspectionPanel();

    try {
      const inspection = await requestInspectUrl(
        resolvedAppName,
        normalizedUrl,
        controller.signal,
        undefined,
        requestId
      );
      if (seq !== inspectRequestSeqRef.current) {
        recordDebugTrace({
          requestId,
          requestedUrl: normalizedUrl,
          fetchedUrl: inspection.fetchedUrl ?? normalizedUrl,
          responseUrl: inspection.responseUrl ?? inspection.inspectedUrl,
          activeTabUrl: activeInspectionUrl,
          cacheStatus: 'miss',
          requestedAt: inspection.requestedAt ?? requestedAt,
          respondedAt: inspection.respondedAt ?? new Date().toISOString(),
          status: 'cancelled',
          note: 'Stale response ignored because a newer selection is active.'
        });
        return;
      }

      const canonicalResultUrl = tryNormalizeSourceUrl(inspection.inspectedUrl) ?? normalizedUrl;
      const canonicalRequestedUrl = tryNormalizeSourceUrl(inspection.requestedUrl) ?? normalizedUrl;
      const canonicalFetchedUrl = tryNormalizeSourceUrl(inspection.fetchedUrl) ?? canonicalRequestedUrl;
      const canonicalResponseUrl = tryNormalizeSourceUrl(inspection.responseUrl) ?? canonicalResultUrl;
      const respondedAt = inspection.respondedAt ?? new Date().toISOString();
      const normalizedInspection = {
        ...inspection,
        requestId: inspection.requestId ?? requestId,
        requestedUrl: canonicalRequestedUrl,
        fetchedUrl: canonicalFetchedUrl,
        responseUrl: canonicalResponseUrl,
        requestedAt: inspection.requestedAt ?? requestedAt,
        respondedAt,
        inspectedUrl: canonicalResultUrl
      };

      recordDebugTrace({
        requestId: normalizedInspection.requestId,
        requestedUrl: canonicalRequestedUrl,
        fetchedUrl: canonicalFetchedUrl,
        responseUrl: canonicalResponseUrl,
        activeTabUrl: canonicalResultUrl,
        cacheStatus: 'miss',
        requestedAt: normalizedInspection.requestedAt,
        respondedAt,
        status: 'success',
        note: `Stored ${normalizedInspection.facts.length} fact(s) under ${canonicalResultUrl} and selected its tab.`
      });

      // Single pure state update keyed strictly by exact normalized source URL; preserves prior sources & checklist.
      onUpdateSession((prev) => {
        const nextInspections = normalizeInspectionsMap({
          ...prev.inspectionsByUrl,
          [canonicalResultUrl]: normalizedInspection
        });
        const nextErrors = { ...(prev.inspectionErrorsByUrl ?? {}) };
        delete nextErrors[normalizedUrl];
        delete nextErrors[canonicalResultUrl];
        const mergedPending = mergeInspectionsIntoResearchPending({
          appName: resolvedAppName,
          existing: prev.result?.researchPending,
          discovery: prev.result?.discovery,
          inspectionsByUrl: nextInspections,
          inspectedUrl: canonicalResultUrl
        });

        const existingFallback = prev.result?.fallbackGuide;
        const nextFallbackGuide = existingFallback
          ? buildFallbackGuideFromInspections({
              appName: resolvedAppName,
              submittedUrl: existingFallback.submittedUrl,
              inspectionsByUrl: nextInspections,
              discovery: prev.result?.discovery,
              documentedNavigationLinks: existingFallback.documentedNavigationLinks,
              pagesAttempted: Array.from(
                new Set([
                  ...existingFallback.pagesAttempted,
                  canonicalRequestedUrl,
                  canonicalResultUrl
                ])
              ),
              pagesFailed: existingFallback.pagesFailed.filter(
                (f) => f.url !== normalizedUrl && f.url !== canonicalResultUrl
              ),
              maxAdditionalPages: existingFallback.maxAdditionalPages
            })
          : prev.result?.fallbackGuide;

        const nextResult: LiveGenerationResponse = prev.result
          ? {
              ...prev.result,
              researchPending: mergedPending,
              fallbackGuide: nextFallbackGuide
            }
          : {
              status: 'research_pending',
              aiConfigured: false,
              message:
                'Checklist initialized from inspected official documentation URL. No instructions were fabricated.',
              discovery: null,
              guide: null,
              researchPending: mergedPending
            };

        return {
          ...prev,
          mode: 'research',
          inspectionsByUrl: nextInspections,
          inspectionErrorsByUrl: nextErrors,
          activeInspectionUrl: canonicalResultUrl,
          inspectionError: null,
          result: nextResult
        };
      });
    } catch (err) {
      if (controller.signal.aborted || seq !== inspectRequestSeqRef.current) return;
      const message =
        err instanceof Error
          ? err.message
          : 'Unable to retrieve or parse that documentation URL.';
      const respondedAt = new Date().toISOString();
      recordDebugTrace({
        requestId,
        requestedUrl: normalizedUrl,
        fetchedUrl: normalizedUrl,
        responseUrl: null,
        activeTabUrl: normalizedUrl,
        cacheStatus: 'miss',
        requestedAt,
        respondedAt,
        status: 'error',
        note: message
      });
      onUpdateSession((prev) => ({
        ...prev,
        mode: 'research',
        activeInspectionUrl: normalizedUrl,
        inspectionError: {
          url: normalizedUrl,
          message
        },
        inspectionErrorsByUrl: {
          ...(prev.inspectionErrorsByUrl ?? {}),
          [normalizedUrl]: message
        }
      }));
    } finally {
      if (seq === inspectRequestSeqRef.current) {
        inspectAbortRef.current = null;
        inFlightUrlRef.current = null;
        setInspectingUrl(null);
      }
    }
  };

  const handleSelectInspectionTab = (url: string) => {
    const normalized = tryNormalizeSourceUrl(url);
    if (inspectAbortRef.current) {
      inspectAbortRef.current.abort();
      inspectAbortRef.current = null;
    }
    inFlightUrlRef.current = null;
    inspectRequestSeqRef.current += 1;
    setInspectingUrl(null);

    const existing = normalized ? getInspectionForUrl(inspectionsByUrl, normalized) : null;
    const errMsg = normalized ? inspectionErrorsByUrl[normalized] : undefined;
    const nowIso = new Date().toISOString();
    recordDebugTrace({
      requestId: existing?.requestId ?? `tab-${inspectRequestSeqRef.current}`,
      requestedUrl: existing?.requestedUrl ?? normalized,
      fetchedUrl: existing?.fetchedUrl ?? null,
      responseUrl: existing?.responseUrl ?? existing?.inspectedUrl ?? null,
      activeTabUrl: normalized,
      cacheStatus: existing ? 'hit' : 'none',
      requestedAt: existing?.requestedAt ?? nowIso,
      respondedAt: existing?.respondedAt ?? existing?.inspectedAt ?? nowIso,
      status: existing ? 'cached' : errMsg ? 'error' : 'idle',
      note: existing
        ? 'Switched to stored inspection result for this URL (cache hit).'
        : errMsg
          ? 'Switched to failed URL state.'
          : 'Selected URL tab has no stored result yet.'
    });

    onUpdateSession((prev) => {
      const prevErrMsg = normalized ? prev.inspectionErrorsByUrl?.[normalized] : undefined;
      const prevExisting = normalized ? getInspectionForUrl(prev.inspectionsByUrl, normalized) : null;
      return {
        ...prev,
        inspectionError:
          normalized && !prevExisting && prevErrMsg
            ? { url: normalized, message: prevErrMsg }
            : null,
        activeInspectionUrl: normalized
      };
    });
  };

  const handleDismissInspectionError = (url?: string) => {
    onUpdateSession((prev) => {
      const target = tryNormalizeSourceUrl(url ?? prev.inspectionError?.url);
      const nextErrors = { ...(prev.inspectionErrorsByUrl ?? {}) };
      if (target) delete nextErrors[target];
      return {
        ...prev,
        inspectionError: null,
        inspectionErrorsByUrl: nextErrors
      };
    });
  };

  const runLiveResearch = async (override?: { appName?: string; websiteUrl?: string }) => {
    const parsedFromInput = parseResearchInput(queryInput);
    const cleanName = (override?.appName ?? parsedFromInput.appName ?? appName).trim();
    const effectiveWebsiteUrl = (
      override?.websiteUrl ??
      parsedFromInput.websiteUrl ??
      websiteUrl
    ).trim();
    if (!cleanName) return;

    // Prevent duplicate concurrent research requests.
    if (researchInFlightRef.current) return;

    // Known library applications always load locally without calling Gemini or /api/generate-guide.
    const matched = findLocalGuide(cleanName);
    if (matched) {
      onOpenLocalGuide(matched);
      return;
    }

    onUpdateSession((prev) => ({
      ...prev,
      appName: cleanName,
      websiteUrl: effectiveWebsiteUrl
    }));

    const isSameApp =
      Boolean(activeSessionAppName) &&
      activeSessionAppName.toLowerCase() === cleanName.toLowerCase();
    const submittedNormalizedUrl = tryNormalizeSourceUrl(effectiveWebsiteUrl);

    if (researchAbortRef.current) {
      researchAbortRef.current.abort();
    }
    const controller = new AbortController();
    researchAbortRef.current = controller;
    researchInFlightRef.current = true;
    const seq = researchSeqRef.current + 1;
    researchSeqRef.current = seq;

    setLoading(true);
    setResearchStageLabel('Discovering docs...');
    setError(null);
    setFallbackError(null);
    if (!isSameApp) {
      if (inspectAbortRef.current) {
        inspectAbortRef.current.abort();
        inspectAbortRef.current = null;
      }
      inFlightUrlRef.current = null;
      inspectRequestSeqRef.current += 1;
      setInspectingUrl(null);
      onUpdateSession((prev) => ({
        ...prev,
        mode: 'research',
        inspectionsByUrl: {},
        inspectionErrorsByUrl: {},
        activeInspectionUrl: null,
        inspectionError: null
      }));
    } else {
      onUpdateSession((prev) => ({
        ...prev,
        mode: 'research',
        inspectionError: null
      }));
    }

    let latestDiscovery: DiscoveryResult | null = null;
    let latestInspections: ResearchSessionState['inspectionsByUrl'] = {};

    try {
      const stage1 = await requestResearchStageDiscover(
        cleanName,
        effectiveWebsiteUrl || undefined,
        { signal: controller.signal }
      );
      if (seq !== researchSeqRef.current) return;

      if (stage1.status === 'local_match' && stage1.localGuide) {
        onOpenLocalGuide(stage1.localGuide);
        return;
      }

      latestDiscovery = stage1.discovery ?? null;

      if (stage1.status === 'unavailable') {
        onUpdateSession((prev) => {
          const nextDiscovery = latestDiscovery ?? (isSameApp ? prev.result?.discovery ?? null : null);
          const fallbackCandidate =
            prev.docsFallbackUrl.trim() ||
            effectiveWebsiteUrl ||
            nextDiscovery?.sourceRelevance?.suggestedOfficialDocs?.[0]?.url ||
            nextDiscovery?.checkedUrl ||
            '';
          return {
            ...prev,
            mode: 'research',
            docsFallbackUrl: fallbackCandidate || prev.docsFallbackUrl,
            result: {
              status: 'unavailable',
              aiConfigured: stage1.aiConfigured,
              errorReason: stage1.errorReason,
              message:
                stage1.message ??
                'Live research could not discover documentation right now. Enter the official website URL below or use a documentation URL.',
              discovery: nextDiscovery,
              guide: null,
              researchPending: isSameApp ? prev.result?.researchPending ?? null : null,
              fallbackGuide: isSameApp ? prev.result?.fallbackGuide ?? null : null
            }
          };
        });
        return;
      }

      setResearchStageLabel('Retrieving evidence...');
      const stage2 = await requestResearchStageRetrieve(
        {
          appName: cleanName,
          websiteUrl: stage1.websiteUrl ?? (effectiveWebsiteUrl || undefined),
          discovery: stage1.discovery,
          docUrlsToInspect: stage1.docUrlsToInspect,
          verifiedUrls: stage1.verifiedUrls,
          trace: stage1.trace
        },
        { signal: controller.signal }
      );
      if (seq !== researchSeqRef.current) return;

      latestDiscovery = stage2.discovery ?? latestDiscovery;
      latestInspections = normalizeInspectionsMap(stage2.inspectionsByUrl ?? {});

      setResearchStageLabel('Generating guide...');
      const res = await requestResearchStageSynthesize(
        {
          appName: cleanName,
          websiteUrl: stage2.websiteUrl ?? stage1.websiteUrl ?? (effectiveWebsiteUrl || undefined),
          discovery: latestDiscovery,
          inspectionsByUrl: latestInspections,
          setupProbe: stage2.setupProbe,
          verifiedUrls: stage2.verifiedUrls,
          trace: stage2.trace
        },
        { signal: controller.signal }
      );
      if (seq !== researchSeqRef.current) return;

      onUpdateSession((prev) => {
        const agentInspections = res.inspectionsByUrl
          ? normalizeInspectionsMap(res.inspectionsByUrl)
          : latestInspections;
        const preservedInspections = normalizeInspectionsMap({
          ...(isSameApp ? prev.inspectionsByUrl : {}),
          ...latestInspections,
          ...agentInspections
        });
        const hasPreserved = Object.keys(preservedInspections).length > 0;
        const prevActive = tryNormalizeSourceUrl(prev.activeInspectionUrl);
        const firstAgentUrl = Object.keys(agentInspections)[0] ?? null;
        // When a different documentation URL is submitted or agent inspected pages, focus the active inspection tab cleanly.
        const nextActiveUrl = firstAgentUrl
          ? firstAgentUrl
          : isSameApp
            ? submittedNormalizedUrl && submittedNormalizedUrl !== prevActive
              ? submittedNormalizedUrl
              : prevActive
            : null;
        const nextDiscovery = res.discovery ?? latestDiscovery ?? (isSameApp ? prev.result?.discovery ?? null : null);
        const nextResearchPending =
          isSameApp && (prev.result?.researchPending || hasPreserved)
            ? mergeInspectionsIntoResearchPending({
                appName: cleanName,
                existing: res.researchPending ?? prev.result?.researchPending,
                discovery: nextDiscovery,
                inspectionsByUrl: preservedInspections,
                inspectedUrl:
                  nextActiveUrl || Object.keys(preservedInspections)[0] || nextDiscovery?.checkedUrl || ''
              })
            : res.researchPending;
        const shouldPrefillFallback =
          (res.status === 'unavailable' || res.status === 'error' || res.status === 'discovery_only') &&
          !prev.docsFallbackUrl.trim();
        const fallbackCandidate =
          prev.websiteUrl.trim() ||
          nextDiscovery?.sourceRelevance?.suggestedOfficialDocs?.[0]?.url ||
          nextDiscovery?.checkedUrl ||
          '';

        return {
          ...prev,
          mode: 'research',
          docsFallbackUrl: shouldPrefillFallback && fallbackCandidate ? fallbackCandidate : prev.docsFallbackUrl,
          inspectionsByUrl: preservedInspections,
          activeInspectionUrl: nextActiveUrl,
          inspectionError:
            isSameApp && nextActiveUrl === prevActive ? prev.inspectionError : null,
          result: {
            ...res,
            discovery: nextDiscovery,
            researchPending: nextResearchPending,
            fallbackGuide: isSameApp ? prev.result?.fallbackGuide ?? null : null
          }
        };
      });
    } catch (err) {
      if (seq !== researchSeqRef.current) return;

      const classified =
        err instanceof LiveResearchRequestError
          ? {
              reason: err.reason,
              message: err.message,
              isCancelled: err.isCancelled
            }
          : classifyLiveResearchError(err);

      onUpdateSession((prev) => {
        const preservedInspections = normalizeInspectionsMap({
          ...(isSameApp ? prev.inspectionsByUrl : {}),
          ...latestInspections
        });
        const nextDiscovery = latestDiscovery ?? (isSameApp ? prev.result?.discovery ?? null : null);
        const fallbackCandidate =
          prev.docsFallbackUrl.trim() ||
          prev.websiteUrl.trim() ||
          nextDiscovery?.sourceRelevance?.suggestedOfficialDocs?.[0]?.url ||
          nextDiscovery?.checkedUrl ||
          '';
        return {
          ...prev,
          mode: 'research',
          docsFallbackUrl: fallbackCandidate || prev.docsFallbackUrl,
          inspectionsByUrl: preservedInspections,
          activeInspectionUrl:
            Object.keys(preservedInspections)[0] ?? prev.activeInspectionUrl,
          result: {
            status: nextDiscovery ? 'discovery_only' : 'unavailable',
            aiConfigured: prev.result?.aiConfigured ?? true,
            errorReason: classified.reason,
            message: classified.message,
            discovery: nextDiscovery,
            guide: null,
            researchPending: isSameApp ? prev.result?.researchPending ?? null : null,
            fallbackGuide: isSameApp ? prev.result?.fallbackGuide ?? null : null,
            ...(Object.keys(preservedInspections).length > 0
              ? { inspectionsByUrl: preservedInspections }
              : {})
          }
        };
      });
    } finally {
      if (seq === researchSeqRef.current) {
        researchAbortRef.current = null;
        researchInFlightRef.current = false;
        setLoading(false);
        setResearchStageLabel('Researching...');
      }
    }
  };

  const handleResearchSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await runLiveResearch();
  };

  const handleClarifyWebsiteSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = clarifyWebsiteUrl.trim();
    if (!trimmed) return;
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const normalized = tryNormalizeSourceUrl(candidate);
    if (!normalized) {
      setError('Please enter a valid public http:// or https:// website URL.');
      return;
    }
    const resolvedApp = appName.trim() || deriveAppNameFromUrl(normalized);
    setClarifyWebsiteUrl(normalized);
    await runLiveResearch({ appName: resolvedApp, websiteUrl: normalized });
  };

  useEffect(() => {
    if (autoStartedRef.current) return;
    const rawInitial = (session.websiteUrl || session.appName).trim();
    if (!rawInitial || session.result || session.mode !== 'research' || hasInspections) return;
    if (findLocalGuide(rawInitial)) return;
    autoStartedRef.current = true;
    const parsed = parseResearchInput(rawInitial);
    void runLiveResearch({ appName: parsed.appName, websiteUrl: parsed.websiteUrl });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runDocsFallback = async (targetUrl: string) => {
    const cleanName = appName.trim();
    const cleanDocs = targetUrl.trim();
    if (!cleanName || !cleanDocs) {
      setFallbackError('Please provide both an application name and a valid public documentation URL.');
      return;
    }

    const matched = findLocalGuide(cleanName);
    if (matched) {
      onOpenLocalGuide(matched);
      return;
    }

    const isSameApp =
      Boolean(activeSessionAppName) &&
      activeSessionAppName.toLowerCase() === cleanName.toLowerCase();
    const normalizedDocs = tryNormalizeSourceUrl(cleanDocs);

    // When a fallback guide already exists for this app, submitting another URL inspects that page
    // directly and deterministically updates the fallback guide without re-running discovery.
    if (isSameApp && result?.fallbackGuide) {
      setDocsFallbackUrl(cleanDocs);
      await handleInspectUrl(cleanDocs);
      return;
    }

    if (fallbackInFlightRef.current) return;

    if (fallbackAbortRef.current) {
      fallbackAbortRef.current.abort();
    }
    const controller = new AbortController();
    fallbackAbortRef.current = controller;
    fallbackInFlightRef.current = true;
    const seq = fallbackSeqRef.current + 1;
    fallbackSeqRef.current = seq;

    setDocsFallbackUrl(cleanDocs);
    setFallbackLoading(true);
    setFallbackError(null);
    setError(null);
    if (!isSameApp) {
      if (inspectAbortRef.current) {
        inspectAbortRef.current.abort();
        inspectAbortRef.current = null;
      }
      inFlightUrlRef.current = null;
      inspectRequestSeqRef.current += 1;
      setInspectingUrl(null);
      onUpdateSession((prev) => ({
        ...prev,
        inspectionsByUrl: {},
        inspectionErrorsByUrl: {},
        activeInspectionUrl: null,
        inspectionError: null
      }));
    }
    try {
      const res = await requestFallbackGuide(cleanName, cleanDocs, {
        signal: controller.signal
      });
      if (seq !== fallbackSeqRef.current) return;

      const {
        inspectionsByUrl: fetchedInspections = {},
        inspectionErrorsByUrl: fetchedErrors = {},
        ...resultPayload
      } = res;

      onUpdateSession((prev) => {
        const mergedInspections = normalizeInspectionsMap({
          ...(isSameApp ? prev.inspectionsByUrl : {}),
          ...fetchedInspections
        });
        const mergedErrors = {
          ...(isSameApp ? prev.inspectionErrorsByUrl ?? {} : {}),
          ...fetchedErrors
        };
        for (const okUrl of Object.keys(mergedInspections)) {
          delete mergedErrors[okUrl];
        }
        const primaryInspectedEntry =
          getInspectionForUrl(mergedInspections, normalizedDocs) ||
          Object.values(mergedInspections)[0] ||
          null;
        const nextActiveUrl = primaryInspectedEntry?.inspectedUrl ?? normalizedDocs;
        const nextDiscovery = resultPayload.discovery ?? (isSameApp ? prev.result?.discovery ?? null : null);
        const nextResearchPending =
          resultPayload.researchPending && Object.keys(mergedInspections).length > 0
            ? {
                ...resultPayload.researchPending,
                itemsToVerify: applyEvidenceToChecklist(
                  resultPayload.researchPending.itemsToVerify,
                  mergedInspections
                )
              }
            : resultPayload.researchPending;
        const nextFallbackGuide = buildFallbackGuideFromInspections({
          appName: cleanName,
          submittedUrl: cleanDocs,
          inspectionsByUrl: mergedInspections,
          discovery: nextDiscovery,
          documentedNavigationLinks: resultPayload.fallbackGuide?.documentedNavigationLinks,
          pagesAttempted: resultPayload.fallbackGuide?.pagesAttempted,
          pagesFailed: resultPayload.fallbackGuide?.pagesFailed,
          generatedAt: resultPayload.fallbackGuide?.generatedAt,
          maxAdditionalPages: resultPayload.fallbackGuide?.maxAdditionalPages
        });

        return {
          ...prev,
          mode: 'research',
          docsFallbackUrl: cleanDocs,
          inspectionsByUrl: mergedInspections,
          inspectionErrorsByUrl: mergedErrors,
          activeInspectionUrl: nextActiveUrl,
          inspectionError:
            nextActiveUrl && !primaryInspectedEntry && mergedErrors[nextActiveUrl]
              ? { url: nextActiveUrl, message: mergedErrors[nextActiveUrl] }
              : null,
          result: {
            ...resultPayload,
            discovery: nextDiscovery,
            researchPending: nextResearchPending,
            fallbackGuide: nextFallbackGuide
          }
        };
      });
    } catch (err) {
      if (seq !== fallbackSeqRef.current) return;
      setFallbackError(
        err instanceof Error
          ? err.message
          : 'Please enter a valid public http:// or https:// documentation URL.'
      );
    } finally {
      if (seq === fallbackSeqRef.current) {
        fallbackAbortRef.current = null;
        fallbackInFlightRef.current = false;
        setFallbackLoading(false);
      }
    }
  };

  const handleDocsFallbackSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await runDocsFallback(docsFallbackUrl);
  };

  return (
    <div className="min-w-0 space-y-8">
      <div>
        <button
          type="button"
          onClick={onBack}
          className="mb-6 inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 cursor-pointer"
        >
          <ChevronLeft size={16} aria-hidden="true" />
          Back to local library
        </button>

        <div className="max-w-3xl">
          <h1 className="mb-2 text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
            Navigate OAuth with AI
          </h1>
          <p className="text-sm sm:text-base leading-relaxed text-slate-600">
            Discover what it takes to integrate any application. Our AI agent investigates official
            documentation, explores setup requirements, identifies approval timelines and blockers,
            and creates an actionable onboarding guide.
          </p>
        </div>
      </div>

      <div className="min-w-0 rounded-xl border border-slate-200 bg-white p-4 sm:p-6 space-y-4">
        {mode === 'research' ? (
          <form onSubmit={handleResearchSubmit} className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="app-query-input"
                  className="mb-1.5 block text-xs font-medium text-slate-700"
                >
                  Which application do you want to integrate?
                </label>
                <input
                  id="app-query-input"
                  value={queryInput}
                  onChange={(e) => handleQueryInputChange(e.target.value)}
                  placeholder="e.g. Notion, Dropbox or website URL"
                  required
                  maxLength={500}
                  className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={loading || !queryInput.trim()}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {loading ? (
                    <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                  ) : localMatch ? (
                    <BookOpen size={15} aria-hidden="true" />
                  ) : (
                    <Search size={15} aria-hidden="true" />
                  )}
                  {loading
                    ? researchStageLabel
                    : localMatch
                      ? `Open ${localMatch.name} guide`
                      : 'Research & Generate Guide'}
                </button>
                {loading && (
                  <button
                    type="button"
                    onClick={() => cancelActiveResearch(true)}
                    className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 cursor-pointer"
                    aria-label="Cancel live research"
                  >
                    <X size={14} aria-hidden="true" />
                    Cancel
                  </button>
                )}
                {hasFormOrSessionData && !loading && (
                  <button
                    type="button"
                    onClick={handleClearForm}
                    className="inline-flex h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 cursor-pointer whitespace-nowrap"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {localMatch ? (
              <p className="text-xs text-emerald-700">
                {localMatch.name} is available in the local library and opens immediately without
                calling any external AI API.
              </p>
            ) : (
              <p className="text-xs text-slate-500">
                Know where to start, how long it could take, and what requires your involvement.
              </p>
            )}
          </form>
        ) : (
          <form onSubmit={handleDocsFallbackSubmit} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_1fr_auto] md:items-end">
              <div>
                <label
                  htmlFor="fallback-app-name"
                  className="mb-1.5 block text-xs font-medium text-slate-700"
                >
                  Application name
                </label>
                <input
                  id="fallback-app-name"
                  value={appName}
                  onChange={(e) => setAppName(e.target.value)}
                  placeholder="Enter application name"
                  required
                  maxLength={120}
                  className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              </div>

              <div>
                <label
                  htmlFor="fallback-docs-url"
                  className="mb-1.5 block text-xs font-medium text-slate-700"
                >
                  Official documentation URL
                </label>
                <input
                  id="fallback-docs-url"
                  type="url"
                  value={docsFallbackUrl}
                  onChange={(e) => setDocsFallbackUrl(e.target.value)}
                  placeholder="https://example.com"
                  required
                  maxLength={500}
                  className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={
                    fallbackLoading ||
                    (isSameAppSessionActive &&
                      Boolean(result?.fallbackGuide) &&
                      Boolean(inspectingUrl && inspectingUrl === tryNormalizeSourceUrl(docsFallbackUrl))) ||
                    !appName.trim() ||
                    !docsFallbackUrl.trim()
                  }
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {fallbackLoading ||
                  (isSameAppSessionActive &&
                    Boolean(result?.fallbackGuide) &&
                    Boolean(inspectingUrl && inspectingUrl === tryNormalizeSourceUrl(docsFallbackUrl))) ? (
                    <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <BookOpen size={15} aria-hidden="true" />
                  )}
                  {isSameAppSessionActive && result?.fallbackGuide
                    ? inspectingUrl && inspectingUrl === tryNormalizeSourceUrl(docsFallbackUrl)
                      ? 'Inspecting...'
                      : 'Inspect URL'
                    : fallbackLoading
                      ? 'Inspecting docs...'
                      : 'Build Fallback Guide'}
                </button>
                {fallbackLoading && (
                  <button
                    type="button"
                    onClick={cancelActiveFallback}
                    className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 cursor-pointer"
                    aria-label="Cancel documentation inspection"
                  >
                    <X size={14} aria-hidden="true" />
                    Cancel
                  </button>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <p>
                {isSameAppSessionActive && result?.fallbackGuide
                  ? `An evidence-based fallback guide for ${activeSessionAppName} is active—submitting another URL inspects that page and updates your guide deterministically.`
                  : 'Automatically inspects the supplied URL plus up to 5 additional relevant official docs pages and builds a deterministic evidence-based fallback guide without Gemini API calls.'}
              </p>
              <button
                type="button"
                onClick={() => setMode('research')}
                className="font-medium text-indigo-700 hover:underline cursor-pointer whitespace-nowrap"
              >
                Back to live research
              </button>
            </div>
          </form>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-800"
        >
          <AlertCircle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {fallbackError && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-800"
        >
          <AlertCircle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{fallbackError}</span>
        </div>
      )}

      {!result && (
        <InspectionOutcomePanel
          appName={appName.trim() || 'Integration'}
          activeUrl={activeInspectionUrl}
          inspectingUrl={inspectingUrl}
          inspectionError={inspectionError}
          inspectionErrorsByUrl={inspectionErrorsByUrl}
          inspectionsByUrl={inspectionsByUrl}
          checklistSummary={checklistSummary}
          verifiedClaimSourceByKey={verifiedClaimSourceByKey}
          debugInfo={inspectionDebug}
          debugHistory={inspectionDebugHistory}
          onSelectUrl={handleSelectInspectionTab}
          onRetryInspect={(url) => handleInspectUrl(url)}
          onDismissError={handleDismissInspectionError}
        />
      )}

      {result && (
        <div className="space-y-6">
          <div
            role={result.status === 'unavailable' || result.status === 'error' ? 'alert' : 'status'}
            className={`flex items-start gap-3 rounded-xl border px-5 py-4 text-sm ${
              result.status === 'success'
                ? 'border-indigo-200 bg-indigo-50/70 text-indigo-950'
                : result.status === 'research_pending'
                  ? 'border-slate-200 bg-white text-slate-900'
                  : 'border-amber-200 bg-amber-50/80 text-amber-950'
            }`}
          >
            {result.errorReason === 'quota_exceeded' || result.errorReason === 'timeout' || result.errorReason === 'network_error' ? (
              <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            ) : (
              <Info size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1">
              <p className="font-semibold">
                {result.status === 'success' && 'Live grounded research complete'}
                {result.status === 'discovery_only' &&
                  'Live research unavailable — showing HTTP discovery results (not yet verified)'}
                {result.status === 'research_pending' &&
                  (result.fallbackGuide
                    ? 'Evidence-based fallback guide ready (no AI calls)'
                    : 'Research Pending — manual review required')}
                {(result.status === 'unavailable' || result.status === 'error') &&
                  (result.errorReason === 'quota_exceeded'
                    ? 'Gemini API usage limit reached'
                    : result.errorReason === 'timeout'
                      ? 'Live research timed out'
                      : result.errorReason === 'network_error'
                        ? 'Network error during live research'
                        : result.errorReason === 'cancelled'
                          ? 'Live research cancelled'
                          : 'Live research is temporarily unavailable')}
              </p>
              <p className="mt-0.5 leading-relaxed opacity-90">{result.message}</p>

              {(result.status === 'unavailable' ||
                result.status === 'error' ||
                result.status === 'discovery_only') &&
                !localMatch && (() => {
                  const candidateFallbackUrl =
                    docsFallbackUrl.trim() ||
                    websiteUrl.trim() ||
                    result.discovery?.sourceRelevance?.suggestedOfficialDocs?.[0]?.url ||
                    result.discovery?.checkedUrl ||
                    '';
                  const validFallbackUrl = candidateFallbackUrl ? safeExternalHref(candidateFallbackUrl) : null;
                  return (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={loading || !appName.trim()}
                      onClick={() => void runLiveResearch()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                    >
                      {loading ? (
                        <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <RotateCcw size={13} aria-hidden="true" />
                      )}
                      Retry live research
                    </button>
                    {validFallbackUrl && (
                      <button
                        type="button"
                        disabled={fallbackLoading || !appName.trim()}
                        onClick={() => void runDocsFallback(validFallbackUrl)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-white px-3.5 py-2 text-xs font-semibold text-indigo-900 transition-colors hover:bg-indigo-50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                      >
                        {fallbackLoading ? (
                          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                        ) : (
                          <BookOpen size={13} aria-hidden="true" />
                        )}
                        {fallbackLoading ? 'Building fallback guide...' : 'Build deterministic fallback guide'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={continueWithOfficialDocsUrl}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-3.5 py-2 text-xs font-semibold text-amber-950 transition-colors hover:bg-amber-50 cursor-pointer whitespace-nowrap"
                    >
                      <BookOpen size={13} aria-hidden="true" />
                      Continue with official docs URL
                    </button>
                  </div>
                  );
                })()}
            </div>
          </div>

          {/* Actionable Live Researched OAuth Guide — displayed IMMEDIATELY above research audits */}
          {result.guide && (() => {
            const liveStartHere = buildStartHereForLiveGuide(
              result.guide,
              result.discovery,
              inspectionsByUrl
            );
            const liveMarkdown = formatLiveGuideMarkdown(
              result.guide,
              result.discovery,
              liveStartHere
            );
            return (
              <div className="space-y-6">
                <section className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-8 space-y-6">
                  <div className="flex flex-col gap-3 border-b border-slate-100 pb-4 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center rounded border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-800">
                          {result.guide.researchMode ?? 'Live AI Agent'}
                        </span>
                        <EpistemicBadge status={result.guide.estimatedEffort.status} />
                      </div>
                      <h2 className="text-xl font-semibold text-slate-900 break-words">
                        {result.guide.appName} — Live Researched OAuth Guide
                      </h2>
                      <p className="mt-0.5 text-xs text-slate-500">
                        Actionable integration guide first. Engineering effort is separated from external provider approval wait times.
                      </p>
                    </div>
                    <GuideExportButtons
                      markdown={liveMarkdown}
                      filename={`${slugifyAppName(result.guide.appName)}-oauth-guide.md`}
                    />
                  </div>

                  {/* Start Here prominently at the top */}
                  <StartHereSection startHere={liveStartHere} />

                  {/* Prominent key metrics: difficulty, engineering effort, and approval waiting time */}
                  <div className="space-y-3 border-t border-slate-100 pt-5">
                    <h3 className="text-base font-semibold text-slate-900">
                      Estimated Effort &amp; Difficulty
                    </h3>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-1">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                          Difficulty &amp; Reasoning
                        </p>
                        <p className="text-base font-semibold text-slate-900">
                          Difficulty: {result.guide.estimatedEffort.difficulty}
                        </p>
                        {result.guide.estimatedEffort.reasoning && (
                          <p className="text-xs leading-relaxed text-slate-600 break-words">
                            {result.guide.estimatedEffort.reasoning}
                          </p>
                        )}
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-1">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                          Estimated Engineering Effort
                        </p>
                        <p className="text-sm font-medium leading-snug text-slate-900 break-words">
                          {result.guide.estimatedEffort.summary}
                        </p>
                      </div>
                      <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-1">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                          External Approval Waiting Time (Separate)
                        </p>
                        <p className="text-sm font-medium leading-snug text-slate-900 break-words">
                          {result.guide.estimatedEffort.approvalWaitTime ||
                            'Unknown — no published provider review timeline confirmed.'}
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Recommended Setup Instructions near the top with supporting citations */}
                  <div className="space-y-3 border-t border-slate-100 pt-5">
                    <h3 className="text-base font-semibold text-slate-900">
                      OAuth Configuration Steps
                    </h3>
                    <ol className="divide-y divide-slate-100">
                      {result.guide.oauthConfigurationSteps.map((s) => (
                        <li key={s.step} className="py-3.5 first:pt-0 last:pb-0">
                          <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                            <h4 className="text-sm font-semibold text-slate-900 tabular-nums">
                              Step {s.step}. {s.title}
                            </h4>
                            <EpistemicBadge status={s.status} />
                          </div>
                          <p className="break-words text-sm leading-relaxed text-slate-600">{s.instruction}</p>
                          {s.sourceUrl && safeExternalHref(s.sourceUrl) && (
                            <div className="mt-1.5 flex items-center gap-1.5 text-xs text-slate-500">
                              <span className="font-medium text-slate-600">Source:</span>
                              <a
                                href={safeExternalHref(s.sourceUrl)!}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-indigo-600 hover:underline"
                              >
                                <span className="max-w-[280px] truncate sm:max-w-md">{s.sourceUrl}</span>
                                <ExternalLink size={11} className="shrink-0 text-slate-400" aria-hidden="true" />
                              </a>
                            </div>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>

                  {/* Scopes with inline citations */}
                  <div className="space-y-3 border-t border-slate-100 pt-5">
                    <h3 className="text-base font-semibold text-slate-900">
                      Scopes (Mandatory vs. Available)
                    </h3>
                    {result.guide.requiredScopes.length > 0 ? (
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-left text-sm">
                          <thead>
                            <tr className="border-b border-slate-200 text-xs font-semibold text-slate-500">
                              <th className="py-2.5 pr-4">Scope</th>
                              <th className="py-2.5 pr-4">Category</th>
                              <th className="py-2.5 pr-4">Requirement</th>
                              <th className="py-2.5 pr-4">Purpose</th>
                              <th className="py-2.5">Evidence</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {result.guide.requiredScopes.map((sc, idx) => (
                              <tr key={idx} className="align-top">
                                <td className="py-3 pr-4">
                                  <code className="break-all rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-800">
                                    {sc.scope}
                                  </code>
                                </td>
                                <td className="py-3 pr-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                                  {sc.scopeCategory === 'api_capability' ? (
                                    <span className="inline-block rounded border border-purple-200 bg-purple-50 px-2 py-0.5 text-purple-700">
                                      API Capability
                                    </span>
                                  ) : sc.scopeCategory === 'example_identifier' ? (
                                    <span className="inline-block rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-amber-700">
                                      Example Identifier
                                    </span>
                                  ) : (
                                    <span className="inline-block rounded border border-blue-200 bg-blue-50 px-2 py-0.5 text-blue-700">
                                      OAuth Scope
                                    </span>
                                  )}
                                </td>
                                <td className="py-3 pr-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                                  {sc.requirementType === 'mandatory'
                                    ? 'Mandatory'
                                    : sc.requirementType === 'example'
                                      ? 'Example only'
                                      : sc.requirementType === 'unverified'
                                        ? 'Unverified'
                                        : 'Available'}
                                </td>
                                <td className="py-3 pr-4 text-slate-700 leading-relaxed">
                                  <div>{sc.purpose}</div>
                                  {sc.sourceUrl && safeExternalHref(sc.sourceUrl) && (
                                    <div className="mt-1 flex items-center gap-1 text-xs text-slate-500">
                                      <span className="font-medium text-slate-600">Source:</span>
                                      <a
                                        href={safeExternalHref(sc.sourceUrl)!}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="max-w-[220px] truncate text-indigo-600 hover:underline"
                                      >
                                        {sc.sourceUrl}
                                      </a>
                                    </div>
                                  )}
                                </td>
                                <td className="py-3">
                                  <EpistemicBadge status={sc.status} />
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="text-sm text-slate-600">
                        No specific scopes could be confirmed from retrieved documentation.
                      </p>
                    )}
                  </div>

                  {/* Approval requirements with inline citations */}
                  <div className="space-y-3 border-t border-slate-100 pt-5">
                    <h3 className="text-base font-semibold text-slate-900">
                      Approval Requirements (Registration, Production, Marketplace &amp; Admin Consent)
                    </h3>
                    {result.guide.approvalRequirements.length > 0 ? (
                      <ul className="divide-y divide-slate-100">
                        {result.guide.approvalRequirements.map((a, idx) => (
                          <li key={idx} className="py-3.5 first:pt-0 last:pb-0">
                            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                              <h4 className="text-sm font-semibold text-slate-900">{a.requirement}</h4>
                              <EpistemicBadge status={a.status} />
                            </div>
                            <p className="break-words text-sm leading-relaxed text-slate-600">{a.detail}</p>
                            {a.sourceUrl && safeExternalHref(a.sourceUrl) && (
                              <div className="mt-1.5 flex items-center gap-1.5 text-xs text-slate-500">
                                <span className="font-medium text-slate-600">Source:</span>
                                <a
                                  href={safeExternalHref(a.sourceUrl)!}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-indigo-600 hover:underline"
                                >
                                  <span className="max-w-[280px] truncate sm:max-w-md">{a.sourceUrl}</span>
                                  <ExternalLink size={11} className="shrink-0 text-slate-400" aria-hidden="true" />
                                </a>
                              </div>
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-slate-600">
                        No specific approval gates were confirmed from retrieved documentation.
                      </p>
                    )}
                  </div>

                  {result.guide.blockers && result.guide.blockers.length > 0 && (
                    <div className="space-y-2 border-t border-slate-100 pt-5">
                      <h3 className="text-base font-semibold text-slate-900">
                        Major Requirements &amp; Blockers
                      </h3>
                      <ul className="list-disc space-y-1.5 pl-4 text-sm leading-relaxed text-slate-700">
                        {result.guide.blockers.map((b, idx) => (
                          <li key={idx} className="break-words">{b}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {((result.guide.agentAccomplishments && result.guide.agentAccomplishments.length > 0) ||
                    (result.guide.manualDeveloperActions && result.guide.manualDeveloperActions.length > 0)) && (
                    <div className="grid grid-cols-1 gap-4 border-t border-slate-100 pt-5 sm:grid-cols-2">
                      <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-4 space-y-2">
                        <h3 className="text-xs font-semibold text-emerald-950">
                          What the Agent Investigated &amp; Verified
                        </h3>
                        <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-slate-700">
                          {(result.guide.agentAccomplishments ?? []).map((item, idx) => (
                            <li key={idx} className="break-words">{item}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-lg border border-amber-200 bg-amber-50/40 p-4 space-y-2">
                        <h3 className="text-xs font-semibold text-amber-950">
                          Manual Developer Actions Required
                        </h3>
                        <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-slate-700">
                          {(result.guide.manualDeveloperActions ?? []).map((item, idx) => (
                            <li key={idx} className="break-words">{item}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}

                  <div className="space-y-2 border-t border-slate-100 pt-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-base font-semibold text-slate-900">
                        Uncertainties &amp; Missing Information
                      </h3>
                      <EpistemicBadge status="unverified" />
                    </div>
                    {result.guide.uncertainties.length > 0 ? (
                      <ul className="list-disc space-y-1.5 pl-4 text-sm leading-relaxed text-slate-600">
                        {result.guide.uncertainties.map((u, idx) => (
                          <li key={idx}>{u}</li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-slate-600">
                        No explicit gaps flagged. Always confirm edge cases in the vendor&apos;s
                        developer portal before shipping.
                      </p>
                    )}
                  </div>

                  <div className="space-y-3 border-t border-slate-100 pt-5">
                    <h3 className="text-base font-semibold text-slate-900">Sources &amp; Links</h3>
                    {result.guide.sources.length > 0 ? (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        {result.guide.sources.map((src) => {
                          const href = safeExternalHref(src.url);
                          if (!href) return null;
                          return (
                            <a
                              key={src.url}
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="group flex items-center justify-between gap-3 rounded-lg border border-slate-200 px-4 py-3 transition-colors hover:border-indigo-400 hover:bg-indigo-50/30"
                            >
                              <div className="min-w-0">
                                <span className="block text-xs text-slate-500">{src.origin}</span>
                                <span className="block truncate text-sm font-medium text-slate-900 group-hover:text-indigo-700">
                                  {src.title}
                                </span>
                              </div>
                              <ExternalLink size={14} className="shrink-0 text-slate-400" aria-hidden="true" />
                            </a>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-sm text-rose-700">
                        No verifiable URLs were returned for this query.
                      </p>
                    )}
                  </div>
                </section>
              </div>
            );
          })()}

          {/* Conditional official website URL prompt — shown ONLY when automatic discovery failed or identity is ambiguous */}
          {needsOfficialWebsiteUrl && (
            <section className="min-w-0 overflow-hidden rounded-xl border border-amber-200 bg-amber-50/50 p-4 sm:p-6">
              <h2 className="mb-1 text-base font-semibold text-slate-900">
                Help confirm the official website for {appName.trim() || 'this app'}
              </h2>
              <p className="mb-3 text-sm text-slate-700">
                Automatic discovery could not confidently verify official documentation for this
                application. Add its official website URL to re-run live research.
              </p>
              <form
                onSubmit={handleClarifyWebsiteSubmit}
                className="flex flex-col gap-3 sm:flex-row sm:items-center"
              >
                <input
                  id="official-website-retry-input"
                  type="text"
                  value={clarifyWebsiteUrl}
                  onChange={(e) => setClarifyWebsiteUrl(e.target.value)}
                  placeholder="https://example.com"
                  required
                  maxLength={500}
                  aria-label="Official website URL"
                  className="h-11 flex-1 rounded-lg border border-amber-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
                <button
                  type="submit"
                  disabled={loading || !clarifyWebsiteUrl.trim()}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {loading ? (
                    <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Search size={15} aria-hidden="true" />
                  )}
                  {loading ? researchStageLabel : 'Re-run live research'}
                </button>
              </form>
              {!hasInspections && !hasSuggestedOAuthDocs && !inspectingUrl && (
                <div className="mt-3 pt-3 border-t border-amber-200/80 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                  <span>Prefer to skip AI research and inspect a specific documentation page?</span>
                  <button
                    type="button"
                    onClick={continueWithOfficialDocsUrl}
                    className="font-semibold text-indigo-700 hover:underline cursor-pointer"
                  >
                    Use official docs URL instead
                  </button>
                </div>
              )}
            </section>
          )}

          {/* Evidence-based fallback guide rendered ABOVE technical inspection results */}
          {result.fallbackGuide && (
            <FallbackGuideView
              guide={result.fallbackGuide}
              onSelectSource={(url) => {
                handleSelectInspectionTab(url);
                scrollToInspectionPanel();
              }}
            />
          )}

          {/* Detailed research audit & evidence — collapsed by default below actionable guide */}
          {(() => {
            const auditSections = (
              <>
          {result.discovery && (
            <section className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-8">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-semibold text-slate-900">
                  HTTP Discovery Check
                </h2>
                <DiscoveryStatusBadge discovery={result.discovery} />
              </div>

              <p className="mb-3 text-sm leading-relaxed text-slate-600">
                URL retrieval only confirms that this host responded or exposed links—it does{' '}
                <strong className="font-medium text-slate-800">not</strong> verify OAuth support,
                scopes, redirect rules, or review requirements.
              </p>

              <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                <span className="font-mono break-all">
                  Retrieved URL: {result.discovery.checkedUrl}
                </span>
                {typeof result.discovery.retrievedStatus === 'number' && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="tabular-nums">HTTP {result.discovery.retrievedStatus}</span>
                  </>
                )}
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="tabular-nums font-medium text-slate-700">
                  {result.discovery.discoveredLinks.length}{' '}
                  {result.discovery.discoveredLinks.length === 1 ? 'link' : 'links'} extracted · 0
                  facts verified by HTTP discovery
                </span>
              </div>

              {result.discovery.sourceRelevance && (() => {
                const rel: SourceRelevanceAssessment = result.discovery.sourceRelevance;
                const boxClass =
                  rel.level === 'low'
                    ? 'border-amber-300 bg-amber-50/70'
                    : rel.level === 'high'
                      ? 'border-sky-200 bg-sky-50/50'
                      : 'border-slate-200 bg-slate-50/70';
                const labelClass =
                  rel.level === 'low'
                    ? 'text-amber-800'
                    : rel.level === 'high'
                      ? 'text-sky-800'
                      : 'text-slate-700';

                return (
                  <div className={`mb-6 rounded-lg border p-4 ${boxClass}`}>
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                      <span className={`inline-flex items-center gap-1.5 text-xs font-semibold ${labelClass}`}>
                        {rel.level === 'low' && <AlertTriangle size={13} aria-hidden="true" />}
                        {rel.label}
                      </span>
                      <span className="text-xs font-medium text-slate-700">
                        Page type: <strong className="text-slate-900">{rel.categoryLabel}</strong>
                      </span>
                    </div>

                    {rel.pageTitle && (
                      <p className="mb-1 text-xs text-slate-600">
                        Page title: <span className="font-medium text-slate-800">{rel.pageTitle}</span>
                      </p>
                    )}

                    <p className="text-sm leading-relaxed text-slate-700">{rel.explanation}</p>

                    {rel.relevantHeadings && rel.relevantHeadings.length > 0 && (
                      <p className="mt-2 text-xs text-slate-600">
                        OAuth sections detected on page:{' '}
                        <span className="font-medium text-slate-800">
                          {rel.relevantHeadings.join(' · ')}
                        </span>
                      </p>
                    )}

                    {rel.matchedSignals.length > 0 && (
                      <p className="mt-2 text-xs text-slate-600">
                        Protocol terms detected on page:{' '}
                        <span className="font-medium text-slate-800">
                          {rel.matchedSignals.join(', ')}
                        </span>
                        .
                      </p>
                    )}

                    {rel.suggestedOfficialDocs.length > 0 && (
                      <div className="mt-4 border-t border-slate-200/80 pt-3">
                        <h3 className="mb-2 text-xs font-semibold text-slate-800">
                          Suggested developer &amp; OAuth resources (ranked by OAuth specificity)
                        </h3>
                        <div className="space-y-2">
                          {rel.suggestedOfficialDocs.map((doc) => {
                            const href = safeExternalHref(doc.url);
                            if (!href) return null;
                            const domain = getProviderDomain(href);
                            const kindClass =
                              doc.kind === 'oauth_docs'
                                ? 'text-indigo-700'
                                : doc.kind === 'oauth_example_repo'
                                  ? 'text-slate-800'
                                  : doc.kind === 'oauth_overview'
                                    ? 'text-amber-800'
                                    : 'text-slate-500';
                            return (
                              <div
                                key={doc.url}
                                className="flex flex-col gap-2 rounded-md border border-slate-200 bg-white p-3 sm:flex-row sm:items-start sm:justify-between"
                              >
                                <div className="min-w-0 space-y-1">
                                  {doc.kindLabel && (
                                    <p className={`inline-flex items-center gap-1 text-[11px] font-semibold ${kindClass}`}>
                                      {doc.kind === 'oauth_docs' && <BookOpen size={11} aria-hidden="true" />}
                                      {doc.kind === 'oauth_example_repo' && <Code2 size={11} aria-hidden="true" />}
                                      {doc.kind === 'oauth_overview' && <Info size={11} aria-hidden="true" />}
                                      {(!doc.kind || doc.kind === 'general_api_docs') && <FileText size={11} aria-hidden="true" />}
                                      <span>{doc.kindLabel}</span>
                                    </p>
                                  )}
                                  <p className="text-xs font-semibold text-slate-900">
                                    {doc.title}{' '}
                                    <span className="font-normal text-slate-500">· {domain}</span>
                                  </p>
                                  <a
                                    href={href}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex max-w-full items-start gap-1 break-all font-mono text-[11px] text-indigo-700 hover:underline"
                                  >
                                    <span>{href}</span>
                                    <ExternalLink size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                                  </a>
                                  {doc.discoveredVia && (
                                    <p className="text-[11px] text-slate-500">
                                      <span className="font-medium text-slate-700">Found via:</span>{' '}
                                      {doc.discoveredVia}
                                    </p>
                                  )}
                                  <p className="text-xs text-slate-600">{doc.reason}</p>
                                  {doc.coveredTopics && doc.coveredTopics.length > 0 && (
                                    <p className="text-[11px] text-slate-600">
                                      <span className="font-medium text-slate-700">OAuth topics covered:</span>{' '}
                                      {doc.coveredTopics.join(' · ')}
                                    </p>
                                  )}
                                  {doc.unverifiedNote && (
                                    <p className="text-[11px] text-amber-800">
                                      <span className="font-medium">Still unverified:</span>{' '}
                                      {doc.unverifiedNote}
                                    </p>
                                  )}
                                </div>
                                {(() => {
                                  const normalizedHref = normalizeSourceUrl(href);
                                  const isThisInspecting = inspectingUrl === normalizedHref;
                                  const inspected = getInspectionForUrl(inspectionsByUrl, normalizedHref);
                                  const cardError = inspectionErrorsByUrl[normalizedHref];
                                  return (
                                    <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end sm:self-center">
                                      <button
                                        type="button"
                                        disabled={isThisInspecting}
                                        onClick={(e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          void handleInspectUrl(normalizedHref);
                                        }}
                                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-60 cursor-pointer whitespace-nowrap ${
                                          inspected
                                            ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                                            : cardError
                                              ? 'border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100'
                                              : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                                        }`}
                                      >
                                        {isThisInspecting ? (
                                          <>
                                            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                                            Inspecting…
                                          </>
                                        ) : inspected ? (
                                          <>
                                            <CheckCircle2 size={12} aria-hidden="true" />
                                            Inspected ({inspected.facts.length})
                                          </>
                                        ) : cardError ? (
                                          <>
                                            <AlertCircle size={12} aria-hidden="true" />
                                            Retry inspect
                                          </>
                                        ) : (
                                          <>
                                            Inspect URL
                                            <ArrowRight size={12} aria-hidden="true" />
                                          </>
                                        )}
                                      </button>
                                      {cardError && !isThisInspecting && (
                                        <span className="max-w-[200px] text-[10px] leading-tight text-rose-700 sm:text-right">
                                          Inspection failed — click to retry
                                        </span>
                                      )}
                                    </div>
                                  );
                                })()}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {(result.discovery.authorizationEndpoint || result.discovery.tokenEndpoint) && (
                <div className="mb-6 border-y border-slate-100 py-4">
                  <p className="mb-3 text-xs font-medium text-slate-600">
                    Raw .well-known metadata retrieved (confirm against official documentation before relying on these values):
                  </p>
                  <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {result.discovery.authorizationEndpoint && (
                      <div>
                        <dt className="mb-1 text-xs font-medium text-slate-500">
                          Advertised authorization endpoint
                        </dt>
                        <dd className="font-mono text-xs text-slate-800 break-all">
                          {result.discovery.authorizationEndpoint}
                        </dd>
                      </div>
                    )}
                    {result.discovery.tokenEndpoint && (
                      <div>
                        <dt className="mb-1 text-xs font-medium text-slate-500">
                          Advertised token endpoint
                        </dt>
                        <dd className="font-mono text-xs text-slate-800 break-all">
                          {result.discovery.tokenEndpoint}
                        </dd>
                      </div>
                    )}
                  </dl>
                </div>
              )}

              {result.discovery.scopesSupported && result.discovery.scopesSupported.length > 0 && (
                <div className="mb-6">
                  <h3 className="mb-2 text-xs font-medium text-slate-500">
                    Advertised scopes supported (unverified against docs)
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {result.discovery.scopesSupported.map((scope) => (
                      <code
                        key={scope}
                        className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-800"
                      >
                        {scope}
                      </code>
                    ))}
                  </div>
                </div>
              )}

              {result.discovery.discoveredLinks.length > 0 && (
                <div className="mb-5">
                  <h3 className="mb-2.5 text-xs font-medium text-slate-700">
                    Extracted links to inspect manually (not counted as verified facts)
                  </h3>
                  <div className="space-y-2.5">
                    {result.discovery.discoveredLinks.map((link) => {
                      const href = safeExternalHref(link.url);
                      if (!href) return null;
                      const domain = getProviderDomain(href);
                      const reason =
                        link.relevanceReason || getFallbackLinkRelevance(link.title, href);
                      const normalizedHref = normalizeSourceUrl(href);
                      const isThisInspecting = inspectingUrl === normalizedHref;
                      const inspected = getInspectionForUrl(inspectionsByUrl, normalizedHref);
                      return (
                        <div
                          key={link.url}
                          className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50/40 p-3.5 sm:flex-row sm:items-start sm:justify-between"
                        >
                          <div className="min-w-0">
                            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                              <span className="text-sm font-semibold text-slate-900">
                                {link.title}
                              </span>
                              <span className="text-xs text-slate-500">{domain}</span>
                            </div>
                            <a
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="mb-2 inline-flex max-w-full items-start gap-1 break-all font-mono text-[11px] text-indigo-700 hover:text-indigo-900 hover:underline"
                            >
                              <span>{href}</span>
                              <ExternalLink size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                            </a>
                            <p className="text-xs leading-relaxed text-slate-600">
                              <span className="font-medium text-slate-700">Why it might be relevant:</span>{' '}
                              {reason}
                            </p>
                          </div>
                          <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end sm:self-center">
                            <button
                              type="button"
                              disabled={isThisInspecting}
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                void handleInspectUrl(normalizedHref);
                              }}
                              className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-60 cursor-pointer whitespace-nowrap ${
                                inspected
                                  ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                                  : inspectionErrorsByUrl[normalizedHref]
                                    ? 'border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100'
                                    : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                              }`}
                            >
                              {isThisInspecting ? (
                                <>
                                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                                  Inspecting…
                                </>
                              ) : inspected ? (
                                <>
                                  <CheckCircle2 size={12} aria-hidden="true" />
                                  Inspected ({inspected.facts.length})
                                </>
                              ) : inspectionErrorsByUrl[normalizedHref] ? (
                                <>
                                  <AlertCircle size={12} aria-hidden="true" />
                                  Retry inspect
                                </>
                              ) : (
                                <>
                                  Inspect URL
                                  <ArrowRight size={12} aria-hidden="true" />
                                </>
                              )}
                            </button>
                            {inspectionErrorsByUrl[normalizedHref] && !isThisInspecting && (
                              <span className="max-w-[200px] text-[10px] leading-tight text-rose-700 sm:text-right">
                                Inspection failed — click to retry
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <ul className="list-disc space-y-1 pl-4 text-sm text-slate-600">
                {result.discovery.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </section>
          )}

          {/* Dedicated URL Content Inspection Outcome Panel */}
          <InspectionOutcomePanel
            appName={appName.trim() || result.researchPending?.appName || result.guide?.appName || 'Integration'}
            activeUrl={activeInspectionUrl}
            inspectingUrl={inspectingUrl}
            inspectionError={inspectionError}
            inspectionErrorsByUrl={inspectionErrorsByUrl}
            inspectionsByUrl={inspectionsByUrl}
            checklistSummary={checklistSummary}
            verifiedClaimSourceByKey={verifiedClaimSourceByKey}
            debugInfo={inspectionDebug}
            debugHistory={inspectionDebugHistory}
            onSelectUrl={handleSelectInspectionTab}
            onRetryInspect={(url) => handleInspectUrl(url)}
            onDismissError={handleDismissInspectionError}
          />

          {/* Clearly labelled Research-Pending Fallback Guide */}
          {result.researchPending && (() => {
            const totalChecklist = result.researchPending.itemsToVerify.length;
            const fullyVerified = result.researchPending.itemsToVerify.filter(
              (item) => item.status === 'fact'
            ).length;
            const partiallyVerified = result.researchPending.itemsToVerify.filter(
              (item) => item.status === 'partial'
            ).length;
            const conflictingChecklist = result.researchPending.itemsToVerify.filter(
              (item) => item.status === 'conflicting'
            ).length;
            const unverifiedChecklist =
              totalChecklist - fullyVerified - partiallyVerified - conflictingChecklist;
            const allClaims = result.researchPending.itemsToVerify.flatMap((i) => i.claims || []);
            const verifiedClaimsCount = allClaims.filter((c) => c.status === 'fact').length;
            const conflictingClaimsCount = allClaims.filter((c) => c.status === 'conflicting').length;
            const attributedCountsByUrl = new Map<string, number>();
            for (const claim of allClaims) {
              if (claim.status !== 'fact' || !claim.evidenceQuote?.trim() || !claim.sourceUrl) continue;
              const norm = tryNormalizeSourceUrl(claim.sourceUrl);
              if (!norm) continue;
              attributedCountsByUrl.set(norm, (attributedCountsByUrl.get(norm) ?? 0) + 1);
            }
            const submittedNormUrl = tryNormalizeSourceUrl(result.researchPending.documentationUrl);
            const submittedAttributedCount = submittedNormUrl
              ? (attributedCountsByUrl.get(submittedNormUrl) ?? 0)
              : 0;
            const suggestedNormUrl = tryNormalizeSourceUrl(
              result.researchPending.suggestedDocumentationUrl
            );
            const suggestedAttributedCount = suggestedNormUrl
              ? (attributedCountsByUrl.get(suggestedNormUrl) ?? 0)
              : 0;
            const submittedIsOAuthRef = isOAuthReferenceUrl(result.researchPending.documentationUrl);
            const submittedRoleLabel =
              submittedAttributedCount > 0 || submittedIsOAuthRef
                ? `Submitted source (${getSourceAttributionLabel(
                    result.researchPending.documentationUrl,
                    result.researchPending.appName
                  )})`
                : result.researchPending.suggestedDocumentationUrl
                  ? result.discovery?.sourceRelevance?.level === 'low'
                    ? 'Submitted source (flagged as low relevance)'
                    : result.discovery?.sourceRelevance?.pageCategory === 'developer_docs'
                      ? 'Submitted source (developer overview page)'
                      : 'Submitted source (support page with OAuth sections)'
                  : 'Submitted documentation source';

            return (
              <section
                id="research-verification-checklist"
                className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white p-4 sm:p-8 scroll-mt-6"
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-medium text-amber-700">
                      {verifiedClaimsCount > 0 || conflictingClaimsCount > 0
                        ? `Research In Progress · ${verifiedClaimsCount}/${allClaims.length} individual claims verified`
                        : result.researchPending.statusLabel}
                    </p>
                    <h2 className="text-xl font-semibold text-slate-900">
                      {result.researchPending.appName} — Official Docs Reference
                    </h2>
                  </div>
                  <VerificationBadge
                    status={
                      conflictingChecklist > 0 && fullyVerified === 0 && partiallyVerified === 0
                        ? 'conflicting'
                        : fullyVerified === totalChecklist
                          ? 'fact'
                          : fullyVerified > 0 || partiallyVerified > 0 || conflictingChecklist > 0
                            ? 'partial'
                            : 'unverified'
                    }
                  />
                </div>

                <p className="mb-4 text-sm leading-relaxed text-slate-600">
                  {result.researchPending.notice}
                </p>

                <p className="mb-5 text-xs font-medium text-slate-600 tabular-nums">
                  Checklist categories: <strong className="text-emerald-700">{fullyVerified} verified</strong> ·{' '}
                  <strong className="text-amber-700">{partiallyVerified} partially documented</strong> ·{' '}
                  {conflictingChecklist > 0 && (
                    <>
                      <strong className="text-rose-700">{conflictingChecklist} conflicting</strong> ·{' '}
                    </>
                  )}
                  <strong className="text-rose-700">{unverifiedChecklist} unverified</strong>
                  {allClaims.length > 0 && (
                    <>
                      {' '}
                      <span aria-hidden="true" className="text-slate-300">|</span>{' '}
                      {verifiedClaimsCount} of {allClaims.length} individual claims verified
                      {conflictingClaimsCount > 0 && (
                        <>
                          {' '}
                          <span className="text-rose-700">
                            ({conflictingClaimsCount} conflicting)
                          </span>
                        </>
                      )}
                    </>
                  )}
                </p>

                <div className="mb-6 space-y-3">
                  {safeExternalHref(result.researchPending.documentationUrl) && (
                    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
                      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                        <p className="text-xs font-medium text-slate-600">{submittedRoleLabel}</p>
                        {(submittedAttributedCount > 0 ||
                          Boolean(
                            submittedNormUrl &&
                              getInspectionForUrl(inspectionsByUrl, submittedNormUrl)
                          )) && (
                          <span className="text-[11px] font-medium text-slate-600 tabular-nums">
                            {submittedAttributedCount} claim{submittedAttributedCount === 1 ? '' : 's'} attributed
                          </span>
                        )}
                      </div>
                      <a
                        href={safeExternalHref(result.researchPending.documentationUrl)!}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-full items-start gap-1.5 break-all font-mono text-xs text-slate-700 hover:text-indigo-700 hover:underline"
                      >
                        <span>{result.researchPending.documentationUrl}</span>
                        <ExternalLink size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                      </a>
                    </div>
                  )}

                  {result.researchPending.suggestedDocumentationUrl &&
                    safeExternalHref(result.researchPending.suggestedDocumentationUrl) && (() => {
                      const suggestedHref = safeExternalHref(result.researchPending.suggestedDocumentationUrl)!;
                      const normalizedSuggestedHref = normalizeSourceUrl(suggestedHref);
                      const isThisInspecting = inspectingUrl === normalizedSuggestedHref;
                      const inspected = getInspectionForUrl(inspectionsByUrl, normalizedSuggestedHref);
                      return (
                        <div className="flex flex-col gap-2 rounded-lg border border-sky-200 bg-sky-50/50 p-3.5 sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0">
                            <p className="mb-1 text-xs font-semibold text-sky-800">
                              {inspected
                                ? suggestedAttributedCount === 0 && submittedAttributedCount > 0
                                  ? `${getSourceAttributionLabel(
                                      normalizedSuggestedHref,
                                      result.researchPending.appName
                                    )} (inspected — 0 claims attributed)`
                                  : `Suggested official developer documentation (inspected)`
                                : 'Suggested official developer documentation (unverified target)'}
                            </p>
                            {result.researchPending.suggestedDocumentationTitle && (
                              <p className="mb-0.5 text-xs font-medium text-slate-800">
                                {result.researchPending.suggestedDocumentationTitle}
                              </p>
                            )}
                            <a
                              href={suggestedHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex max-w-full items-start gap-1.5 break-all font-mono text-xs text-indigo-700 hover:text-indigo-900 hover:underline"
                            >
                              <span>{suggestedHref}</span>
                              <ExternalLink size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                            </a>
                            <p className="mt-1 text-[11px] text-slate-600">
                              {inspected
                                ? `Extracted ${inspected.charactersParsed.toLocaleString()} chars — ${suggestedAttributedCount} claim${suggestedAttributedCount === 1 ? '' : 's'} attributed from this page.`
                                : 'Click Inspect URL to retrieve, extract text, and verify individual claims from this page.'}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={isThisInspecting}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              void handleInspectUrl(normalizedSuggestedHref);
                            }}
                            className={`inline-flex shrink-0 items-center gap-1.5 self-start rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-60 sm:self-center cursor-pointer whitespace-nowrap ${
                              inspected
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                                : inspectionErrorsByUrl[normalizedSuggestedHref]
                                  ? 'border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100'
                                  : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                            }`}
                          >
                            {isThisInspecting ? (
                              <>
                                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                                Inspecting…
                              </>
                            ) : inspected ? (
                              <>
                                <CheckCircle2 size={12} aria-hidden="true" />
                                Inspected ({inspected.facts.length})
                              </>
                            ) : inspectionErrorsByUrl[normalizedSuggestedHref] ? (
                              <>
                                <AlertCircle size={12} aria-hidden="true" />
                                Retry inspect
                              </>
                            ) : (
                              <>
                                Inspect URL
                                <ArrowRight size={12} aria-hidden="true" />
                              </>
                            )}
                          </button>
                        </div>
                      );
                    })()}

                  {Object.keys(inspectionsByUrl).length > 0 && (
                    <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3.5">
                      <p className="mb-2 text-xs font-semibold text-slate-800">
                        Inspected sources attributed to {result.researchPending.appName} ({Object.keys(inspectionsByUrl).length})
                      </p>
                      <ul className="space-y-1.5 text-xs">
                        {Object.values(inspectionsByUrl)
                          .map((insp) => {
                            const normalizedInspUrl = normalizeSourceUrl(insp.inspectedUrl);
                            const attributedCount = attributedCountsByUrl.get(normalizedInspUrl) ?? 0;
                            return { normalizedInspUrl, attributedCount };
                          })
                          .sort((a, b) => {
                            if (b.attributedCount !== a.attributedCount) {
                              return b.attributedCount - a.attributedCount;
                            }
                            return a.normalizedInspUrl.localeCompare(b.normalizedInspUrl);
                          })
                          .map(({ normalizedInspUrl, attributedCount }) => {
                            const href = safeExternalHref(normalizedInspUrl);
                            const sourceLabel = getSourceAttributionLabel(
                              normalizedInspUrl,
                              result.researchPending!.appName
                            );
                            return (
                              <li
                                key={normalizedInspUrl}
                                className="flex flex-wrap items-baseline justify-between gap-2"
                              >
                                <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
                                  <span className="shrink-0 font-medium text-slate-700">
                                    {sourceLabel}
                                  </span>
                                  {href ? (
                                    <a
                                      href={href}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex min-w-0 items-center gap-1 break-all font-mono text-[11px] text-indigo-700 hover:underline"
                                    >
                                      <span>{href}</span>
                                      <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                                    </a>
                                  ) : (
                                    <span className="break-all font-mono text-[11px] text-slate-700">{normalizedInspUrl}</span>
                                  )}
                                </div>
                                <span
                                  className={`text-[11px] tabular-nums shrink-0 ${
                                    attributedCount > 0 ? 'font-medium text-emerald-700' : 'text-slate-500'
                                  }`}
                                >
                                  {attributedCount} claim{attributedCount === 1 ? '' : 's'} attributed
                                </span>
                              </li>
                            );
                          })}
                      </ul>
                    </div>
                  )}
                </div>

                <h3 className="mb-3 text-sm font-semibold text-slate-900">
                  {submittedAttributedCount > 0 || submittedIsOAuthRef
                    ? 'Checklist to confirm in the official OAuth reference'
                    : result.researchPending.suggestedDocumentationUrl
                      ? 'Checklist to confirm in the suggested developer docs'
                      : 'Checklist to confirm in the official docs'}
                </h3>
                <ul className="divide-y divide-slate-100">
                  {result.researchPending.itemsToVerify.map((item, idx) => {
                    const itemClaims = item.claims || [];
                    const quotedCount = itemClaims.filter((c) => c.status === 'fact').length;
                    return (
                      <li key={idx} className="py-4 first:pt-0 last:pb-0">
                        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-900">
                            {item.topic}
                            {itemClaims.length > 0 && (
                              <span className="ml-2 text-xs font-normal text-slate-500 tabular-nums">
                                ({quotedCount}/{itemClaims.length} claims verified)
                              </span>
                            )}
                          </span>
                          <VerificationBadge status={item.status} />
                        </div>
                        <p className="mb-3 text-sm leading-relaxed text-slate-600">{item.question}</p>

                        {itemClaims.length > 0 && (
                          <div className="space-y-2">
                            {itemClaims.map((claim) => {
                              const claimSourceHref = claim.sourceUrl
                                ? safeExternalHref(claim.sourceUrl)
                                : null;
                              const isVerified = claim.status === 'fact' && Boolean(claim.evidenceQuote);
                              const isConflicting = claim.status === 'conflicting' && Boolean(claim.conflicts?.length);
                              return (
                                <div
                                  key={claim.key}
                                  className={`rounded-md border p-3 text-xs ${
                                    isConflicting
                                      ? 'border-rose-300 bg-rose-50/50'
                                      : isVerified
                                        ? 'border-emerald-200 bg-emerald-50/40'
                                        : 'border-slate-200 bg-slate-50/60'
                                  }`}
                                >
                                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                                    <span className="font-semibold text-slate-900">{claim.label}</span>
                                    <VerificationBadge
                                      status={isConflicting ? 'conflicting' : isVerified ? 'fact' : 'unverified'}
                                    />
                                  </div>

                                  {isConflicting ? (
                                    <div className="mt-1.5 space-y-2">
                                      {claim.value && (
                                        <p className="font-medium text-rose-900 break-words">
                                          {claim.value}
                                        </p>
                                      )}
                                      <ul className="space-y-1.5">
                                        {claim.conflicts!.map((conflict, cIdx) => {
                                          const cHref = safeExternalHref(conflict.sourceUrl);
                                          return (
                                            <li
                                              key={`${conflict.sourceUrl}-${cIdx}`}
                                              className="rounded border border-rose-200 bg-white/80 p-2 space-y-1"
                                            >
                                              <p className="font-mono text-[11px] font-semibold text-rose-900 break-all">
                                                Option #{cIdx + 1}: {conflict.value}
                                              </p>
                                              <blockquote className="border-l-2 border-rose-400 pl-2 text-slate-700 leading-relaxed">
                                                “{conflict.evidenceQuote}”
                                              </blockquote>
                                              {cHref && (
                                                <a
                                                  href={cHref}
                                                  target="_blank"
                                                  rel="noopener noreferrer"
                                                  className="inline-flex items-center gap-1 break-all font-mono text-[11px] text-indigo-700 hover:underline"
                                                >
                                                  {cHref}
                                                  <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                                                </a>
                                              )}
                                            </li>
                                          );
                                        })}
                                      </ul>
                                    </div>
                                  ) : isVerified ? (
                                    <div className="mt-1.5 space-y-1">
                                      {claim.value && (
                                        <p className="font-mono text-[11px] text-slate-800 break-all">
                                          {claim.value}
                                        </p>
                                      )}
                                      <blockquote className="border-l-2 border-emerald-400 pl-2.5 text-slate-700 leading-relaxed">
                                        “{claim.evidenceQuote}”
                                      </blockquote>
                                      {claim.evidenceExplanation && (
                                        <p className="text-[11px] text-slate-600 leading-relaxed">
                                          <span className="font-medium text-slate-700">Why this supports the claim:</span>{' '}
                                          {claim.evidenceExplanation}
                                        </p>
                                      )}
                                      {claimSourceHref && (
                                        <p className="pt-0.5 text-[11px] text-slate-600">
                                          Source:{' '}
                                          <a
                                            href={claimSourceHref}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-1 break-all font-mono text-indigo-700 hover:underline"
                                          >
                                            {claimSourceHref}
                                            <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                                          </a>
                                        </p>
                                      )}
                                    </div>
                                  ) : (
                                    <p className="mt-1 text-[11px] text-slate-500">
                                      Not confirmed in the sources reviewed.
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })()}

              </>
            );

            if (!result.guide) {
              return auditSections;
            }

            return (
              <>
                <details className="min-w-0 rounded-xl border border-slate-200 bg-white">
                  <summary className="cursor-pointer px-4 py-3.5 sm:px-6 text-sm font-semibold text-slate-800 select-none hover:bg-slate-50 rounded-xl">
                    Detailed research audit &amp; evidence
                    {Object.keys(inspectionsByUrl).length > 0 && (
                      <span className="ml-2 text-xs font-normal text-slate-500">
                        ({Object.keys(inspectionsByUrl).length} page
                        {Object.keys(inspectionsByUrl).length === 1 ? '' : 's'} inspected
                        {result.discovery ? ', HTTP discovery & checklist' : ''})
                      </span>
                    )}
                  </summary>
                  <div className="space-y-6 border-t border-slate-200 p-4 sm:p-6">
                    {auditSections}
                  </div>
                </details>

                {result.guide.agentTrace && result.guide.agentTrace.length > 0 && (
                  <details className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 sm:px-6 text-xs">
                    <summary className="cursor-pointer text-sm font-semibold text-slate-800 select-none">
                      Agent investigation &amp; verification log ({result.guide.agentTrace.length} tool check
                      {result.guide.agentTrace.length === 1 ? '' : 's'})
                    </summary>
                    <ul className="mt-3 space-y-2 border-t border-slate-200 pt-3">
                      {result.guide.agentTrace.map((entry) => (
                        <li key={`${entry.step}-${entry.tool}`} className="flex flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-[11px] font-semibold text-slate-800">
                              #{entry.step} {entry.tool}
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                                entry.status === 'verified'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : entry.status === 'blocked'
                                    ? 'bg-rose-100 text-rose-800'
                                    : 'bg-sky-100 text-sky-800'
                              }`}
                            >
                              {entry.status}
                            </span>
                            {entry.target && (
                              <span className="font-mono text-[11px] text-slate-500 break-all">
                                {entry.target}
                              </span>
                            )}
                          </div>
                          <p className="text-slate-600 leading-relaxed">{entry.summary}</p>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            );
          })()}
        </div>
      )}
    </div>
  );
}
