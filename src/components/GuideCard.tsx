import { ArrowRight } from 'lucide-react';
import type { IntegrationGuide } from '../../shared/types';
import { computeEvidenceCoverage } from '../../shared/evidence';
import { EpistemicBadge } from './EpistemicBadge';

interface Props {
  guide: IntegrationGuide;
  onSelect: (slug: string) => void;
}

const DIFFICULTY_TEXT: Record<IntegrationGuide['difficulty'], string> = {
  Low: 'text-emerald-700',
  Moderate: 'text-amber-700',
  High: 'text-rose-700'
};

function coverageBarColor(percent: number): string {
  if (percent >= 80) return 'bg-emerald-600';
  if (percent >= 50) return 'bg-amber-500';
  return 'bg-slate-500';
}

export function GuideCard({ guide, onSelect }: Props) {
  const topBlocker = guide.blockers[0];
  const coverage = computeEvidenceCoverage(guide);

  return (
    <button
      type="button"
      onClick={() => onSelect(guide.slug)}
      className="group flex w-full flex-col justify-between rounded-xl border border-slate-200 bg-white p-6 text-left transition-all duration-150 hover:border-slate-300 hover:shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 cursor-pointer"
    >
      <div>
        <div className="mb-1 flex items-baseline justify-between gap-4">
          <h3 className="text-lg font-semibold tracking-tight text-slate-900 group-hover:text-indigo-700 transition-colors">
            {guide.name}
          </h3>
          <span className={`text-xs font-semibold whitespace-nowrap shrink-0 ${DIFFICULTY_TEXT[guide.difficulty]}`}>
            {guide.difficulty} difficulty
          </span>
        </div>

        <p className="mb-3 text-xs text-slate-500">{guide.category}</p>
        <p className="mb-5 text-sm leading-relaxed text-slate-600">{guide.tagline}</p>

        <div className="space-y-3 border-t border-slate-100 pt-4 text-sm">
          <div>
            <div className="mb-1 flex items-center justify-between gap-2 text-xs text-slate-500">
              <span>Setup effort</span>
              <EpistemicBadge status={guide.estimatedEffort.status} />
            </div>
            <p className="font-medium text-slate-900 leading-snug">
              {guide.estimatedEffort.summary}
            </p>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between gap-2 text-xs text-slate-500">
              <span>Source coverage</span>
              <span className="tabular-nums font-medium text-slate-700">
                {coverage.claimsWithSources}/{coverage.totalClaims} claims ({coverage.coveragePercent}%)
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className={`h-full rounded-full ${coverageBarColor(coverage.coveragePercent)}`}
                style={{ width: `${coverage.coveragePercent}%` }}
              />
            </div>
          </div>

          {topBlocker && (
            <p className="text-xs leading-relaxed text-slate-600">
              <span className="font-medium text-slate-800">Key blocker:</span> {topBlocker.title}
            </p>
          )}
        </div>
      </div>

      <div className="mt-6 flex items-center justify-between gap-4 border-t border-slate-100 pt-4 text-xs">
        <span className="text-slate-500 tabular-nums">
          {coverage.latestCheckedDate
            ? `Sources checked ${coverage.latestCheckedDate}`
            : 'Check dates not recorded'}
        </span>
        <span className="inline-flex items-center gap-1 font-semibold text-indigo-700 transition-transform duration-150 group-hover:translate-x-0.5 whitespace-nowrap shrink-0">
          View guide
          <ArrowRight size={13} aria-hidden="true" />
        </span>
      </div>
    </button>
  );
}
