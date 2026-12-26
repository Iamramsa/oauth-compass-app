import { useMemo, useRef, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpLeft,
  BookOpen,
  Check,
  ChevronLeft,
  Code2,
  Copy,
  ExternalLink,
  ShieldCheck,
  Terminal
} from 'lucide-react';
import type { IntegrationGuide, OfficialLink, SourceDocType } from '../../shared/types';
import {
  computeEvidenceCoverage,
  getEffectiveClaimStatus,
  getProviderDomain,
  resolveClaimSources
} from '../../shared/evidence';
import { formatCuratedGuideMarkdown, slugifyAppName } from '../../shared/fallbackGuide';
import { safeExternalHref } from '../api/client';
import { EpistemicBadge } from './EpistemicBadge';
import { GuideExportButtons } from './FallbackGuideView';

interface Props {
  guide: IntegrationGuide;
  onBack: () => void;
}

const DOC_TYPE_META: Record<
  SourceDocType,
  { label: string; shortLabel: string; colorClass: string; Icon: typeof BookOpen }
> = {
  'Official Docs': {
    label: 'Official Documentation',
    shortLabel: 'Official Docs',
    colorClass: 'text-indigo-700',
    Icon: BookOpen
  },
  'API Reference': {
    label: 'API Reference',
    shortLabel: 'API Ref',
    colorClass: 'text-sky-700',
    Icon: Code2
  },
  'Policy / Verification': {
    label: 'Provider Policy',
    shortLabel: 'Policy',
    colorClass: 'text-amber-800',
    Icon: ShieldCheck
  },
  'Developer Console': {
    label: 'Developer Console',
    shortLabel: 'Console',
    colorClass: 'text-slate-700',
    Icon: Terminal
  }
};

const FILTER_OPTIONS: Array<{ value: 'all' | SourceDocType; label: string }> = [
  { value: 'all', label: 'All sources' },
  { value: 'Official Docs', label: 'Official Docs' },
  { value: 'API Reference', label: 'API Reference' },
  { value: 'Policy / Verification', label: 'Provider Policy' }
];

function coverageBarColor(percent: number): string {
  if (percent >= 80) return 'bg-emerald-600';
  if (percent >= 50) return 'bg-amber-500';
  return 'bg-slate-500';
}

function CopyableCode({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failures in restricted frames
    }
  };

  return (
    <span className="inline-flex max-w-full items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs text-slate-800">
      <span className="break-all">{value}</span>
      <button
        type="button"
        onClick={handleCopy}
        title="Copy to clipboard"
        aria-label={`Copy ${value}`}
        className="shrink-0 text-slate-400 transition-colors hover:text-slate-700 cursor-pointer"
      >
        {copied ? <Check size={13} className="text-emerald-600" /> : <Copy size={13} />}
      </button>
    </span>
  );
}

function ClaimSources({
  sourceIds,
  sourceMap,
  sourceNote,
  onJumpToSource,
  compact = false
}: {
  sourceIds?: string[];
  sourceMap: Map<string, OfficialLink>;
  sourceNote?: string;
  onJumpToSource: (sourceId: string) => void;
  compact?: boolean;
}) {
  const resolved = resolveClaimSources(sourceIds, sourceMap);
  if (resolved.length === 0 && !sourceNote) return null;

  return (
    <div className={`${compact ? 'mt-1.5' : 'mt-2.5'} space-y-1 text-xs leading-relaxed text-slate-500`}>
      {resolved.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="font-medium text-slate-600">
            {resolved.length === 1 ? 'Supporting source:' : 'Supporting sources:'}
          </span>
          <ul className="space-y-1">
            {resolved.map((link) => {
              const href = safeExternalHref(link.url);
              if (!href) return null;
              const meta = DOC_TYPE_META[link.docType];
              return (
                <li key={link.id} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <button
                    type="button"
                    onClick={() => onJumpToSource(link.id)}
                    className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:text-indigo-900 hover:underline text-left cursor-pointer"
                    title="Jump to source card"
                  >
                    <ArrowDownRight size={11} className="shrink-0" aria-hidden="true" />
                    <span>{link.title}</span>
                  </button>
                  <span aria-hidden="true" className="text-slate-300">·</span>
                  <span className={`font-medium ${meta.colorClass}`}>{meta.shortLabel}</span>
                  <span aria-hidden="true" className="text-slate-300">·</span>
                  <span className="text-slate-500">{getProviderDomain(href)}</span>
                  {link.lastChecked && (
                    <>
                      <span aria-hidden="true" className="text-slate-300">·</span>
                      <span className="tabular-nums">Checked {link.lastChecked}</span>
                    </>
                  )}
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Open ${link.title} on ${getProviderDomain(href)}`}
                    title={`Open ${href}`}
                    className="inline-flex items-center text-slate-400 transition-colors hover:text-indigo-700"
                  >
                    <ExternalLink size={11} aria-hidden="true" />
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {sourceNote && <p className="text-slate-500">{sourceNote}</p>}
    </div>
  );
}

const RAIL_LINKS = [
  { href: '#effort', label: '01. Difficulty & Effort' },
  { href: '#prerequisites', label: '02. Prerequisites' },
  { href: '#steps', label: '03. OAuth Setup Steps' },
  { href: '#redirects-scopes', label: '04. Redirects & Scopes' },
  { href: '#verification', label: '05. Verification & Approval' },
  { href: '#blockers', label: '06. Potential Blockers' },
  { href: '#agent-human', label: '07. Agent vs. Human' },
  { href: '#sources', label: '08. Sources & Evidence' },
  { href: '#confidence', label: '09. Coverage & Status' }
];

const SEVERITY_LABEL: Record<'high' | 'medium' | 'low', string> = {
  high: 'text-rose-700',
  medium: 'text-amber-700',
  low: 'text-slate-600'
};

export function GuideDetailView({ guide, onBack }: Props) {
  const [sourceFilter, setSourceFilter] = useState<'all' | SourceDocType>('all');
  const [highlightedSourceId, setHighlightedSourceId] = useState<string | null>(null);
  const [highlightedClaimId, setHighlightedClaimId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  const coverage = useMemo(() => computeEvidenceCoverage(guide), [guide]);
  const { sourceMap, claimsBySourceId } = coverage;
  const exportMarkdown = useMemo(() => formatCuratedGuideMarkdown(guide), [guide]);

  const docTypeCounts = useMemo(() => {
    const counts: Record<'all' | SourceDocType, number> = {
      all: guide.officialLinks.length,
      'Official Docs': 0,
      'API Reference': 0,
      'Policy / Verification': 0,
      'Developer Console': 0
    };
    for (const link of guide.officialLinks) {
      counts[link.docType] += 1;
    }
    return counts;
  }, [guide.officialLinks]);

  const filteredLinks = useMemo(() => {
    if (sourceFilter === 'all') return guide.officialLinks;
    return guide.officialLinks.filter((l) => l.docType === sourceFilter);
  }, [guide.officialLinks, sourceFilter]);

  const triggerHighlight = (kind: 'source' | 'claim', id: string) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    if (kind === 'source') {
      setHighlightedSourceId(id);
      setHighlightedClaimId(null);
    } else {
      setHighlightedClaimId(id);
      setHighlightedSourceId(null);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedSourceId(null);
      setHighlightedClaimId(null);
    }, 2600);
  };

  const handleJumpToSource = (sourceId: string) => {
    if (sourceFilter !== 'all') {
      setSourceFilter('all');
    }
    triggerHighlight('source', sourceId);
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`source-${sourceId}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  const handleJumpToClaim = (anchorId: string) => {
    triggerHighlight('claim', anchorId);
    const el = document.getElementById(anchorId);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const claimHighlightClass = (id: string) =>
    highlightedClaimId === id
      ? 'rounded-lg bg-indigo-50/70 ring-2 ring-indigo-300 transition-colors -mx-3 px-3'
      : 'transition-colors';

  return (
    <div>
      <button
        type="button"
        onClick={onBack}
        className="mb-6 inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 cursor-pointer"
      >
        <ChevronLeft size={16} aria-hidden="true" />
        Back to all guides
      </button>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:items-start">
        <aside
          className="flex flex-wrap gap-1 lg:sticky lg:top-24 lg:flex-col"
          aria-label="Guide sections"
        >
          {RAIL_LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 whitespace-nowrap"
            >
              {link.label}
            </a>
          ))}
        </aside>

        <div className="space-y-6">
          <header className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className="mb-1 text-xs text-slate-500">
                  {guide.category} · Curated reference guide
                </p>
                <h1 className="text-3xl font-bold tracking-tight text-slate-900">
                  {guide.name} OAuth Guide
                </h1>
              </div>
              <div className="flex flex-col items-start gap-2 sm:items-end">
                <span className="text-sm font-semibold text-slate-800 whitespace-nowrap">
                  Difficulty: {guide.difficulty}
                </span>
                <GuideExportButtons
                  markdown={exportMarkdown}
                  filename={`${slugifyAppName(guide.name)}-oauth-guide.md`}
                />
              </div>
            </div>

            <p className="mb-6 max-w-2xl text-base text-slate-600">{guide.tagline}</p>

            <div className="space-y-3 border-t border-slate-100 pt-4">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-600">
                {coverage.latestCheckedDate && (
                  <>
                    <span className="tabular-nums">
                      Sources checked: <strong className="text-slate-900">{coverage.latestCheckedDate}</strong>
                    </span>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                  </>
                )}
                <span>
                  Evidence quality:{' '}
                  <strong className="text-slate-900 tabular-nums">
                    {coverage.evidenceQualityPercent}% (
                    {coverage.evidenceQualityPercent >= 80
                      ? 'High'
                      : coverage.evidenceQualityPercent >= 40
                        ? 'Medium'
                        : 'Low'}
                    )
                  </strong>
                </span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="tabular-nums">
                  {coverage.factCount} documented facts · {coverage.estimateCount} estimates · {coverage.unverifiedCount} unverified
                </span>
              </div>

              {/* Source coverage indicator */}
              <div>
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-slate-700">Source coverage</span>
                  <span className="tabular-nums text-slate-600">
                    <strong className="text-slate-900">
                      {coverage.claimsWithSources} of {coverage.totalClaims}
                    </strong>{' '}
                    claims linked to supporting sources ({coverage.coveragePercent}%)
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
                  role="progressbar"
                  aria-label="Source coverage percentage"
                  aria-valuenow={coverage.coveragePercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${coverageBarColor(coverage.coveragePercent)}`}
                    style={{ width: `${coverage.coveragePercent}%` }}
                  />
                </div>
              </div>
            </div>
          </header>

          {/* 01. Difficulty & Estimated Effort */}
          <section id="effort" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <div id="claim-effort" className={`scroll-mt-28 py-1 ${claimHighlightClass('claim-effort')}`}>
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-semibold text-slate-900">
                  01. Difficulty &amp; Estimated Setup Effort
                </h2>
                <EpistemicBadge status={getEffectiveClaimStatus(guide.estimatedEffort, sourceMap)} />
              </div>
              <p className="mb-2 text-base font-semibold text-slate-900">
                {guide.estimatedEffort.summary}
              </p>
              <p className="text-sm leading-relaxed text-slate-600">
                {guide.estimatedEffort.breakdown}
              </p>
              <ClaimSources
                sourceIds={guide.estimatedEffort.sourceIds}
                sourceMap={sourceMap}
                sourceNote={guide.estimatedEffort.sourceNote}
                onJumpToSource={handleJumpToSource}
              />
            </div>

            <div
              id="claim-oauth-model"
              className={`mt-6 scroll-mt-28 border-t border-slate-100 pt-5 ${claimHighlightClass('claim-oauth-model')}`}
            >
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-800">OAuth endpoints &amp; token model</h3>
                <EpistemicBadge status={getEffectiveClaimStatus(guide.oauthModel, sourceMap)} />
              </div>
              <dl className="grid grid-cols-1 gap-x-8 gap-y-5 sm:grid-cols-2">
                <div>
                  <dt className="mb-1.5 text-xs font-medium text-slate-500">Authorize Endpoint</dt>
                  <dd><CopyableCode value={guide.oauthModel.authorizeEndpoint} /></dd>
                </div>
                <div>
                  <dt className="mb-1.5 text-xs font-medium text-slate-500">Token Endpoint</dt>
                  <dd><CopyableCode value={guide.oauthModel.tokenEndpoint} /></dd>
                </div>
                <div>
                  <dt className="mb-1 text-xs font-medium text-slate-500">PKCE Support</dt>
                  <dd className="text-sm leading-relaxed text-slate-800">{guide.oauthModel.pkceSupport}</dd>
                </div>
                <div>
                  <dt className="mb-1 text-xs font-medium text-slate-500">Token Lifecycle</dt>
                  <dd className="text-sm leading-relaxed text-slate-800">{guide.oauthModel.tokenLifecycle}</dd>
                </div>
              </dl>
              <ClaimSources
                sourceIds={guide.oauthModel.sourceIds}
                sourceMap={sourceMap}
                sourceNote={guide.oauthModel.sourceNote}
                onJumpToSource={handleJumpToSource}
              />
            </div>
          </section>

          {/* 02. Prerequisites */}
          <section id="prerequisites" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <h2 className="mb-4 text-lg font-semibold text-slate-900">
              02. Prerequisites &amp; Account Requirements
            </h2>
            <ul className="divide-y divide-slate-100">
              {guide.prerequisites.map((req, idx) => {
                const anchorId = `claim-prereq-${idx}`;
                return (
                  <li
                    key={idx}
                    id={anchorId}
                    className={`scroll-mt-28 py-4 first:pt-0 last:pb-0 ${claimHighlightClass(anchorId)}`}
                  >
                    <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">{req.text}</h3>
                      <EpistemicBadge status={getEffectiveClaimStatus(req, sourceMap)} />
                    </div>
                    {req.detail && (
                      <p className="text-sm leading-relaxed text-slate-600">{req.detail}</p>
                    )}
                    <ClaimSources
                      sourceIds={req.sourceIds}
                      sourceMap={sourceMap}
                      sourceNote={req.sourceNote}
                      onJumpToSource={handleJumpToSource}
                    />
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 03. Configuration Steps */}
          <section id="steps" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <h2 className="mb-4 text-lg font-semibold text-slate-900">
              03. Step-by-Step OAuth Configuration
            </h2>
            <ol className="divide-y divide-slate-100">
              {guide.steps.map((step) => {
                const anchorId = `claim-step-${step.step}`;
                return (
                  <li
                    key={step.step}
                    id={anchorId}
                    className={`scroll-mt-28 py-4 first:pt-0 last:pb-0 ${claimHighlightClass(anchorId)}`}
                  >
                    <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className="text-sm font-semibold text-slate-900 tabular-nums">
                        Step {step.step}. {step.title}
                      </h3>
                      <EpistemicBadge status={getEffectiveClaimStatus(step, sourceMap)} />
                    </div>
                    {step.instruction.includes('\n- ') ? (
                      (() => {
                        const lines = step.instruction.split('\n');
                        const lead = lines[0] && !lines[0].startsWith('- ') ? lines[0] : null;
                        const bullets = lines
                          .filter((line) => line.startsWith('- '))
                          .map((line) => line.slice(2));
                        return (
                          <div className="mb-2.5 space-y-1.5 text-sm leading-relaxed text-slate-600">
                            {lead && <p>{lead}</p>}
                            <ul className="list-disc space-y-1 pl-5">
                              {bullets.map((bullet, bIdx) => (
                                <li key={bIdx}>{bullet}</li>
                              ))}
                            </ul>
                          </div>
                        );
                      })()
                    ) : (
                      <p className="mb-2.5 text-sm leading-relaxed text-slate-600">
                        {step.instruction}
                      </p>
                    )}
                    {step.endpointOrSetting && <CopyableCode value={step.endpointOrSetting} />}
                    <ClaimSources
                      sourceIds={step.sourceIds}
                      sourceMap={sourceMap}
                      sourceNote={step.sourceNote}
                      onJumpToSource={handleJumpToSource}
                    />
                  </li>
                );
              })}
            </ol>
          </section>

          {/* 04. Redirect URIs & Scopes */}
          <section id="redirects-scopes" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <h2 className="mb-4 text-lg font-semibold text-slate-900">
              04. Redirect URI &amp; Scope Requirements
            </h2>

            <h3 className="mb-2 text-sm font-semibold text-slate-800">Redirect URI rules</h3>
            <ul className="mb-8 divide-y divide-slate-100 border-b border-slate-100">
              {guide.redirectUriRules.map((rule, idx) => {
                const anchorId = `claim-redirect-${idx}`;
                return (
                  <li
                    key={idx}
                    id={anchorId}
                    className={`scroll-mt-28 py-3 text-sm text-slate-700 ${claimHighlightClass(anchorId)}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <span className="max-w-xl leading-relaxed">{rule.text}</span>
                      <EpistemicBadge status={getEffectiveClaimStatus(rule, sourceMap)} />
                    </div>
                    <ClaimSources
                      sourceIds={rule.sourceIds}
                      sourceMap={sourceMap}
                      sourceNote={rule.sourceNote}
                      onJumpToSource={handleJumpToSource}
                      compact
                    />
                  </li>
                );
              })}
            </ul>

            <h3 className="mb-3 text-sm font-semibold text-slate-800">Common agent scopes</h3>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-semibold text-slate-500">
                    <th className="py-2.5 pr-4">Scope</th>
                    <th className="py-2.5 pr-4">Purpose</th>
                    <th className="py-2.5 pr-4">Classification</th>
                    <th className="py-2.5">Evidence &amp; Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {guide.scopes.map((s, idx) => {
                    const anchorId = `claim-scope-${idx}`;
                    return (
                      <tr
                        key={s.scope}
                        id={anchorId}
                        className={`scroll-mt-28 align-top ${
                          highlightedClaimId === anchorId ? 'bg-indigo-50/70 transition-colors' : ''
                        }`}
                      >
                        <td className="py-3 pr-4"><CopyableCode value={s.scope} /></td>
                        <td className="py-3 pr-4 text-slate-700 leading-relaxed">{s.purpose}</td>
                        <td className="py-3 pr-4 text-slate-600">{s.classification}</td>
                        <td className="py-3">
                          <EpistemicBadge status={getEffectiveClaimStatus(s, sourceMap)} />
                          <ClaimSources
                            sourceIds={s.sourceIds}
                            sourceMap={sourceMap}
                            sourceNote={s.sourceNote}
                            onJumpToSource={handleJumpToSource}
                            compact
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* 05. Verification & Approval */}
          <section id="verification" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <h2 className="mb-4 text-lg font-semibold text-slate-900">
              05. Provider Verification &amp; Approval Requirements
            </h2>
            <ul className="divide-y divide-slate-100">
              {guide.verificationRequirements.map((v, idx) => {
                const anchorId = `claim-verif-${idx}`;
                return (
                  <li
                    key={idx}
                    id={anchorId}
                    className={`scroll-mt-28 py-4 first:pt-0 last:pb-0 ${claimHighlightClass(anchorId)}`}
                  >
                    <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <h3 className="text-sm font-semibold text-slate-900">{v.requirement}</h3>
                        {v.processType && (
                          <>
                            <span aria-hidden="true" className="text-slate-300">·</span>
                            <span className="text-xs font-medium text-slate-500">{v.processType}</span>
                          </>
                        )}
                      </div>
                      <EpistemicBadge status={getEffectiveClaimStatus(v, sourceMap)} />
                    </div>
                    <p className="text-sm text-slate-600">
                      <span className="font-medium text-slate-800">Applies when:</span> {v.appliesWhen}
                    </p>
                    <p className="mt-1 text-sm text-slate-600">
                      <span className="font-medium text-slate-800">Timeline / cost:</span> {v.timelineOrCost}
                    </p>
                    <ClaimSources
                      sourceIds={v.sourceIds}
                      sourceMap={sourceMap}
                      sourceNote={v.sourceNote}
                      onJumpToSource={handleJumpToSource}
                    />
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 06. Potential Blockers */}
          <section id="blockers" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <h2 className="mb-4 text-lg font-semibold text-slate-900">
              06. Potential Blockers
            </h2>
            <ul className="divide-y divide-slate-100">
              {guide.blockers.map((b, idx) => {
                const anchorId = `claim-blocker-${idx}`;
                return (
                  <li
                    key={idx}
                    id={anchorId}
                    className={`scroll-mt-28 py-4 first:pt-0 last:pb-0 ${claimHighlightClass(anchorId)}`}
                  >
                    <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">{b.title}</h3>
                        <span className={`text-xs font-medium capitalize ${SEVERITY_LABEL[b.severity]}`}>
                          {b.severity} impact
                        </span>
                      </div>
                      <EpistemicBadge status={getEffectiveClaimStatus(b, sourceMap)} />
                    </div>
                    <p className="text-sm text-slate-600">
                      <span className="font-medium text-slate-800">Impact:</span> {b.impact}
                    </p>
                    <p className="mt-1 text-sm text-slate-600">
                      <span className="font-medium text-slate-800">Mitigation:</span> {b.mitigation}
                    </p>
                    <ClaimSources
                      sourceIds={b.sourceIds}
                      sourceMap={sourceMap}
                      sourceNote={b.sourceNote}
                      onJumpToSource={handleJumpToSource}
                    />
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 07. AI Agent vs. Human */}
          <section id="agent-human" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <h2 className="mb-5 text-lg font-semibold text-slate-900">
              07. AI Agent vs. Human Action Split
            </h2>
            <div className="grid grid-cols-1 gap-8 sm:grid-cols-2">
              <div>
                <h3 className="mb-3 border-b border-slate-100 pb-2 text-sm font-semibold text-indigo-700">
                  What an AI agent can prepare
                </h3>
                <ul className="list-disc space-y-2.5 pl-4 text-sm leading-relaxed text-slate-600">
                  {guide.agentVsHuman.agentCanPrepare.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="mb-3 border-b border-slate-100 pb-2 text-sm font-semibold text-amber-800">
                  What requires human action
                </h3>
                <ul className="list-disc space-y-2.5 pl-4 text-sm leading-relaxed text-slate-600">
                  {guide.agentVsHuman.humanMustExecute.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            </div>
          </section>

          {/* 08. Sources & Evidence Index */}
          <section id="sources" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-lg font-semibold text-slate-900">
                08. Sources &amp; Evidence Index
              </h2>
              <span className="text-xs text-slate-500 tabular-nums">
                {coverage.totalSourceCount} sources · {coverage.checkedSourceCount} checked
              </span>
            </div>

            <p className="mb-4 text-sm text-slate-600">
              Every documented fact links to one or more cards below. Click any claim reference on a card to jump back to the exact section it supports.
            </p>

            {/* Category filter tabs */}
            <div className="mb-5 flex flex-wrap gap-1 border-b border-slate-100 pb-3" role="tablist" aria-label="Filter sources by type">
              {FILTER_OPTIONS.map((opt) => {
                const count = docTypeCounts[opt.value];
                const isActive = sourceFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    disabled={opt.value !== 'all' && count === 0}
                    onClick={() => setSourceFilter(opt.value)}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors tabular-nums cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                      isActive
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    {opt.label} ({count})
                  </button>
                );
              })}
            </div>

            <div className="space-y-4">
              {filteredLinks.map((link) => {
                const href = safeExternalHref(link.url);
                if (!href) return null;
                const domain = getProviderDomain(href);
                const meta = DOC_TYPE_META[link.docType];
                const TypeIcon = meta.Icon;
                const supportedClaims = claimsBySourceId.get(link.id) ?? [];
                const isHighlighted = highlightedSourceId === link.id;

                return (
                  <article
                    key={link.id}
                    id={`source-${link.id}`}
                    className={`scroll-mt-28 rounded-lg border p-4 sm:p-5 transition-all ${
                      isHighlighted
                        ? 'border-indigo-500 bg-indigo-50/40 ring-2 ring-indigo-200'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className={`inline-flex items-center gap-1.5 font-semibold ${meta.colorClass}`}>
                        <TypeIcon size={13} aria-hidden="true" />
                        {meta.label}
                      </span>
                      <span className="tabular-nums text-slate-500">
                        {link.lastChecked ? `Checked ${link.lastChecked}` : 'Check date not recorded'}
                      </span>
                    </div>

                    <h3 className="mb-1 text-sm font-semibold text-slate-900">{link.title}</h3>

                    <div className="mb-3 space-y-0.5 text-xs">
                      <p className="text-slate-500">
                        Provider domain: <strong className="font-medium text-slate-700">{domain}</strong>
                      </p>
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-full items-start gap-1 break-all font-mono text-[11px] text-indigo-700 hover:text-indigo-900 hover:underline"
                      >
                        <span>{href}</span>
                        <ExternalLink size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                      </a>
                    </div>

                    <p className="mb-3 text-sm leading-relaxed text-slate-700">
                      <span className="font-medium text-slate-900">Why this source matters:</span>{' '}
                      {link.whyItMatters}
                    </p>

                    <div className="border-t border-slate-100 pt-3 text-xs">
                      {supportedClaims.length > 0 ? (
                        <div>
                          <p className="mb-1.5 font-medium text-slate-600 tabular-nums">
                            Supports {supportedClaims.length}{' '}
                            {supportedClaims.length === 1 ? 'claim' : 'claims'}:
                          </p>
                          <ul className="flex flex-col gap-1">
                            {supportedClaims.map((claim) => (
                              <li key={claim.anchorId}>
                                <button
                                  type="button"
                                  onClick={() => handleJumpToClaim(claim.anchorId)}
                                  className="inline-flex items-baseline gap-1.5 text-left text-slate-700 transition-colors hover:text-indigo-700 cursor-pointer"
                                >
                                  <ArrowUpLeft size={11} className="shrink-0 translate-y-0.5 text-slate-400" aria-hidden="true" />
                                  <span className="font-medium text-slate-500 whitespace-nowrap">{claim.sectionLabel}</span>
                                  <span aria-hidden="true" className="text-slate-300">·</span>
                                  <span className="hover:underline">{claim.title}</span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : (
                        <p className="text-slate-500">
                          Reference resource · Not directly cited as proof for an individual claim.
                        </p>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          {/* 09. Source Coverage & Evidence Quality */}
          <section id="confidence" className="scroll-mt-24 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold text-slate-900">
                09. Source Coverage &amp; Evidence Quality
              </h2>
              <span className="text-xs font-medium text-slate-600 tabular-nums">
                {coverage.factCount} documented claims · {coverage.estimateCount} estimate{coverage.estimateCount === 1 ? '' : 's'} · {coverage.unverifiedCount} unverified
              </span>
            </div>

            {/* Two separate dynamic indicators */}
            <div className="mb-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="rounded-lg border border-slate-100 bg-slate-50/70 p-4">
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                  <span className="font-medium text-slate-800">Source coverage</span>
                  <span className="font-semibold text-slate-900 tabular-nums">
                    {coverage.claimsWithSources} / {coverage.totalClaims} ({coverage.coveragePercent}%)
                  </span>
                </div>
                <div
                  className="h-2 w-full overflow-hidden rounded-full bg-slate-200/70"
                  role="progressbar"
                  aria-label="Source coverage percentage"
                  aria-valuenow={coverage.coveragePercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full rounded-full ${coverageBarColor(coverage.coveragePercent)}`}
                    style={{ width: `${coverage.coveragePercent}%` }}
                  />
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-600 tabular-nums">
                  Percentage of all claims with at least one linked source ({coverage.checkedSourceCount} of {coverage.totalSourceCount} listed sources have a recorded check date
                  {coverage.latestCheckedDate ? `; latest: ${coverage.latestCheckedDate}` : ''}).
                </p>
              </div>

              <div className="rounded-lg border border-slate-100 bg-slate-50/70 p-4">
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                  <span className="font-medium text-slate-800">Evidence quality</span>
                  <span className="font-semibold text-slate-900 tabular-nums">
                    {coverage.directlySupportedCount} / {coverage.factCount} ({coverage.evidenceQualityPercent}%)
                  </span>
                </div>
                <div
                  className="h-2 w-full overflow-hidden rounded-full bg-slate-200/70"
                  role="progressbar"
                  aria-label="Evidence quality percentage"
                  aria-valuenow={coverage.evidenceQualityPercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full rounded-full ${coverageBarColor(coverage.evidenceQualityPercent)}`}
                    style={{ width: `${coverage.evidenceQualityPercent}%` }}
                  />
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-600">
                  Percentage of documented claims with a direct supporting passage covering the full claim (excludes engineering estimates).
                </p>
              </div>
            </div>

            {/* Three evidence states summary */}
            <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-emerald-200/80 bg-emerald-50/50 p-3.5">
                <p className="text-xs font-semibold text-emerald-800">Directly supported</p>
                <p className="mt-0.5 text-xl font-semibold text-emerald-900 tabular-nums">
                  {coverage.directlySupportedCount}
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-emerald-900/80">
                  Stored source passage explicitly supports the full claim.
                </p>
              </div>
              <div className="rounded-lg border border-amber-200/80 bg-amber-50/50 p-3.5">
                <p className="text-xs font-semibold text-amber-800">Indirectly supported</p>
                <p className="mt-0.5 text-xl font-semibold text-amber-900 tabular-nums">
                  {coverage.indirectlySupportedCount}
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-amber-900/80">
                  Relevant source linked, but no direct passage establishes the full claim.
                </p>
              </div>
              <div className="rounded-lg border border-rose-200/80 bg-rose-50/50 p-3.5">
                <p className="text-xs font-semibold text-rose-800">Unverified</p>
                <p className="mt-0.5 text-xl font-semibold text-rose-900 tabular-nums">
                  {coverage.unverifiedEvidenceCount}
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-rose-900/80">
                  No adequate supporting evidence found yet.
                </p>
              </div>
            </div>

            <p className="mb-5 rounded-md border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs leading-relaxed text-slate-600">
              HTTP 200 responses, successful page fetches, source check dates, and source links alone are never counted as proof that a claim is verified. A claim is marked <strong>Directly supported</strong> only when every part of it is backed by a recorded supporting passage.
            </p>

            {/* Unverified claims list */}
            {coverage.unverifiedClaims.length > 0 && (
              <div className="mb-5 rounded-lg border border-rose-200 bg-rose-50/40 p-4">
                <h3 className="mb-2 text-sm font-semibold text-rose-900 tabular-nums">
                  Unverified claims ({coverage.unverifiedClaims.length}) — missing evidence
                </h3>
                <ul className="space-y-2.5 text-xs">
                  {coverage.unverifiedClaims.map((item) => (
                    <li key={item.anchorId} className="border-t border-rose-100 pt-2.5 first:border-t-0 first:pt-0">
                      <button
                        type="button"
                        onClick={() => handleJumpToClaim(item.anchorId)}
                        className="inline-flex flex-wrap items-baseline gap-1.5 text-left font-medium text-rose-900 hover:underline cursor-pointer"
                      >
                        <span className="text-rose-700 whitespace-nowrap">{item.sectionLabel}</span>
                        <span aria-hidden="true" className="text-rose-300">·</span>
                        <span>{item.title}</span>
                      </button>
                      <p className="mt-1 leading-relaxed text-slate-700">
                        <span className="font-medium text-slate-900">Missing evidence:</span>{' '}
                        {item.missingEvidence}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Engineering estimates kept separate from documented facts */}
            {coverage.estimates.length > 0 && (
              <div className="mb-5 rounded-lg border border-slate-200 bg-slate-50/60 p-4">
                <h3 className="mb-2 text-sm font-semibold text-slate-900 tabular-nums">
                  Engineering estimates ({coverage.estimates.length}) — separate from documented facts
                </h3>
                <ul className="space-y-2 text-xs">
                  {coverage.estimates.map((est) => (
                    <li key={est.anchorId}>
                      <button
                        type="button"
                        onClick={() => handleJumpToClaim(est.anchorId)}
                        className="inline-flex flex-wrap items-baseline gap-1.5 text-left font-medium text-slate-900 hover:text-indigo-700 hover:underline cursor-pointer"
                      >
                        <span className="text-slate-500 whitespace-nowrap">{est.sectionLabel}</span>
                        <span aria-hidden="true" className="text-slate-300">·</span>
                        <span>{est.summary}</span>
                      </button>
                      <p className="mt-1 leading-relaxed text-slate-600">
                        <span className="font-medium text-slate-800">Basis:</span> {est.basis}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Multi-part claims where not all parts are directly supported */}
            {coverage.multiPartClaims.length > 0 && (
              <div className="mb-5 rounded-lg border border-amber-200/80 bg-amber-50/40 p-4">
                <h3 className="mb-2 text-sm font-semibold text-amber-900 tabular-nums">
                  Multi-part claim breakdown ({coverage.multiPartClaims.length})
                </h3>
                <p className="mb-3 text-xs leading-relaxed text-amber-900/85">
                  Multi-part claims are evaluated part by part and stay <strong>Indirectly supported</strong> when any part lacks a recorded direct passage or remains unconfirmed.
                </p>
                <ul className="space-y-3 text-xs">
                  {coverage.multiPartClaims.map((claim) => (
                    <li key={claim.anchorId} className="border-t border-amber-100 pt-2.5 first:border-t-0 first:pt-0">
                      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => handleJumpToClaim(claim.anchorId)}
                          className="inline-flex flex-wrap items-baseline gap-1.5 text-left font-medium text-slate-900 hover:text-indigo-700 hover:underline cursor-pointer"
                        >
                          <span className="text-slate-500 whitespace-nowrap">{claim.sectionLabel}</span>
                          <span aria-hidden="true" className="text-slate-300">·</span>
                          <span>{claim.title}</span>
                        </button>
                        <span className="font-medium text-amber-800">Indirectly supported</span>
                      </div>
                      <ul className="mt-1 space-y-1 pl-3 text-[11px] leading-relaxed text-slate-700">
                        {claim.parts?.map((part, pIdx) => (
                          <li key={pIdx} className="flex flex-wrap items-baseline gap-x-1.5">
                            <span
                              className={
                                part.state === 'directly_supported'
                                  ? 'font-semibold text-emerald-700'
                                  : part.state === 'indirectly_supported'
                                    ? 'font-semibold text-amber-700'
                                    : 'font-semibold text-rose-700'
                              }
                            >
                              {part.state === 'directly_supported'
                                ? '[Direct]'
                                : part.state === 'indirectly_supported'
                                  ? '[Indirect]'
                                  : '[Unverified]'}
                            </span>
                            <span className="font-medium text-slate-800">{part.label}</span>
                            <span className="text-slate-500">— {part.reason}</span>
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p className="text-sm leading-relaxed text-slate-600">{guide.verificationNotes}</p>
          </section>
        </div>
      </div>
    </div>
  );
}
