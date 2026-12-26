import { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Info,
  ShieldAlert
} from 'lucide-react';
import {
  formatFallbackGuideMarkdown,
  slugifyAppName
} from '../../shared/fallbackGuide';
import type {
  EvidenceBasedFallbackGuide,
  FallbackGuideItem
} from '../../shared/types';
import { safeExternalHref } from '../api/client';
import { EpistemicBadge } from './EpistemicBadge';
import { StartHereSection } from './StartHereSection';

interface Props {
  guide: EvidenceBasedFallbackGuide;
  onSelectSource?: (url: string) => void;
}

function copyTextFallback(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function GuideExportButtons({
  markdown,
  filename
}: {
  markdown: string;
  filename: string;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const handleCopyGuide = async () => {
    setCopyError(null);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(markdown);
      } else if (!copyTextFallback(markdown)) {
        throw new Error('Clipboard unavailable');
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      if (copyTextFallback(markdown)) {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      } else {
        setCopyError('Could not copy automatically. Use Export Markdown instead.');
      }
    }
  };

  const handleExportMarkdown = () => {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleCopyGuide()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-50 cursor-pointer whitespace-nowrap"
        >
          {copied ? (
            <>
              <Check size={13} className="text-emerald-600" aria-hidden="true" />
              Copied
            </>
          ) : (
            <>
              <Copy size={13} aria-hidden="true" />
              Copy Guide
            </>
          )}
        </button>
        <button
          type="button"
          onClick={handleExportMarkdown}
          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 cursor-pointer whitespace-nowrap"
        >
          <Download size={13} aria-hidden="true" />
          Export Markdown
        </button>
      </div>
      {copyError && (
        <p role="alert" className="text-xs text-rose-700">
          {copyError}
        </p>
      )}
    </div>
  );
}

function FallbackSection({
  title,
  subtitle,
  items,
  isEstimateSection = false
}: {
  title: string;
  subtitle?: string;
  items: FallbackGuideItem[];
  isEstimateSection?: boolean;
}) {
  return (
    <div className="min-w-0 space-y-2.5">
      <div>
        <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
        {subtitle && <p className="text-xs text-slate-500">{subtitle}</p>}
      </div>
      <div
        className={`divide-y divide-slate-100 rounded-lg border ${
          isEstimateSection ? 'border-amber-200 bg-amber-50/30' : 'border-slate-200 bg-white'
        }`}
      >
        {items.map((item) => {
          const sourceHref = item.sourceUrl ? safeExternalHref(item.sourceUrl) : null;
          const suggestedHref = item.suggestedUrl ? safeExternalHref(item.suggestedUrl) : null;
          return (
            <div key={item.key} className="min-w-0 p-3.5 space-y-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="min-w-0 break-words text-xs font-semibold text-slate-900">
                  {item.label}
                </span>
                <EpistemicBadge
                  status={item.evidenceKind === 'example_value' ? 'example_value' : item.status}
                />
              </div>
              <p
                className={`text-xs leading-relaxed break-words [overflow-wrap:anywhere] ${
                  item.status === 'conflicting'
                    ? 'font-medium text-rose-900'
                    : item.status === 'fact'
                      ? 'font-mono text-slate-900'
                      : item.status === 'navigation_link'
                        ? 'font-mono text-sky-900'
                        : item.status === 'example_value'
                          ? 'font-mono text-amber-950'
                          : item.status === 'estimate'
                            ? 'text-amber-950'
                            : item.status === 'recommendation'
                              ? 'text-indigo-950'
                              : 'text-slate-600'
                }`}
              >
                {item.value}
              </p>

              {item.conflicts && item.conflicts.length > 0 ? (
                <ul className="space-y-1.5 pt-1">
                  {item.conflicts.map((conflict, cIdx) => {
                    const cHref = safeExternalHref(conflict.sourceUrl);
                    return (
                      <li
                        key={`${conflict.sourceUrl}-${cIdx}`}
                        className="min-w-0 rounded border border-rose-200 bg-rose-50/50 p-2.5 space-y-1 text-[11px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-rose-900">
                            Conflicting claim #{cIdx + 1}:{' '}
                            <code className="font-mono">{conflict.value}</code>
                          </span>
                        </div>
                        <blockquote className="border-l-2 border-rose-300 pl-2 text-slate-700 leading-relaxed break-words [overflow-wrap:anywhere]">
                          “{conflict.evidenceQuote}”
                        </blockquote>
                        {cHref && (
                          <a
                            href={cHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-indigo-700 hover:underline"
                          >
                            <span className="min-w-0 break-all">{cHref}</span>
                            <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                          </a>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : item.scopeEvidence && item.scopeEvidence.length > 0 ? (
                <ul className="space-y-1.5 pt-1">
                  {item.scopeEvidence.map((se) => {
                    const seHref = safeExternalHref(se.sourceUrl);
                    return (
                      <li
                        key={`${se.scope}-${se.sourceUrl}`}
                        className="min-w-0 rounded border border-slate-200 bg-slate-50/70 p-2.5 space-y-1 text-[11px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <code className="break-all font-mono font-semibold text-slate-900">
                            {se.scope}
                          </code>
                          <span
                            className={`text-[11px] font-medium whitespace-nowrap ${
                              se.evidenceKind === 'example_value'
                                ? 'text-amber-800'
                                : 'text-emerald-700'
                            }`}
                          >
                            {se.evidenceKind === 'example_value' ? 'Example only' : 'Individual quote'}
                          </span>
                        </div>
                        <blockquote className="border-l-2 border-emerald-300 pl-2 text-slate-700 leading-relaxed break-words [overflow-wrap:anywhere]">
                          “{se.evidenceSnippet}”
                        </blockquote>
                        {seHref && (
                          <a
                            href={seHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-indigo-700 hover:underline"
                          >
                            <span className="min-w-0 break-all">{seHref}</span>
                            <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                          </a>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                item.evidenceQuote && (
                  <blockquote className="border-l-2 border-emerald-300 bg-emerald-50/40 pl-2.5 py-1 text-[11px] leading-relaxed text-slate-700 break-words [overflow-wrap:anywhere]">
                    “{item.evidenceQuote}”
                  </blockquote>
                )
              )}

              {item.note && (
                <p className="text-[11px] leading-relaxed text-slate-500 break-words">{item.note}</p>
              )}

              {sourceHref && !(item.scopeEvidence && item.scopeEvidence.length > 0) && (
                <p className="text-[11px] text-slate-500 break-all">
                  Source:{' '}
                  <a
                    href={sourceHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex max-w-full items-center gap-1 break-all font-mono text-indigo-700 hover:underline"
                  >
                    <span className="min-w-0 break-all">{sourceHref}</span>
                    <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                  </a>
                </p>
              )}

              {item.nextAction && (
                <div className="pt-1 text-[11px] leading-relaxed text-slate-700 space-y-0.5">
                  <p className="break-words">
                    <span className="font-semibold text-slate-900">Next action:</span>{' '}
                    {item.nextAction}
                  </p>
                  {suggestedHref && (
                    <a
                      href={suggestedHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex max-w-full items-center gap-1 break-all font-mono text-indigo-700 hover:underline"
                    >
                      <ArrowUpRight size={11} className="shrink-0" aria-hidden="true" />
                      <span className="min-w-0 break-all">{suggestedHref}</span>
                    </a>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function FallbackGuideView({ guide, onSelectSource }: Props) {
  const markdown = formatFallbackGuideMarkdown(guide);

  return (
    <section
      id="evidence-based-fallback-guide"
      className="min-w-0 overflow-hidden rounded-xl border border-indigo-200 bg-white p-4 sm:p-8 space-y-6 scroll-mt-6"
    >
      <div className="flex flex-col gap-4 border-b border-slate-100 pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-700">
              <FileText size={13} aria-hidden="true" />
              {guide.label}
            </span>
          </div>
          <h2 className="break-words text-xl sm:text-2xl font-bold tracking-tight text-slate-900">
            {guide.appName} — OAuth Onboarding Guide
          </h2>
          <p className="max-w-3xl text-xs leading-relaxed text-slate-600">{guide.disclaimer}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs text-slate-600 tabular-nums">
            <span>
              <strong className="text-slate-900">{guide.pagesInspectedCount}</strong> page
              {guide.pagesInspectedCount === 1 ? '' : 's'} inspected (
              {guide.additionalPagesInspectedCount} additional of max {guide.maxAdditionalPages})
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span>
              <strong className="text-emerald-700">{guide.uniqueClaimsVerified}</strong> of{' '}
              {guide.totalChecklistClaims} normative claims verified
            </span>
            {guide.conflictingClaimsCount && guide.conflictingClaimsCount > 0 && (
              <>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="text-rose-700 font-medium">
                  {guide.conflictingClaimsCount} conflicting
                </span>
              </>
            )}
            {guide.pagesFailed.length > 0 && (
              <>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="text-rose-700">
                  {guide.pagesFailed.length} page{guide.pagesFailed.length === 1 ? '' : 's'} failed
                </span>
              </>
            )}
          </div>
        </div>

        <GuideExportButtons
          markdown={markdown}
          filename={`${slugifyAppName(guide.appName)}-oauth-fallback-guide.md`}
        />
      </div>

      <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-950">
        <Info size={15} className="mt-0.5 shrink-0 text-amber-700" aria-hidden="true" />
        <p className="min-w-0 leading-relaxed">
          This guide is assembled deterministically from official documentation snippets below — it is{' '}
          <strong>not AI-generated research</strong>. Example API response values are separated from
          guaranteed requirements, and missing details are marked <strong>Unknown</strong> with a
          next action.
        </p>
      </div>

      <StartHereSection startHere={guide.startHere} />

      <div className="space-y-6">
        <FallbackSection
          title="1. App Registration"
          subtitle="Console registration steps and credential creation are never fabricated."
          items={guide.sections.appRegistration}
        />
        <FallbackSection
          title="2. OAuth Configuration"
          subtitle="Grant types, endpoints, PKCE, redirect URI rules, and token lifecycle backed by verbatim quotes."
          items={guide.sections.oauthConfiguration}
        />
        <FallbackSection
          title="3. Permissions & Scopes"
          subtitle="Every documented scope requires its own individual supporting quote."
          items={guide.sections.permissions}
        />
        <FallbackSection
          title="4. Production Access (Separate from Marketplace & Admin Consent)"
          subtitle="Dev/sandbox to production OAuth access requirements are tracked separately from marketplace listings."
          items={guide.sections.productionAccess}
        />
        <FallbackSection
          title="5. Approval Requirements (Marketplace Listing & Admin Consent)"
          subtitle="Vendor-side marketplace listing approval, external review timelines, and customer administrator consent are kept separate."
          items={guide.sections.approvalRequirements}
        />
        <FallbackSection
          title="6. Effort Estimates (Task-Based; Separate from Approval Wait Time)"
          subtitle="Engineering build estimates are based on explicit task assumptions; external provider approval queues are tracked separately."
          items={guide.sections.effortEstimates}
          isEstimateSection
        />
        <FallbackSection
          title="7. Blockers & Unknowns"
          subtitle="Unverified requirements, next actions, dependencies, and failed page retrievals to resolve before shipping."
          items={guide.sections.blockers}
        />
      </div>

      <div className="border-t border-slate-100 pt-5 space-y-3">
        <h3 className="text-sm font-semibold text-slate-900">
          Inspected Sources ({guide.sources.length})
        </h3>
        {guide.sources.length > 0 ? (
          <ul className="space-y-1.5 text-xs">
            {guide.sources.map((src) => {
              const href = safeExternalHref(src.inspectedUrl);
              return (
                <li
                  key={src.inspectedUrl}
                  className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 rounded-md border border-slate-100 bg-slate-50/60 px-3 py-2"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {src.pageTitle && (
                        <span className="break-words font-medium text-slate-800">{src.pageTitle}</span>
                      )}
                      {onSelectSource && (
                        <button
                          type="button"
                          onClick={() => onSelectSource(src.inspectedUrl)}
                          className="text-[11px] font-medium text-indigo-700 hover:underline cursor-pointer"
                        >
                          View inspection details
                        </button>
                      )}
                    </div>
                    {href && (
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-slate-600 hover:text-indigo-700 hover:underline"
                      >
                        <span className="min-w-0 break-all">{href}</span>
                        <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                      </a>
                    )}
                  </div>
                  <span className="shrink-0 text-[11px] text-slate-600 tabular-nums">
                    HTTP {src.httpStatus} ·{' '}
                    <strong className={src.attributedClaimsCount > 0 ? 'text-emerald-700' : 'text-slate-600'}>
                      {src.attributedClaimsCount} unique claim{src.attributedClaimsCount === 1 ? '' : 's'}
                    </strong>
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-xs text-slate-500">No documentation pages could be retrieved.</p>
        )}

        {guide.documentedNavigationLinks && guide.documentedNavigationLinks.length > 0 && (
          <div className="rounded-lg border border-sky-200 bg-sky-50/50 p-3.5 text-xs text-slate-800 space-y-2">
            <p className="font-semibold text-sky-900">
              Documented navigation links ({guide.documentedNavigationLinks.length})
            </p>
            <ul className="space-y-1.5">
              {guide.documentedNavigationLinks.map((nav) => {
                const navHref = safeExternalHref(nav.url);
                return (
                  <li key={nav.url} className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-medium text-slate-900">{nav.label}</span>
                      <span className="text-[11px] font-medium text-sky-700 whitespace-nowrap">
                        Documented Navigation Link
                      </span>
                    </div>
                    {navHref && (
                      <a
                        href={navHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-indigo-700 hover:underline"
                      >
                        <span className="min-w-0 break-all">{navHref}</span>
                        <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
                      </a>
                    )}
                    <p className="text-[11px] text-slate-600">{nav.note}</p>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {guide.pagesFailed.length > 0 && (
          <div className="rounded-lg border border-rose-200 bg-rose-50/60 p-3.5 text-xs text-rose-900 space-y-1.5">
            <p className="inline-flex items-center gap-1.5 font-semibold">
              {guide.pagesFailed.length === guide.pagesAttempted.length ? (
                <ShieldAlert size={13} aria-hidden="true" />
              ) : (
                <AlertTriangle size={13} aria-hidden="true" />
              )}
              Failed page retrievals ({guide.pagesFailed.length})
            </p>
            <ul className="list-disc space-y-0.5 pl-4">
              {guide.pagesFailed.map((f) => (
                <li key={f.url} className="break-all [overflow-wrap:anywhere]">
                  <span className="font-mono text-[11px]">{f.url}</span>: {f.error}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
