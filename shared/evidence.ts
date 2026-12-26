import type { EpistemicStatus, IntegrationGuide, OfficialLink } from './types';

export interface ClaimAnchorRef {
  anchorId: string;
  sectionLabel: string;
  title: string;
}

export type EvidenceQualityState = 'directly_supported' | 'indirectly_supported' | 'unverified';

export interface ClaimPartAssessment {
  label: string;
  state: EvidenceQualityState;
  reason: string;
}

export interface ClaimEvidenceAssessment {
  anchorId: string;
  sectionLabel: string;
  title: string;
  status: EpistemicStatus;
  state: EvidenceQualityState;
  sourceCount: number;
  hasDirectQuote: boolean;
  reason: string;
  parts?: ClaimPartAssessment[];
}

export interface EstimateBreakdownItem {
  anchorId: string;
  sectionLabel: string;
  title: string;
  summary: string;
  basis: string;
}

export interface UnverifiedClaimItem {
  anchorId: string;
  sectionLabel: string;
  title: string;
  missingEvidence: string;
}

export interface EvidenceCoverage {
  totalClaims: number;
  claimsWithSources: number;
  coveragePercent: number;
  factCount: number;
  estimateCount: number;
  unverifiedCount: number;
  directlySupportedCount: number;
  indirectlySupportedCount: number;
  unverifiedEvidenceCount: number;
  evidenceQualityPercent: number;
  estimates: EstimateBreakdownItem[];
  unverifiedClaims: UnverifiedClaimItem[];
  multiPartClaims: ClaimEvidenceAssessment[];
  claimAssessments: ClaimEvidenceAssessment[];
  totalSourceCount: number;
  checkedSourceCount: number;
  latestCheckedDate: string | null;
  sourceMap: Map<string, OfficialLink>;
  claimsBySourceId: Map<string, ClaimAnchorRef[]>;
}

export function safeHttpUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function getProviderDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function buildSourceMap(guide: IntegrationGuide): Map<string, OfficialLink> {
  const map = new Map<string, OfficialLink>();
  for (const link of guide.officialLinks) {
    if (link.id && safeHttpUrl(link.url)) {
      map.set(link.id, link);
    }
  }
  return map;
}

export function resolveClaimSources(
  sourceIds: string[] | undefined,
  sourceMap: Map<string, OfficialLink>
): OfficialLink[] {
  if (!sourceIds || sourceIds.length === 0) return [];
  const seen = new Set<string>();
  const resolved: OfficialLink[] = [];
  for (const id of sourceIds) {
    if (seen.has(id)) continue;
    const link = sourceMap.get(id);
    if (link) {
      seen.add(id);
      resolved.push(link);
    }
  }
  return resolved;
}

export function getEffectiveClaimStatus(
  item: { status: EpistemicStatus; sourceIds?: string[] },
  sourceMap: Map<string, OfficialLink>
): EpistemicStatus {
  if (item.status === 'fact') {
    const resolved = resolveClaimSources(item.sourceIds, sourceMap);
    if (resolved.length === 0) {
      return 'unverified';
    }
  }
  return item.status;
}

function truncateLabel(text: string, maxLen = 58): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

const STOP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'your', 'will', 'only', 'have', 'been', 'were',
  'into', 'when', 'where', 'must', 'such', 'than', 'then', 'they', 'them', 'their',
  'about', 'also', 'each', 'more', 'most', 'some', 'both', 'over', 'open', 'never',
  'select', 'choose', 'fill', 'configure', 'create', 'click', 'cannot', 'could',
  'should', 'would', 'without', 'through', 'under', 'above', 'after', 'before',
  'applicable', 'required', 'requirement', 'requirements', 'security', 'google',
  'cloud', 'console', 'credentials', 'shows', 'view', 'download', 'again', 'keep',
  'securely', 'store', 'file', 'outside', 'expose', 'control', 'servers'
]);

function extractQuotedPassages(sourceNote: string | undefined): string[] {
  if (!sourceNote) return [];
  const matches = sourceNote.match(/["“]([^"”]{8,})["”]/g) || [];
  return matches.map((m) => m.slice(1, -1).trim()).filter((q) => q.length >= 8);
}

function tokenizeKeywords(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9_./-]+/g) || [];
  return Array.from(
    new Set(
      raw
        .map((tok) => tok.replace(/^[./-]+|[./-]+$/g, ''))
        .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok))
    )
  );
}

function quoteSupportsText(text: string, combinedQuotesLower: string): boolean {
  const tokens = tokenizeKeywords(text);
  if (tokens.length === 0) return false;
  // Require every matched keyword to genuinely appear in the quoted passage(s).
  const matched = tokens.filter((tok) => {
    if (combinedQuotesLower.includes(tok)) return true;
    // Handle underscore/space variants (e.g. client_secret vs "client secret") and UK/US spelling.
    if (tok.includes('_') && combinedQuotesLower.includes(tok.replace(/_/g, ' '))) return true;
    if (tok.includes('ised')) return combinedQuotesLower.includes(tok.replace('ised', 'ized'));
    if (tok.includes('ized')) return combinedQuotesLower.includes(tok.replace('ized', 'ised'));
    return false;
  });
  if (tokens.length <= 2) return matched.length === tokens.length;
  return matched.length >= 2 && matched.length / tokens.length >= 0.5;
}

function isCaveatOrUnconfirmedText(text: string): boolean {
  return /\b(?:not confirmed|unverified|not guaranteed|confirm (?:inside|exact|in)|unknown)\b/i.test(
    text
  );
}

function evaluateSingleEntryEvidence(entry: {
  anchorId: string;
  sectionLabel: string;
  title: string;
  status: EpistemicStatus;
  sourceIds?: string[];
  sourceNote?: string;
  instruction?: string;
  detail?: string;
  oauthParts?: Array<{ label: string; value: string }>;
  sourceMap: Map<string, OfficialLink>;
}): ClaimEvidenceAssessment {
  const resolved = resolveClaimSources(entry.sourceIds, entry.sourceMap);
  const effStatus = getEffectiveClaimStatus(entry, entry.sourceMap);
  const quotes = extractQuotedPassages(entry.sourceNote);
  const combinedQuotesLower = quotes.join(' ').toLowerCase();
  const hasDirectQuote = quotes.length > 0;

  if (effStatus === 'unverified') {
    return {
      anchorId: entry.anchorId,
      sectionLabel: entry.sectionLabel,
      title: entry.title,
      status: effStatus,
      state: 'unverified',
      sourceCount: resolved.length,
      hasDirectQuote: false,
      reason:
        entry.sourceNote?.trim() ||
        (resolved.length === 0
          ? 'No linked official source or supporting passage recorded for this claim.'
          : 'Linked source does not provide sufficient evidence to verify this claim.')
    };
  }

  // Engineering estimates are tracked separately from documented facts.
  if (effStatus === 'estimate') {
    return {
      anchorId: entry.anchorId,
      sectionLabel: entry.sectionLabel,
      title: entry.title,
      status: effStatus,
      state: resolved.length > 0 ? 'indirectly_supported' : 'unverified',
      sourceCount: resolved.length,
      hasDirectQuote: false,
      reason:
        entry.sourceNote?.trim() ||
        'Internal engineering estimate; tracked separately from documented provider facts.'
    };
  }

  // Multi-part evaluation 1: OAuth model (authorize, token, PKCE, lifecycle)
  if (entry.oauthParts && entry.oauthParts.length > 0) {
    const parts: ClaimPartAssessment[] = entry.oauthParts.map((part) => {
      if (isCaveatOrUnconfirmedText(part.value)) {
        return {
          label: part.label,
          state: 'unverified',
          reason: part.value
        };
      }
      if (hasDirectQuote && quoteSupportsText(part.value, combinedQuotesLower)) {
        return {
          label: part.label,
          state: 'directly_supported',
          reason: 'Direct supporting passage recorded in source notes.'
        };
      }
      return {
        label: part.label,
        state: 'indirectly_supported',
        reason: 'Linked to official source, but no direct supporting passage is recorded for this part.'
      };
    });
    const allDirect = parts.every((p) => p.state === 'directly_supported');
    const directParts = parts.filter((p) => p.state === 'directly_supported').length;
    return {
      anchorId: entry.anchorId,
      sectionLabel: entry.sectionLabel,
      title: entry.title,
      status: effStatus,
      state: allDirect ? 'directly_supported' : 'indirectly_supported',
      sourceCount: resolved.length,
      hasDirectQuote,
      reason: allDirect
        ? `All ${parts.length} parts have direct supporting passages.`
        : `${directParts} of ${parts.length} parts directly supported; remaining parts lack a recorded direct quote or remain unconfirmed.`,
      parts
    };
  }

  // Multi-part evaluation 2: Bullet-list configuration steps
  if (entry.instruction && entry.instruction.includes('\n- ')) {
    const bullets = entry.instruction
      .split('\n')
      .filter((line) => line.startsWith('- '))
      .map((line) => line.slice(2).trim())
      .filter(Boolean);
    if (bullets.length >= 2) {
      const parts: ClaimPartAssessment[] = bullets.map((bullet) => {
        if (hasDirectQuote && quoteSupportsText(bullet, combinedQuotesLower)) {
          return {
            label: truncateLabel(bullet, 74),
            state: 'directly_supported',
            reason: 'Matched by a direct supporting passage recorded on this step.'
          };
        }
        return {
          label: truncateLabel(bullet, 74),
          state: 'indirectly_supported',
          reason: 'Covered by linked source card, but no direct quote for this specific sub-step is stored on this claim.'
        };
      });
      const allDirect = parts.every((p) => p.state === 'directly_supported');
      const directParts = parts.filter((p) => p.state === 'directly_supported').length;
      return {
        anchorId: entry.anchorId,
        sectionLabel: entry.sectionLabel,
        title: entry.title,
        status: effStatus,
        state: allDirect ? 'directly_supported' : 'indirectly_supported',
        sourceCount: resolved.length,
        hasDirectQuote,
        reason: allDirect
          ? `All ${parts.length} sub-steps are matched by direct supporting passages.`
          : `${directParts} of ${parts.length} sub-steps matched by direct passages on this claim; overall state stays indirectly supported.`,
        parts
      };
    }
  }

  // Multi-part evaluation 3: Numeric / time-window claims inside a documented fact with quotes
  if (hasDirectQuote && entry.detail) {
    const numericClaims = Array.from(
      new Set(entry.detail.match(/\b\d+-(?:day|hour|minute|month|year|user)\b/gi) || [])
    );
    if (numericClaims.length > 0) {
      const missingNumeric = numericClaims.filter(
        (token) =>
          !combinedQuotesLower.includes(token.toLowerCase()) &&
          !combinedQuotesLower.includes(token.toLowerCase().replace('-', ' '))
      );
      if (missingNumeric.length > 0) {
        const parts: ClaimPartAssessment[] = [
          {
            label: 'Primary requirement statement',
            state: 'directly_supported',
            reason: 'Backed by direct supporting passage(s) in source notes.'
          },
          ...missingNumeric.map((token) => ({
            label: `Specific threshold (${token})`,
            state: 'indirectly_supported' as EvidenceQualityState,
            reason: `Referenced in summary, but "${token}" is not verbatim inside the stored quote on this claim.`
          }))
        ];
        return {
          anchorId: entry.anchorId,
          sectionLabel: entry.sectionLabel,
          title: entry.title,
          status: effStatus,
          state: 'indirectly_supported',
          sourceCount: resolved.length,
          hasDirectQuote,
          reason: `Direct quote covers part of this claim, but ${missingNumeric.join(', ')} is paraphrased without a verbatim quote on this claim.`,
          parts
        };
      }
    }
  }

  // Single-part documented fact: requires a stored direct supporting passage (never a link/check-date/HTTP 200 alone).
  if (hasDirectQuote) {
    return {
      anchorId: entry.anchorId,
      sectionLabel: entry.sectionLabel,
      title: entry.title,
      status: effStatus,
      state: 'directly_supported',
      sourceCount: resolved.length,
      hasDirectQuote: true,
      reason: 'Supported by a direct quoted passage recorded in source notes.'
    };
  }

  return {
    anchorId: entry.anchorId,
    sectionLabel: entry.sectionLabel,
    title: entry.title,
    status: effStatus,
    state: 'indirectly_supported',
    sourceCount: resolved.length,
    hasDirectQuote: false,
    reason:
      'Linked to a relevant official source, but no direct supporting passage is recorded on this claim. A link, check date, or HTTP 200 alone does not prove direct support.'
  };
}

export function computeEvidenceCoverage(guide: IntegrationGuide): EvidenceCoverage {
  const sourceMap = buildSourceMap(guide);
  const claimsBySourceId = new Map<string, ClaimAnchorRef[]>();

  for (const id of sourceMap.keys()) {
    claimsBySourceId.set(id, []);
  }

  const allEntries: Array<{
    anchorId: string;
    sectionLabel: string;
    title: string;
    status: EpistemicStatus;
    sourceIds?: string[];
    sourceNote?: string;
    instruction?: string;
    detail?: string;
    oauthParts?: Array<{ label: string; value: string }>;
  }> = [
    {
      anchorId: 'claim-effort',
      sectionLabel: '01 Effort',
      title: 'Setup effort estimate',
      status: guide.estimatedEffort.status,
      sourceIds: guide.estimatedEffort.sourceIds,
      sourceNote: guide.estimatedEffort.sourceNote,
      detail: guide.estimatedEffort.breakdown
    },
    {
      anchorId: 'claim-oauth-model',
      sectionLabel: '01 OAuth Model',
      title: 'Endpoints, PKCE & token lifecycle',
      status: guide.oauthModel.status,
      sourceIds: guide.oauthModel.sourceIds,
      sourceNote: guide.oauthModel.sourceNote,
      oauthParts: [
        { label: 'Authorize endpoint', value: guide.oauthModel.authorizeEndpoint },
        { label: 'Token endpoint', value: guide.oauthModel.tokenEndpoint },
        { label: 'PKCE support', value: guide.oauthModel.pkceSupport },
        { label: 'Token lifecycle', value: guide.oauthModel.tokenLifecycle }
      ]
    },
    ...guide.prerequisites.map((req, idx) => ({
      anchorId: `claim-prereq-${idx}`,
      sectionLabel: '02 Prerequisites',
      title: truncateLabel(req.text),
      status: req.status,
      sourceIds: req.sourceIds,
      sourceNote: req.sourceNote,
      detail: req.detail
    })),
    ...guide.steps.map((step) => ({
      anchorId: `claim-step-${step.step}`,
      sectionLabel: `03 Step ${step.step}`,
      title: truncateLabel(step.title),
      status: step.status,
      sourceIds: step.sourceIds,
      sourceNote: step.sourceNote,
      instruction: step.instruction
    })),
    ...guide.redirectUriRules.map((rule, idx) => ({
      anchorId: `claim-redirect-${idx}`,
      sectionLabel: '04 Redirect URI',
      title: truncateLabel(rule.text),
      status: rule.status,
      sourceIds: rule.sourceIds,
      sourceNote: rule.sourceNote,
      detail: rule.text
    })),
    ...guide.scopes.map((scope, idx) => ({
      anchorId: `claim-scope-${idx}`,
      sectionLabel: '04 Scopes',
      title: scope.scope,
      status: scope.status,
      sourceIds: scope.sourceIds,
      sourceNote: scope.sourceNote,
      detail: `${scope.classification}: ${scope.purpose}`
    })),
    ...guide.verificationRequirements.map((v, idx) => ({
      anchorId: `claim-verif-${idx}`,
      sectionLabel: '05 Approval',
      title: truncateLabel(v.requirement),
      status: v.status,
      sourceIds: v.sourceIds,
      sourceNote: v.sourceNote,
      detail: `${v.appliesWhen} ${v.timelineOrCost}`
    })),
    ...guide.blockers.map((b, idx) => ({
      anchorId: `claim-blocker-${idx}`,
      sectionLabel: '06 Blockers',
      title: truncateLabel(b.title),
      status: b.status,
      sourceIds: b.sourceIds,
      sourceNote: b.sourceNote,
      detail: `${b.impact} ${b.mitigation}`
    }))
  ];

  let claimsWithSources = 0;
  let factCount = 0;
  let estimateCount = 0;
  let unverifiedCount = 0;
  let directlySupportedCount = 0;
  let indirectlySupportedCount = 0;
  let unverifiedEvidenceCount = 0;

  const estimates: EstimateBreakdownItem[] = [];
  const unverifiedClaims: UnverifiedClaimItem[] = [];
  const claimAssessments: ClaimEvidenceAssessment[] = [];

  for (const entry of allEntries) {
    const resolved = resolveClaimSources(entry.sourceIds, sourceMap);
    if (resolved.length > 0) {
      claimsWithSources += 1;
      for (const link of resolved) {
        const list = claimsBySourceId.get(link.id);
        if (list) {
          list.push({
            anchorId: entry.anchorId,
            sectionLabel: entry.sectionLabel,
            title: entry.title
          });
        }
      }
    }

    const eff = getEffectiveClaimStatus(entry, sourceMap);
    const assessment = evaluateSingleEntryEvidence({ ...entry, sourceMap });
    claimAssessments.push(assessment);

    if (eff === 'fact') {
      factCount += 1;
      if (assessment.state === 'directly_supported') directlySupportedCount += 1;
      else if (assessment.state === 'indirectly_supported') indirectlySupportedCount += 1;
      else unverifiedEvidenceCount += 1;
    } else if (eff === 'estimate') {
      estimateCount += 1;
      estimates.push({
        anchorId: entry.anchorId,
        sectionLabel: entry.sectionLabel,
        title: entry.title,
        summary:
          entry.anchorId === 'claim-effort' ? guide.estimatedEffort.summary : entry.title,
        basis:
          entry.sourceNote?.trim() ||
          entry.detail?.trim() ||
          'Internal engineering estimate; not a provider guarantee.'
      });
    } else {
      unverifiedCount += 1;
      unverifiedEvidenceCount += 1;
      unverifiedClaims.push({
        anchorId: entry.anchorId,
        sectionLabel: entry.sectionLabel,
        title: entry.title,
        missingEvidence:
          entry.sourceNote?.trim() ||
          entry.detail?.trim() ||
          'No adequate official supporting passage recorded yet.'
      });
    }
  }

  const totalClaims = allEntries.length;
  const coveragePercent = totalClaims > 0 ? Math.round((claimsWithSources / totalClaims) * 100) : 0;
  const evidenceQualityPercent =
    factCount > 0 ? Math.round((directlySupportedCount / factCount) * 100) : 0;
  const multiPartClaims = claimAssessments.filter(
    (c) => c.parts && c.parts.length > 0 && c.state !== 'directly_supported'
  );

  const validCheckedDates = [...sourceMap.values()]
    .map((l) => l.lastChecked?.trim())
    .filter((d): d is string => Boolean(d && /^\d{4}-\d{2}-\d{2}$/.test(d)))
    .sort();

  return {
    totalClaims,
    claimsWithSources,
    coveragePercent,
    factCount,
    estimateCount,
    unverifiedCount,
    directlySupportedCount,
    indirectlySupportedCount,
    unverifiedEvidenceCount,
    evidenceQualityPercent,
    estimates,
    unverifiedClaims,
    multiPartClaims,
    claimAssessments,
    totalSourceCount: sourceMap.size,
    checkedSourceCount: validCheckedDates.length,
    latestCheckedDate: validCheckedDates.length > 0 ? validCheckedDates[validCheckedDates.length - 1] : null,
    sourceMap,
    claimsBySourceId
  };
}
