import { Compass, ExternalLink } from 'lucide-react';
import type { GuideStartHere, StartHereLinkRef } from '../../shared/types';
import { safeExternalHref } from '../api/client';
import { EpistemicBadge } from './EpistemicBadge';

function StartHereRefCard({
  heading,
  item
}: {
  heading: string;
  item: StartHereLinkRef;
}) {
  const href = item.url ? safeExternalHref(item.url) : null;

  return (
    <div className="min-w-0 rounded-lg border border-slate-200 bg-white p-3.5 space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-slate-900">{heading}</span>
        <EpistemicBadge status={item.status} />
      </div>

      {href ? (
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-slate-800 break-words">{item.label}</p>
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-indigo-700 hover:underline"
          >
            <span className="min-w-0 break-all">{href}</span>
            <ExternalLink size={10} className="shrink-0" aria-hidden="true" />
          </a>
        </div>
      ) : (
        <p className="text-xs text-slate-600 break-words">{item.label}</p>
      )}

      {item.evidenceQuote && (
        <blockquote className="border-l-2 border-emerald-300 bg-emerald-50/40 pl-2 py-0.5 text-[11px] leading-relaxed text-slate-700 break-words [overflow-wrap:anywhere]">
          “{item.evidenceQuote}”
        </blockquote>
      )}

      <p className="text-[11px] leading-relaxed text-slate-600 break-words">{item.note}</p>

      {item.nextAction && (
        <p className="text-[11px] leading-relaxed text-slate-700 break-words">
          <span className="font-semibold text-slate-900">Next action:</span> {item.nextAction}
        </p>
      )}
    </div>
  );
}

export function StartHereSection({ startHere }: { startHere: GuideStartHere }) {
  return (
    <section
      aria-label="Start Here"
      className="min-w-0 overflow-hidden rounded-xl border border-indigo-200 bg-indigo-50/35 p-4 sm:p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 pb-3">
        <div className="flex items-center gap-2">
          <Compass size={16} className="shrink-0 text-indigo-700" aria-hidden="true" />
          <h3 className="text-base font-bold text-slate-900">Start Here</h3>
        </div>
        <span className="text-[11px] font-medium text-indigo-800">
          Verified entry points &amp; recommended setup order
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <StartHereRefCard heading="Developer Portal" item={startHere.developerPortal} />
        <StartHereRefCard heading="App Registration Link" item={startHere.appRegistrationLink} />
      </div>

      <div className="rounded-lg border border-indigo-200/80 bg-white p-3.5 space-y-1">
        <p className="text-xs font-semibold text-indigo-900">First Action</p>
        <p className="text-xs leading-relaxed text-slate-700 break-words [overflow-wrap:anywhere]">
          {startHere.firstAction}
        </p>
      </div>

      <div className="space-y-2">
        <h4 className="text-xs font-semibold text-slate-900">Prerequisites</h4>
        <ul className="space-y-1.5">
          {startHere.prerequisites.map((pre, idx) => (
            <li
              key={idx}
              className="min-w-0 rounded-lg border border-slate-200 bg-white p-3 space-y-1 text-xs"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="min-w-0 flex-1 leading-relaxed text-slate-700 break-words [overflow-wrap:anywhere]">
                  {pre.text}
                </span>
                <EpistemicBadge status={pre.status} />
              </div>
              {pre.evidenceQuote && (
                <blockquote className="border-l-2 border-emerald-300 bg-emerald-50/40 pl-2 py-0.5 text-[11px] leading-relaxed text-slate-700 break-words [overflow-wrap:anywhere]">
                  “{pre.evidenceQuote}”
                </blockquote>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-2">
        <h4 className="text-xs font-semibold text-slate-900">
          Recommended Sequence of Setup Steps
        </h4>
        <ol className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white">
          {startHere.recommendedSequence.map((step) => (
            <li key={step.step} className="min-w-0 p-3 space-y-1">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-xs font-semibold text-slate-900 tabular-nums">
                  {step.step}. {step.title}
                </span>
                <EpistemicBadge status={step.status} />
              </div>
              <p className="text-xs leading-relaxed text-slate-600 break-words [overflow-wrap:anywhere]">
                {step.detail}
              </p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
