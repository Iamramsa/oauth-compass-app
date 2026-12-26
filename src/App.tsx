import { useEffect, useMemo, useState } from 'react';
import type { IntegrationGuide } from '../shared/types';
import { findLocalGuide, LOCAL_GUIDES, searchLocalGuides } from './data/library';
import {
  clearResearchSession,
  createEmptyResearchSession,
  getActiveSessionAppName,
  saveResearchSession,
  type ResearchSessionState
} from './researchSession';
import { GuideDetailView } from './components/GuideDetailView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Header } from './components/Header';
import { HomeView } from './components/HomeView';
import { LiveGeneratorView } from './components/LiveGeneratorView';

type ViewState =
  | { name: 'home' }
  | { name: 'detail'; slug: string }
  | { name: 'generate' };

export function App() {
  const [view, setView] = useState<ViewState>({ name: 'home' });
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGuide, setSelectedGuide] = useState<IntegrationGuide | null>(null);
  const [researchSession, setResearchSession] = useState<ResearchSessionState>(() =>
    createEmptyResearchSession()
  );

  useEffect(() => {
    saveResearchSession(researchSession);
  }, [researchSession]);

  // Local structured library lookup runs instantly with zero external AI calls.
  const filteredGuides = useMemo(() => searchLocalGuides(searchQuery), [searchQuery]);
  const exactLocalMatch = useMemo(() => findLocalGuide(searchQuery), [searchQuery]);

  const handleOpenGuide = (guide: IntegrationGuide) => {
    setSelectedGuide(guide);
    setView({ name: 'detail', slug: guide.slug });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSelectGuideSlug = (slug: string) => {
    const found = LOCAL_GUIDES.find((g) => g.slug === slug);
    if (found) {
      handleOpenGuide(found);
    }
  };

  const handleSearchSubmit = () => {
    const match = findLocalGuide(searchQuery);
    if (match) {
      handleOpenGuide(match);
      return;
    }
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    handleOpenGenerator(trimmed);
  };

  const handleNavigateHome = () => {
    setView({ name: 'home' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenGenerator = (prefill?: string) => {
    if (prefill) {
      const match = findLocalGuide(prefill);
      if (match) {
        handleOpenGuide(match);
        return;
      }
      const trimmed = prefill.trim();
      if (trimmed) {
        setResearchSession((prev) => {
          const activeName = getActiveSessionAppName(prev);
          // Preserve the active session when reopening the exact same app; otherwise start fresh with no stale URL/results.
          if (activeName && activeName.toLowerCase() === trimmed.toLowerCase()) {
            return prev;
          }
          clearResearchSession();
          return createEmptyResearchSession(trimmed);
        });
      } else {
        clearResearchSession();
        setResearchSession(createEmptyResearchSession());
      }
    } else {
      // Opening Research App / Live Generator from the library always starts a fresh empty session.
      clearResearchSession();
      setResearchSession(createEmptyResearchSession());
    }
    setView({ name: 'generate' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="flex min-h-screen flex-col overflow-x-clip bg-[#fafafa] text-slate-900">
      <Header
        activeView={view.name}
        onNavigateHome={handleNavigateHome}
        onNavigateGenerate={() => handleOpenGenerator()}
      />

      <main className="mx-auto w-full min-w-0 max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <ErrorBoundary key={`${view.name}-${view.name === 'detail' ? view.slug : ''}`} onReset={handleNavigateHome}>
          {view.name === 'home' && (
            <HomeView
              guides={filteredGuides}
              exactMatch={exactLocalMatch}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              onSearchSubmit={handleSearchSubmit}
              onSelectGuide={handleSelectGuideSlug}
              onOpenGenerator={handleOpenGenerator}
            />
          )}

          {view.name === 'detail' && selectedGuide && (
            <GuideDetailView guide={selectedGuide} onBack={handleNavigateHome} />
          )}

          {view.name === 'generate' && (
            <LiveGeneratorView
              session={researchSession}
              onUpdateSession={setResearchSession}
              onOpenLocalGuide={handleOpenGuide}
              onBack={handleNavigateHome}
            />
          )}
        </ErrorBoundary>
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-2 px-4 py-6 text-xs text-slate-500 sm:flex-row sm:items-center sm:px-6">
          <span>
            OAuth Compass — AI-powered OAuth onboarding and approval guidance, with a built-in
            reference library and evidence-based fallback.
          </span>
          <span>Always confirm final scopes and review rules in each vendor&apos;s developer portal.</span>
        </div>
      </footer>
    </div>
  );
}

export default App;
