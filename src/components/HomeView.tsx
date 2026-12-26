import { useState, type FormEvent } from 'react';
import { ArrowRight, Search } from 'lucide-react';
import type { DifficultyLevel, IntegrationGuide } from '../../shared/types';
import { EpistemicBadge } from './EpistemicBadge';
import { GuideCard } from './GuideCard';

interface Props {
  guides: IntegrationGuide[];
  exactMatch: IntegrationGuide | null;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onSearchSubmit: () => void;
  onSelectGuide: (slug: string) => void;
  onOpenGenerator: (prefillName?: string) => void;
}

type DifficultyFilter = 'All' | DifficultyLevel;

export function HomeView({
  guides,
  exactMatch,
  searchQuery,
  onSearchChange,
  onSearchSubmit,
  onSelectGuide,
  onOpenGenerator
}: Props) {
  const [difficultyFilter, setDifficultyFilter] = useState<DifficultyFilter>('All');

  const trimmedQuery = searchQuery.trim();
  const baseList = trimmedQuery ? guides : guides.filter((g) => g.featured);
  const visibleGuides =
    difficultyFilter === 'All'
      ? baseList
      : baseList.filter((g) => g.difficulty === difficultyFilter);

  const filterOptions: DifficultyFilter[] = ['All', 'Moderate', 'High'];

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (trimmedQuery) {
      onSearchSubmit();
    } else {
      onOpenGenerator();
    }
  };

  return (
    <div className="space-y-12">
      <section className="max-w-3xl">
        <p className="mb-3 text-xs font-semibold tracking-wide text-indigo-700">
          OAuth Readiness for AI Agent Integrations
        </p>
        <h1 className="mb-4 text-4xl font-bold tracking-tight text-slate-900 sm:text-5xl [text-wrap:balance]">
          Know what it takes to connect any app.
        </h1>
        <p className="mb-8 max-w-2xl text-base leading-relaxed text-slate-600 sm:text-lg">
          Inspect scope classifications, verification timelines, admin blockers, and what an AI
          agent can prepare versus what requires human action before you write integration code.
        </p>

        <form onSubmit={handleSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search
              size={17}
              className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search apps, scopes, or blockers (e.g. Slack, Google Drive, HubSpot)..."
              aria-label="Search integration guides"
              className="h-11 w-full rounded-lg border border-slate-300 bg-white pl-10 pr-4 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            />
          </div>
          <button
            type="submit"
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 cursor-pointer"
          >
            {exactMatch ? `Open ${exactMatch.name} guide` : 'Research unfamiliar app'}
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        </form>
      </section>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-y border-slate-200 py-3.5 text-xs text-slate-600">
        <span className="font-semibold text-slate-900">Transparency markers:</span>
        <span className="inline-flex items-center gap-2">
          <EpistemicBadge status="fact" />
          <span>Checked against official provider docs</span>
        </span>
        <span className="inline-flex items-center gap-2">
          <EpistemicBadge status="estimate" />
          <span>Effort or review queue estimate</span>
        </span>
        <span className="inline-flex items-center gap-2">
          <EpistemicBadge status="unverified" />
          <span>Not yet confirmed against official docs</span>
        </span>
      </div>

      <section>
        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold tracking-tight text-slate-900">
              {trimmedQuery
                ? `Matching Guides (${visibleGuides.length})`
                : 'Featured Integrations'}
            </h2>
            <p className="text-xs text-slate-500">
              Local structured library · Loads instantly without AI API calls
            </p>
          </div>

          <div
            className="inline-flex w-fit items-center gap-1 rounded-lg bg-slate-100 p-1"
            role="group"
            aria-label="Filter by difficulty"
          >
            {filterOptions.map((opt) => (
              <button
                key={opt}
                type="button"
                onClick={() => setDifficultyFilter(opt)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  difficultyFilter === opt
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt === 'All' ? 'All levels' : opt}
              </button>
            ))}
          </div>
        </div>

        {visibleGuides.length > 0 ? (
          <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
            {visibleGuides.map((guide) => (
              <GuideCard key={guide.slug} guide={guide} onSelect={onSelectGuide} />
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-start justify-between gap-4 rounded-xl border border-slate-200 bg-white p-6 sm:flex-row sm:items-center">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                {trimmedQuery
                  ? `No local guide matches "${trimmedQuery}"`
                  : `No ${difficultyFilter.toLowerCase()} difficulty guides match the current filter`}
              </h3>
              <p className="mt-1 text-sm text-slate-600">
                {trimmedQuery
                  ? 'Open the Live Generator to research this app or add its official documentation URL as a research-pending reference.'
                  : 'Switch back to all levels to view all local integration guides.'}
              </p>
            </div>
            {trimmedQuery ? (
              <button
                type="button"
                onClick={() => onOpenGenerator(trimmedQuery)}
                className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 hover:bg-slate-800 cursor-pointer"
              >
                Open Live Generator
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setDifficultyFilter('All')}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-900 whitespace-nowrap shrink-0 hover:bg-slate-50 cursor-pointer"
              >
                Reset filter
              </button>
            )}
          </div>
        )}
      </section>

      <section className="flex flex-col items-start justify-between gap-5 rounded-xl border border-slate-200 bg-white p-6 sm:flex-row sm:items-center">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold text-slate-900">
            Integrating a niche SaaS or internal API?
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-slate-600">
            Try live documentation lookup for apps not yet in our local library, or provide an
            official documentation URL to create a clearly labelled research-pending reference.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onOpenGenerator()}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-900 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 cursor-pointer"
        >
          Open Live Generator
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      </section>
    </div>
  );
}
