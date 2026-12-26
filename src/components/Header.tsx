import { Compass } from 'lucide-react';

interface Props {
  activeView: 'home' | 'detail' | 'generate';
  onNavigateHome: () => void;
  onNavigateGenerate: () => void;
}

export function Header({
  activeView,
  onNavigateHome,
  onNavigateGenerate
}: Props) {
  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-[#fafafa]/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-4 sm:gap-8 sm:px-6">
        <button
          type="button"
          onClick={onNavigateHome}
          className="inline-flex items-center gap-2.5 text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded-md cursor-pointer"
        >
          <span
            className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-slate-900 text-white"
            aria-hidden="true"
          >
            <Compass size={15} />
          </span>
          OAuth Compass
        </button>

        <nav className="hidden sm:flex items-center gap-6" aria-label="Primary">
          <button
            type="button"
            onClick={onNavigateHome}
            className={`text-sm font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer pb-0.5 ${
              activeView !== 'generate'
                ? 'text-slate-900 border-b border-slate-900'
                : 'text-slate-600 hover:text-slate-900 border-b border-transparent'
            }`}
          >
            Guides
          </button>
          <button
            type="button"
            onClick={onNavigateGenerate}
            className={`text-sm font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer pb-0.5 ${
              activeView === 'generate'
                ? 'text-slate-900 border-b border-slate-900'
                : 'text-slate-600 hover:text-slate-900 border-b border-transparent'
            }`}
          >
            Live Generator
          </button>
        </nav>

        <button
          type="button"
          onClick={onNavigateGenerate}
          className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 cursor-pointer"
        >
          Research App
        </button>
      </div>
    </header>
  );
}
