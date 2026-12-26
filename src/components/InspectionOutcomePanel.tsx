import { useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  FileText,
  HelpCircle,
  Loader2,
  RefreshCw
} from 'lucide-react';
import type { ChecklistSummary } from '../../shared/checklist';
import type {
  InspectionCategory,
  InspectionDebugInfo,
  UrlInspectionResult
} from '../../shared/types';
import { getInspectionForUrl, tryNormalizeSourceUrl } from '../../shared/url';
import { safeExternalHref } from '../api/client';
import { EpistemicBadge, VerificationBadge } from './EpistemicBadge';

const CATEGORY_LABEL: Record<InspectionCategory, string> = {
  grant_type: 'Supported OAuth grant types',
  endpoints: 'Authorization & token endpoints',
  pkce: 'PKCE requirements',
  redirect_uri: 'Redirect URI rules',
  scopes: 'Scopes & permissions',
  verification_review: 'Verification, review & admin consent',
  token_lifecycle: 'Token expiry & refresh behaviour'
};

const FORMAT_LABEL: Record<UrlInspectionResult['sourceFormat'], string> = {
  html: 'HTML documentation page',
  markdown: 'Markdown documentation',
  markdown_companion: 'Official Markdown companion',
  text: 'Plain text documentation'
};

interface Props {
  appName: string;
  activeUrl: string | null;
  inspectingUrl: string | null;
  inspectionError: { url: string; message: string } | null;
  inspectionErrorsByUrl?: Record<string, string>;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  checklistSummary?: ChecklistSummary | null;
  verifiedClaimSourceByKey?: Record<string, string>;
  debugInfo?: InspectionDebugInfo | null;
  debugHistory?: InspectionDebugInfo[];
  defaultShowDebug?: boolean;
  onSelectUrl: (url: string) => void;
  onRetryInspect: (url: string) => void;
  onDismissError: (url?: string) => void;
}

function buildTabLabels(urls: string[]): Map<string, string> {
  const baseLabels = new Map<string, string>();
  const counts = new Map<string, number>();

  for (const url of urls) {
    let label = url;
    try {
      const u = new URL(url);
      const parts = u.pathname.split('/').filter(Boolean);
      label = parts.length === 0 ? u.hostname : parts[parts.length - 1];
    } catch {
      // keep raw fallback
    }
    baseLabels.set(url, label);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  const finalLabels = new Map<string, string>();
  for (const url of urls) {
    const base = baseLabels.get(url) ?? url;
    if ((counts.get(base) ?? 0) <= 1) {
      finalLabels.set(url, base);
      continue;
    }
    try {
      const u = new URL(url);
      const parts = u.pathname.split('/').filter(Boolean);
      const disambiguated =
        parts.length >= 2
          ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
          : `${u.hostname}/${base}`;
      finalLabels.set(url, disambiguated);
    } catch {
      finalLabels.set(url, url);
    }
  }

  return finalLabels;
}

function formatInspectionTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function InspectionOutcomePanel({
  appName,
  activeUrl,
  inspectingUrl,
  inspectionError,
  inspectionErrorsByUrl = {},
  inspectionsByUrl,
  checklistSummary,
  verifiedClaimSourceByKey,
  debugInfo,
  debugHistory = [],
  defaultShowDebug = false,
  onSelectUrl,
  onRetryInspect,
  onDismissError
}: Props) {
  const [additionalUrl, setAdditionalUrl] = useState('');
  const inspectedList = Object.values(inspectionsByUrl);
  const normalizedActiveUrl = tryNormalizeSourceUrl(activeUrl);
  const normalizedInspectingUrl = tryNormalizeSourceUrl(inspectingUrl);
  const normalizedErrorUrl = inspectionError ? tryNormalizeSourceUrl(inspectionError.url) : null;
  const rawActiveInspection = normalizedActiveUrl
    ? getInspectionForUrl(inspectionsByUrl, normalizedActiveUrl)
    : null;
  const activeInspection =
    rawActiveInspection &&
    normalizedActiveUrl &&
    (tryNormalizeSourceUrl(rawActiveInspection.inspectedUrl) === normalizedActiveUrl ||
      tryNormalizeSourceUrl(rawActiveInspection.requestedUrl) === normalizedActiveUrl)
      ? rawActiveInspection
      : null;
  const mappedActiveErrorMessage =
    normalizedActiveUrl && !activeInspection ? inspectionErrorsByUrl[normalizedActiveUrl] : undefined;
  const activeError =
    inspectionError && (!normalizedActiveUrl || (normalizedErrorUrl !== null && normalizedErrorUrl === normalizedActiveUrl))
      ? inspectionError
      : normalizedActiveUrl && mappedActiveErrorMessage
        ? { url: normalizedActiveUrl, message: mappedActiveErrorMessage }
        : null;
  const isWaitingToInspectSelected =
    Boolean(normalizedActiveUrl) &&
    !normalizedInspectingUrl &&
    !activeError &&
    !activeInspection;

  const failedUrls = Object.keys(inspectionErrorsByUrl).filter((url) => {
    const norm = tryNormalizeSourceUrl(url);
    return Boolean(norm && !getInspectionForUrl(inspectionsByUrl, norm));
  });
  const tabLabels = buildTabLabels([
    ...inspectedList.map((item) => tryNormalizeSourceUrl(item.inspectedUrl) ?? item.inspectedUrl),
    ...failedUrls
  ]);

  const activeRequestedUrl = activeInspection
    ? tryNormalizeSourceUrl(activeInspection.requestedUrl) ?? activeInspection.inspectedUrl
    : null;
  const activeRetrievedUrl = activeInspection
    ? tryNormalizeSourceUrl(activeInspection.inspectedUrl) ?? activeInspection.inspectedUrl
    : null;
  const wasRedirected = Boolean(
    activeRequestedUrl && activeRetrievedUrl && activeRequestedUrl !== activeRetrievedUrl
  );

  let duplicateClaimsCount = 0;
  let attributedClaimsCount = 0;
  if (activeInspection && activeInspection.facts.length > 0 && verifiedClaimSourceByKey) {
    const seenKeys = new Set<string>();
    for (const fact of activeInspection.facts) {
      if (!fact.claimKey || seenKeys.has(fact.claimKey)) continue;
      seenKeys.add(fact.claimKey);
      const attributedSource = tryNormalizeSourceUrl(verifiedClaimSourceByKey[fact.claimKey]);
      if (attributedSource && attributedSource === activeRetrievedUrl) {
        attributedClaimsCount += 1;
      } else if (attributedSource) {
        duplicateClaimsCount += 1;
      }
    }
  }

  const handleAdditionalSubmit = (e: FormEvent) => {
    e.preventDefault();
    const normalized = tryNormalizeSourceUrl(additionalUrl);
    if (!normalized) return;
    if (normalizedInspectingUrl && normalizedInspectingUrl === normalized) return;
    setAdditionalUrl('');
    onRetryInspect(normalized);
  };

  if (
    !normalizedInspectingUrl &&
    !activeError &&
    !normalizedActiveUrl &&
    inspectedList.length === 0 &&
    failedUrls.length === 0
  ) {
    return null;
  }

  const hasPriorVerifiedClaims = Boolean(checklistSummary && checklistSummary.verifiedClaims > 0);

  return (
    <section
      id="inspection-outcome-panel"
      aria-live="polite"
      className="min-w-0 overflow-hidden rounded-xl border border-indigo-200 bg-white p-4 sm:p-8 scroll-mt-6"
    >
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold text-indigo-700">
            Documentation Content Inspection · {appName || 'Integration'}
          </p>
          <h2 className="text-xl font-semibold text-slate-900">
            {normalizedInspectingUrl
              ? 'Inspecting documentation page...'
              : activeError
                ? 'Inspection could not complete'
                : activeInspection
                  ? activeInspection.facts.length > 0
                    ? `Extracted ${activeInspection.facts.length} documented fact${activeInspection.facts.length === 1 ? '' : 's'}`
                    : hasPriorVerifiedClaims
                      ? 'No additional claims verified from this page.'
                      : 'Page parsed — no verifiable OAuth facts found'
                  : isWaitingToInspectSelected
                    ? 'Selected source has not been inspected yet'
                    : 'Inspection results'}
          </h2>
        </div>

        {normalizedInspectingUrl ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-700 whitespace-nowrap shrink-0">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            Parsing page content
          </span>
        ) : activeInspection && activeInspection.facts.length > 0 ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 whitespace-nowrap shrink-0">
            <CheckCircle2 size={14} aria-hidden="true" />
            Evidence Extracted
          </span>
        ) : activeError ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-700 whitespace-nowrap shrink-0">
            <AlertCircle size={14} aria-hidden="true" />
            Failed
          </span>
        ) : (
          <EpistemicBadge status="unverified" />
        )}
      </div>

      {(inspectedList.length > 0 || failedUrls.length > 0) && (
        <div
          role="tablist"
          aria-label="Inspected documentation URLs"
          className="mb-4 flex flex-wrap items-center gap-2 border-b border-slate-100 pb-3 min-w-0"
        >
          <span className="text-xs font-medium text-slate-500">Inspected pages:</span>
          {inspectedList.map((item) => {
            const itemNorm = tryNormalizeSourceUrl(item.inspectedUrl) ?? item.inspectedUrl;
            const itemReqNorm = tryNormalizeSourceUrl(item.requestedUrl);
            const selected =
              (itemNorm === normalizedActiveUrl || (itemReqNorm && itemReqNorm === normalizedActiveUrl)) &&
              !activeError &&
              !normalizedInspectingUrl;
            const shortLabel = tabLabels.get(itemNorm) ?? itemNorm;
            return (
              <button
                key={itemNorm}
                role="tab"
                aria-selected={Boolean(selected)}
                type="button"
                title={itemReqNorm && itemReqNorm !== itemNorm ? `${itemReqNorm} → ${itemNorm}` : itemNorm}
                onClick={() => onSelectUrl(itemNorm)}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  selected
                    ? 'border-indigo-300 bg-indigo-50 text-indigo-800'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                {shortLabel} ({item.facts.length})
              </button>
            );
          })}
          {failedUrls.map((failedUrl) => {
            const failNorm = tryNormalizeSourceUrl(failedUrl) ?? failedUrl;
            const selected = failNorm === normalizedActiveUrl && Boolean(activeError) && !normalizedInspectingUrl;
            const shortLabel = tabLabels.get(failNorm) ?? failNorm;
            return (
              <button
                key={`err-${failNorm}`}
                role="tab"
                aria-selected={selected}
                type="button"
                title={`Failed: ${failNorm}`}
                onClick={() => onSelectUrl(failNorm)}
                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  selected
                    ? 'border-rose-400 bg-rose-50 text-rose-800'
                    : 'border-rose-200 bg-white text-rose-700 hover:bg-rose-50'
                }`}
              >
                <AlertCircle size={11} aria-hidden="true" />
                {shortLabel} (failed)
              </button>
            );
          })}
        </div>
      )}

      {normalizedInspectingUrl && (
        <div className="rounded-lg border border-indigo-100 bg-indigo-50/50 p-4 text-sm text-indigo-950">
          <div className="flex items-start gap-3">
            <Loader2 size={18} className="mt-0.5 shrink-0 animate-spin text-indigo-600" aria-hidden="true" />
            <div className="min-w-0">
              <p className="font-medium">
                Retrieving and parsing documentation content for {appName || 'this integration'}…
              </p>
              <p className="mt-1 break-all font-mono text-xs text-indigo-800">{normalizedInspectingUrl}</p>
              <p className="mt-1.5 text-xs text-indigo-700">
                Extracting grant types, endpoints, PKCE rules, redirect URI rules, scopes, and token expiry strictly from verbatim page text.
              </p>
            </div>
          </div>
        </div>
      )}

      {!normalizedInspectingUrl && isWaitingToInspectSelected && normalizedActiveUrl && (
        <div className="mb-4 flex flex-col gap-3 rounded-lg border border-sky-200 bg-sky-50/60 p-4 text-sm text-slate-800 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-1">
            <p className="font-semibold text-slate-900">Ready to inspect selected source</p>
            <p className="break-all font-mono text-xs text-indigo-700">{normalizedActiveUrl}</p>
            <p className="text-xs text-slate-600">
              Previous inspection results were cleared for this source so results from another URL are never reused. No claims are marked verified until direct quotations are extracted from this page.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onRetryInspect(normalizedActiveUrl)}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-900 transition-colors hover:bg-slate-50 sm:self-center cursor-pointer whitespace-nowrap"
          >
            Inspect URL
            <ArrowRight size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {!normalizedInspectingUrl && activeError && (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertCircle size={18} className="mt-0.5 shrink-0 text-rose-600" aria-hidden="true" />
              <div className="min-w-0">
                <p className="font-semibold">Failed to inspect URL</p>
                <p className="mt-0.5 break-all font-mono text-xs text-rose-700">
                  {activeError.url}
                </p>
                <p className="mt-1.5 leading-relaxed">{activeError.message}</p>
                {inspectedList.length > 0 && (
                  <p className="mt-1.5 text-xs text-rose-800">
                    Previously inspected URLs and verified checklist claims remain intact.
                  </p>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => onRetryInspect(activeError.url)}
                className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-white px-2.5 py-1.5 text-xs font-medium text-rose-800 transition-colors hover:bg-rose-100 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw size={12} aria-hidden="true" />
                Retry
              </button>
              <button
                type="button"
                onClick={() => onDismissError(activeError.url)}
                className="rounded-md px-2 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {!normalizedInspectingUrl && !activeError && activeInspection && (
        <div className="space-y-5">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 text-xs text-slate-600 space-y-1.5">
            {activeInspection.pageTitle && (
              <p className="text-sm font-semibold text-slate-900">{activeInspection.pageTitle}</p>
            )}
            <p className="text-sm text-slate-700">{activeInspection.summary}</p>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-1">
              <span className="inline-flex items-center gap-1">
                <FileText size={12} aria-hidden="true" />
                {FORMAT_LABEL[activeInspection.sourceFormat]}
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="tabular-nums">1. Retrieval: HTTP {activeInspection.httpStatus}</span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="tabular-nums">
                2. Extraction: {activeInspection.charactersParsed.toLocaleString()} chars parsed
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="tabular-nums font-medium text-slate-700">
                3. Verification: {activeInspection.facts.length} claim{activeInspection.facts.length === 1 ? '' : 's'} extracted
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span>Inspected {formatInspectionTimestamp(activeInspection.inspectedAt)}</span>
            </div>
            {duplicateClaimsCount > 0 && (
              <p className="text-[11px] text-slate-600 tabular-nums">
                Checklist attribution for this page: <strong className="text-emerald-700">{attributedClaimsCount} attributed</strong> ·{' '}
                {duplicateClaimsCount} already verified from another source (not double-counted).
              </p>
            )}
            <p className="text-[11px] text-slate-500">
              Retrieval (HTTP {activeInspection.httpStatus}) and text extraction do not count as verification—only individual claims backed by direct quotations below are marked Verified.
            </p>
            {checklistSummary && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-2 text-[11px] text-slate-700 tabular-nums">
                <span>
                  <span className="font-semibold text-slate-800">{appName || 'Integration'} checklist updated:</span>{' '}
                  <strong className="text-emerald-700">{checklistSummary.verifiedClaims} verified</strong> ·{' '}
                  <strong className="text-rose-700">{checklistSummary.unverifiedClaims} unverified</strong>
                  {checklistSummary.conflictingClaims > 0 && (
                    <>
                      {' '}·{' '}
                      <strong className="text-rose-700">{checklistSummary.conflictingClaims} conflicting</strong>
                    </>
                  )}{' '}
                  claims ({checklistSummary.verifiedCategories} verified ·{' '}
                  {checklistSummary.partialCategories} partial ·{' '}
                  {checklistSummary.unverifiedCategories} unverified categories)
                </span>
                <a
                  href="#research-verification-checklist"
                  className="font-medium text-indigo-700 hover:underline whitespace-nowrap"
                >
                  View updated checklist
                </a>
              </div>
            )}
            <div className="pt-1 space-y-1">
              {activeRequestedUrl && safeExternalHref(activeRequestedUrl) && (
                <p>
                  <span className="font-medium text-slate-700">Requested URL:</span>{' '}
                  <a
                    href={safeExternalHref(activeRequestedUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-start gap-1 break-all font-mono text-indigo-700 hover:underline"
                  >
                    <span>{activeRequestedUrl}</span>
                    <ExternalLink size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                  </a>
                </p>
              )}
              {activeRetrievedUrl && safeExternalHref(activeRetrievedUrl) && (
                <p>
                  <span className="font-medium text-slate-700">Retrieved URL:</span>{' '}
                  <a
                    href={safeExternalHref(activeRetrievedUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-start gap-1 break-all font-mono text-indigo-700 hover:underline"
                  >
                    <span>{activeRetrievedUrl}</span>
                    <ExternalLink size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                  </a>
                  {wasRedirected && (
                    <span className="ml-1.5 text-[11px] text-amber-700">(redirected)</span>
                  )}
                </p>
              )}
              <p>
                <span className="font-medium text-slate-700">Parsed companion URL:</span>{' '}
                {activeInspection.contentUrl && safeExternalHref(activeInspection.contentUrl) ? (
                  <a
                    href={safeExternalHref(activeInspection.contentUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-start gap-1 break-all font-mono text-indigo-700 hover:underline"
                  >
                    <span>{activeInspection.contentUrl}</span>
                    <ExternalLink size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                  </a>
                ) : (
                  <span className="text-slate-500">None (parsed primary page directly)</span>
                )}
              </p>
              <p>
                <span className="font-medium text-slate-700">Inspection timestamp:</span>{' '}
                <span className="font-mono text-slate-700">{formatInspectionTimestamp(activeInspection.inspectedAt)}</span>
              </p>
            </div>
          </div>

          {activeInspection.facts.length > 0 ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900">
                  Verified claims &amp; supporting quotations
                </h3>
                <button
                  type="button"
                  onClick={() => onRetryInspect(activeRequestedUrl || activeInspection.inspectedUrl)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  Re-inspect page
                </button>
              </div>
              <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                {activeInspection.facts.map((fact) => (
                  <div key={fact.id} className="min-w-0 p-4 space-y-1.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-[11px] font-medium text-slate-500">
                          {CATEGORY_LABEL[fact.category]}
                        </span>
                        <h4 className="break-words text-sm font-semibold text-slate-900">{fact.label}</h4>
                      </div>
                      {fact.evidenceKind === 'example_value' ? (
                        <EpistemicBadge status="example_value" />
                      ) : (
                        <VerificationBadge status={fact.status} />
                      )}
                    </div>
                    <p className="font-mono text-xs text-slate-900 break-all">{fact.value}</p>
                    {fact.scopeEvidence && fact.scopeEvidence.length > 0 ? (
                      <ul className="space-y-1.5 pt-1">
                        {fact.scopeEvidence.map((se) => (
                          <li
                            key={`${se.scope}-${se.sourceUrl}`}
                            className="rounded border border-slate-200 bg-slate-50/70 p-2 text-[11px] space-y-1"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <code className="break-all font-mono font-semibold text-slate-900">{se.scope}</code>
                              <span className={se.evidenceKind === 'example_value' ? 'text-amber-800 font-medium' : 'text-emerald-700 font-medium'}>
                                {se.evidenceKind === 'example_value' ? 'Example only' : 'Individual quote'}
                              </span>
                            </div>
                            <blockquote className="border-l-2 border-emerald-300 pl-2 text-slate-700 leading-relaxed break-words [overflow-wrap:anywhere]">
                              “{se.evidenceSnippet}”
                            </blockquote>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <blockquote className="border-l-2 border-emerald-300 bg-emerald-50/40 pl-3 py-1.5 text-xs leading-relaxed text-slate-700 break-words [overflow-wrap:anywhere]">
                        “{fact.evidenceSnippet}”
                      </blockquote>
                    )}
                    {fact.evidenceExplanation && (
                      <p className="text-xs text-slate-600 leading-relaxed break-words">
                        <span className="font-medium text-slate-700">Why this supports the claim:</span>{' '}
                        {fact.evidenceExplanation}
                      </p>
                    )}
                    {safeExternalHref(fact.sourceUrl) && (
                      <p className="text-[11px] text-slate-500">
                        Source:{' '}
                        <a
                          href={safeExternalHref(fact.sourceUrl)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex max-w-full items-center gap-1 break-all font-mono text-indigo-700 hover:underline"
                        >
                          <span className="min-w-0 break-all">{fact.sourceUrl}</span>
                          <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                        </a>
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-4 text-sm text-amber-950">
              <p className="font-semibold">
                {hasPriorVerifiedClaims
                  ? 'No additional claims verified from this page.'
                  : 'No claims could be verified from this page'}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-amber-900">
                {hasPriorVerifiedClaims
                  ? `Retrieval and text extraction succeeded, but no additional direct supporting statements were found on this page. The ${checklistSummary?.verifiedClaims} previously verified claim${checklistSummary?.verifiedClaims === 1 ? '' : 's'} from other inspected sources remain intact in the checklist. Try inspecting another dedicated OAuth reference or Scopes page to verify remaining unverified items.`
                  : 'Retrieval and text extraction succeeded, but no direct supporting statements were found for specific grant types, endpoints, PKCE rules, redirect URI rules, scopes, review requirements, or token expiry values. No checklist claims have been verified yet. Try inspecting the dedicated OAuth reference or Scopes documentation instead.'}
              </p>
            </div>
          )}

          {activeInspection.missingCategories.length > 0 && (
            <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-3.5 text-xs text-slate-600">
              <p className="mb-1 inline-flex items-center gap-1.5 font-semibold text-slate-800">
                <HelpCircle size={13} className="text-rose-600" aria-hidden="true" />
                Not found on this page
              </p>
              <p>
                {activeInspection.missingCategories.map((c) => CATEGORY_LABEL[c]).join(' · ')}
              </p>
            </div>
          )}

          {activeInspection.notes.length > 0 && (
            <ul className="list-disc space-y-1 pl-4 text-xs text-slate-500">
              {activeInspection.notes.map((n, idx) => (
                <li key={idx}>{n}</li>
              ))}
            </ul>
          )}

        </div>
      )}

      <form
        onSubmit={handleAdditionalSubmit}
        className="mt-5 border-t border-slate-100 pt-4 space-y-2"
      >
        <label
          htmlFor="additional-source-url"
          className="block text-xs font-medium text-slate-700"
        >
          Inspect an additional official source URL for {appName || 'this integration'} (preserves existing evidence separately)
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            id="additional-source-url"
            type="url"
            value={additionalUrl}
            onChange={(e) => setAdditionalUrl(e.target.value)}
            placeholder="https://developers.example.com/oauth-reference"
            required
            maxLength={500}
            className="h-9 flex-1 rounded-md border border-slate-300 bg-white px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
          />
          <button
            type="submit"
            disabled={
              !additionalUrl.trim() ||
              Boolean(
                normalizedInspectingUrl &&
                  normalizedInspectingUrl === tryNormalizeSourceUrl(additionalUrl)
              )
            }
            className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-md border border-slate-300 bg-white px-3.5 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {normalizedInspectingUrl &&
            normalizedInspectingUrl === tryNormalizeSourceUrl(additionalUrl) ? (
              <>
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                Inspecting…
              </>
            ) : (
              <>
                Inspect additional URL
                <ArrowRight size={12} aria-hidden="true" />
              </>
            )}
          </button>
        </div>
      </form>

      <details
        id="inspection-diagnostics-section"
        open={defaultShowDebug || undefined}
        className="mt-4 rounded-lg border border-slate-200 bg-slate-50/70"
      >
        <summary className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs font-medium text-slate-600 cursor-pointer select-none hover:text-slate-900">
          <span>Diagnostics</span>
          <span className="text-[11px] font-normal text-slate-500">
            Status:{' '}
            <strong className="text-slate-700">
              {debugInfo?.status ??
                (normalizedInspectingUrl
                  ? 'loading'
                  : activeError
                    ? 'error'
                    : activeInspection
                      ? 'success'
                      : 'idle')}
            </strong>
          </span>
        </summary>
        <div
          id="inspection-debug-panel"
          className="border-t border-slate-200 bg-slate-900 p-3.5 text-[11px] font-mono text-slate-200 rounded-b-lg space-y-2"
        >
          <p className="font-sans text-[11px] font-semibold uppercase tracking-wide text-amber-300">
            Inspect URL Diagnostic Trace
          </p>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
            <div>
              <dt className="text-slate-400">Requested URL</dt>
              <dd className="break-all text-sky-300">
                {debugInfo?.requestedUrl ?? activeRequestedUrl ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">Actual fetched URL</dt>
              <dd className="break-all text-sky-300">
                {debugInfo?.fetchedUrl ?? activeInspection?.fetchedUrl ?? activeRequestedUrl ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">Response URL</dt>
              <dd className="break-all text-emerald-300">
                {debugInfo?.responseUrl ?? activeInspection?.responseUrl ?? activeRetrievedUrl ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">Active inspection tab URL</dt>
              <dd className="break-all text-amber-200">
                {normalizedActiveUrl ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">Request ID</dt>
              <dd className="break-all text-slate-100">
                {debugInfo?.requestId ?? activeInspection?.requestId ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">Cache hit or miss</dt>
              <dd className="text-slate-100">
                {debugInfo?.cacheStatus ?? (activeInspection ? 'hit' : 'none')}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">Request timestamp</dt>
              <dd className="break-all text-slate-100">
                {debugInfo?.requestedAt ?? activeInspection?.requestedAt ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-400">Response timestamp</dt>
              <dd className="break-all text-slate-100">
                {debugInfo?.respondedAt ?? activeInspection?.respondedAt ?? activeInspection?.inspectedAt ?? '—'}
              </dd>
            </div>
          </dl>
          {debugInfo?.note && (
            <p className="border-t border-slate-700 pt-1.5 font-sans text-[11px] text-slate-300 break-words">
              Note: {debugInfo.note}
            </p>
          )}
          {debugHistory.length > 1 && (
            <div className="border-t border-slate-700 pt-1.5">
              <p className="mb-1 text-slate-400">Recent trace ({debugHistory.length}):</p>
              <ul className="space-y-0.5 text-[10px] text-slate-300">
                {debugHistory.slice(-5).map((entry, idx) => (
                  <li key={`${entry.requestId ?? 'evt'}-${idx}`} className="break-all">
                    [{entry.status}/{entry.cacheStatus}] {entry.requestId ?? 'no-id'} · req={entry.requestedUrl ?? '—'} → tab={entry.activeTabUrl ?? '—'}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
