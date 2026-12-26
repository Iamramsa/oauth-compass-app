import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Code2,
  Compass,
  HelpCircle,
  Link2,
  MinusCircle
} from 'lucide-react';
import type { EpistemicStatus, VerificationStatus } from '../../shared/types';

interface Props {
  status: EpistemicStatus;
}

const META: Record<EpistemicStatus, { label: string; colorClass: string }> = {
  fact: {
    label: 'Verified Fact',
    colorClass: 'text-emerald-700'
  },
  navigation_link: {
    label: 'Documented Navigation Link',
    colorClass: 'text-sky-700'
  },
  example_value: {
    label: 'Example Value',
    colorClass: 'text-amber-800'
  },
  recommendation: {
    label: 'Recommendation',
    colorClass: 'text-indigo-700'
  },
  estimate: {
    label: 'Estimate',
    colorClass: 'text-amber-700'
  },
  conflicting: {
    label: 'Conflicting Evidence',
    colorClass: 'text-rose-700'
  },
  unverified: {
    label: 'Unknown',
    colorClass: 'text-rose-700'
  }
};

export function EpistemicBadge({ status }: Props) {
  const { label, colorClass } = META[status];
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 ${colorClass}`}>
      {status === 'fact' && <CheckCircle2 size={13} aria-hidden="true" />}
      {status === 'navigation_link' && <Link2 size={13} aria-hidden="true" />}
      {status === 'example_value' && <Code2 size={13} aria-hidden="true" />}
      {status === 'recommendation' && <Compass size={13} aria-hidden="true" />}
      {status === 'estimate' && <Clock size={13} aria-hidden="true" />}
      {status === 'conflicting' && <AlertTriangle size={13} aria-hidden="true" />}
      {status === 'unverified' && <HelpCircle size={13} aria-hidden="true" />}
      {label}
    </span>
  );
}

const VERIFICATION_META: Record<VerificationStatus, { label: string; colorClass: string }> = {
  fact: {
    label: 'Verified',
    colorClass: 'text-emerald-700'
  },
  partial: {
    label: 'Partially documented',
    colorClass: 'text-amber-700'
  },
  conflicting: {
    label: 'Conflicting Evidence',
    colorClass: 'text-rose-700'
  },
  unverified: {
    label: 'Unverified',
    colorClass: 'text-rose-700'
  }
};

export function VerificationBadge({ status }: { status: VerificationStatus }) {
  const { label, colorClass } = VERIFICATION_META[status];
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 ${colorClass}`}>
      {status === 'fact' && <CheckCircle2 size={13} aria-hidden="true" />}
      {status === 'partial' && <MinusCircle size={13} aria-hidden="true" />}
      {status === 'conflicting' && <AlertTriangle size={13} aria-hidden="true" />}
      {status === 'unverified' && <HelpCircle size={13} aria-hidden="true" />}
      {label}
    </span>
  );
}
