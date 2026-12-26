import type {
  ClaimVerification,
  ConflictingEvidenceEntry,
  DiscoveryResult,
  ExtractedOAuthFact,
  ResearchPendingGuide,
  ScopeEvidenceEntry,
  UrlInspectionResult,
  VerificationStatus
} from './types.ts';
import { tryNormalizeSourceUrl } from './url.ts';

export interface ClaimDefinition {
  key: string;
  label: string;
  category:
    | 'grant_type'
    | 'endpoints'
    | 'pkce'
    | 'redirect_uri'
    | 'scopes'
    | 'verification_review'
    | 'token_lifecycle';
}

export interface ChecklistDefinition {
  topic: string;
  claims: ClaimDefinition[];
}

export interface ChecklistSummary {
  totalCategories: number;
  verifiedCategories: number;
  partialCategories: number;
  conflictingCategories: number;
  unverifiedCategories: number;
  totalClaims: number;
  verifiedClaims: number;
  conflictingClaims: number;
  unverifiedClaims: number;
}

export const CHECKLIST_DEFINITIONS: ChecklistDefinition[] = [
  {
    topic: 'OAuth 2.0 support & grant type',
    claims: [
      { key: 'auth_code_grant', label: 'Authorization Code grant supported', category: 'grant_type' },
      { key: 'refresh_grant', label: 'Refresh token grant supported', category: 'grant_type' },
      { key: 'pkce_support', label: 'PKCE supported / parameters documented', category: 'pkce' },
      { key: 'pkce_required', label: 'PKCE mandatory / required', category: 'pkce' },
      { key: 'pkce_s256', label: 'PKCE S256 challenge method', category: 'pkce' }
    ]
  },
  {
    topic: 'Authorization & token endpoints',
    claims: [
      { key: 'authorize_endpoint', label: 'Authorization endpoint URL', category: 'endpoints' },
      { key: 'token_endpoint', label: 'Token exchange endpoint URL', category: 'endpoints' },
      { key: 'revoke_endpoint', label: 'Token revocation endpoint URL', category: 'endpoints' }
    ]
  },
  {
    topic: 'Redirect URI rules',
    claims: [
      { key: 'redirect_exact_match', label: 'Exact match with registered URI', category: 'redirect_uri' },
      { key: 'redirect_https', label: 'HTTPS required', category: 'redirect_uri' },
      { key: 'redirect_localhost', label: 'Localhost exception', category: 'redirect_uri' },
      { key: 'redirect_trailing_slash', label: 'Trailing-slash matching rule', category: 'redirect_uri' }
    ]
  },
  {
    topic: 'Scopes & least-privilege tiers',
    claims: [
      { key: 'scope_delimiter', label: 'Scope parameter delimiter format', category: 'scopes' },
      { key: 'scope_identifiers', label: 'Specific scope identifiers documented', category: 'scopes' },
      { key: 'scope_least_privilege', label: 'Least-privilege / elevated review scopes', category: 'scopes' }
    ]
  },
  {
    topic: 'Verification, review & admin consent',
    claims: [
      { key: 'production_access', label: 'OAuth production access / public distribution', category: 'verification_review' },
      { key: 'marketplace_review', label: 'Marketplace / app review process', category: 'verification_review' },
      { key: 'review_timeline', label: 'Published review timeline', category: 'verification_review' },
      { key: 'admin_consent', label: 'Workspace / org admin approval', category: 'verification_review' }
    ]
  },
  {
    topic: 'Token lifetime & refresh behavior',
    claims: [
      { key: 'access_token_ttl', label: 'Access token expiration', category: 'token_lifecycle' },
      { key: 'refresh_token_ttl', label: 'Refresh token expiration', category: 'token_lifecycle' },
      { key: 'refresh_rotation', label: 'Successful refresh returns a new access token and refresh token', category: 'token_lifecycle' },
      { key: 'refresh_old_tokens_invalid', label: 'Previous tokens stop working after refresh', category: 'token_lifecycle' },
      { key: 'refresh_retry_grace_window', label: 'Retry with newest refresh token within grace window returns same pair', category: 'token_lifecycle' },
      { key: 'refresh_stale_token_failure', label: 'Older refresh tokens or retries past grace window fail with 400 invalid_grant', category: 'token_lifecycle' },
      { key: 'auth_code_ttl', label: 'Authorization code expiry window', category: 'token_lifecycle' }
    ]
  }
];

export const CANONICAL_CLAIM_REGISTRY: ClaimDefinition[] = CHECKLIST_DEFINITIONS.flatMap(
  (def) => def.claims
);

export const CANONICAL_CLAIM_KEYS = new Set<string>(CANONICAL_CLAIM_REGISTRY.map((c) => c.key));

export const CANONICAL_TOTAL_CLAIMS = CANONICAL_CLAIM_REGISTRY.length;

function extractNormalizedUrlsFromValue(val: string): string[] {
  const matches = val.match(/https?:\/\/[^\s"'<>`)\],;·]+/gi) || [];
  const out: string[] = [];
  for (const m of matches) {
    const cleaned = m.replace(/[.,:;]+$/, '');
    const norm = tryNormalizeSourceUrl(cleaned);
    if (norm) out.push(norm.toLowerCase());
  }
  return Array.from(new Set(out));
}

function parseDurationSecondsFromValue(val: string): number[] {
  const seconds: number[] = [];
  // Prefer explicit parenthesized/annotated unit or plain unit mentions like "60 minutes", "24 hours", "3600s"
  const re = /(\d[\d,]*(?:\.\d+)?)\s*(seconds?|secs?|s\b|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(val)) !== null) {
    const num = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(num) || num <= 0) continue;
    const unit = m[2].toLowerCase();
    let mult = 1;
    if (unit.startsWith('min')) mult = 60;
    else if (unit.startsWith('h')) mult = 3600;
    else if (unit.startsWith('d')) mult = 86400;
    else if (unit.startsWith('w')) mult = 604800;
    else if (unit.startsWith('mo')) mult = 2592000;
    else if (unit.startsWith('y')) mult = 31536000;
    seconds.push(Math.round(num * mult));
  }
  return Array.from(new Set(seconds));
}

function detectValuePolarity(claimKey: string, val: string): 'affirmative' | 'negative' | 'neutral' {
  const lower = val.toLowerCase();
  const hasNegation =
    /\b(?:not\s+required|not\s+mandatory|optional|never\s+rotates?|not\s+rotated?|reused|same\s+refresh\s+token|not\s+supported|unsupported|disabled|disallowed|not\s+allowed|http\s+(?:is\s+)?allowed\s+in\s+production|ignored)\b/i.test(
      lower
    );
  const hasAffirmation =
    /\b(?:required|mandatory|enforced|must\b|rotates?|new\s+refresh\s+token|stop\s+working|invalidated|supported|enabled|explicit(?:ly)?\s+(?:required|stated|documented))\b/i.test(
      lower
    );

  if (claimKey === 'redirect_trailing_slash') {
    if (/\b(?:ignored|stripped|optional)\b/i.test(lower)) return 'negative';
    if (/\b(?:significant|must\s+match|exact|preserved|fails?)\b/i.test(lower)) return 'affirmative';
  }
  if (hasNegation && !/\b(?:rotates?\s+and\s+old|stop\s+working|invalidated)\b/i.test(lower)) {
    return 'negative';
  }
  if (hasAffirmation) return 'affirmative';
  return 'neutral';
}

export function areClaimValuesConflicting(claimKey: string, valA: string, valB: string): boolean {
  const a = valA.trim();
  const b = valB.trim();
  if (!a || !b) return false;
  if (a.toLowerCase() === b.toLowerCase()) return false;

  // Scope identifiers accumulate distinct scopes across pages rather than conflicting.
  if (claimKey === 'scope_identifiers') {
    return false;
  }

  // Endpoint URLs: compare normalized URL sets; disjoint endpoints conflict.
  if (
    claimKey === 'authorize_endpoint' ||
    claimKey === 'token_endpoint' ||
    claimKey === 'revoke_endpoint'
  ) {
    const urlsA = extractNormalizedUrlsFromValue(a);
    const urlsB = extractNormalizedUrlsFromValue(b);
    if (urlsA.length > 0 && urlsB.length > 0) {
      const setB = new Set(urlsB);
      const hasOverlap = urlsA.some((u) => setB.has(u));
      return !hasOverlap;
    }
  }

  // Scope delimiter format
  if (claimKey === 'scope_delimiter') {
    const aSpace = /\bspace\b/i.test(a);
    const bSpace = /\bspace\b/i.test(b);
    const aComma = /\bcomma\b/i.test(a);
    const bComma = /\bcomma\b/i.test(b);
    if ((aSpace && bComma) || (aComma && bSpace)) return true;
  }

  // Durations: access_token_ttl, refresh_token_ttl, auth_code_ttl, review_timeline, grace windows
  if (
    claimKey === 'access_token_ttl' ||
    claimKey === 'refresh_token_ttl' ||
    claimKey === 'auth_code_ttl' ||
    claimKey === 'review_timeline' ||
    claimKey === 'refresh_retry_grace_window' ||
    claimKey === 'refresh_stale_token_failure'
  ) {
    const secA = parseDurationSecondsFromValue(a);
    const secB = parseDurationSecondsFromValue(b);
    if (secA.length > 0 && secB.length > 0) {
      // Compatible if any duration pair matches within 5% (covers rounding like 3599s vs 1 hour)
      const hasCompatible = secA.some((sa) =>
        secB.some((sb) => Math.abs(sa - sb) / Math.max(sa, sb) <= 0.05)
      );
      return !hasCompatible;
    }
  }

  // Polarity comparison (mandatory vs optional, rotated vs reused, HTTPS required vs not required)
  const polA = detectValuePolarity(claimKey, a);
  const polB = detectValuePolarity(claimKey, b);
  if (
    (polA === 'affirmative' && polB === 'negative') ||
    (polA === 'negative' && polB === 'affirmative')
  ) {
    return true;
  }

  // Explicit S256 vs plain code_challenge_method
  if (claimKey === 'pkce_s256') {
    const aPlainOnly = /\bplain\b/i.test(a) && !/\bs256\b/i.test(a);
    const bPlainOnly = /\bplain\b/i.test(b) && !/\bs256\b/i.test(b);
    if (aPlainOnly !== bPlainOnly) return true;
  }

  return false;
}

export interface IndexedCanonicalFact {
  fact: ExtractedOAuthFact;
  inspectedUrl: string;
  contentUrl?: string;
  checkedAt?: string;
}

export interface ConflictingClaimRecord {
  claimKey: string;
  label: string;
  conflicts: ConflictingEvidenceEntry[];
}

export interface CanonicalClaimEvaluation {
  verifiedFactsByKey: Map<string, IndexedCanonicalFact>;
  exampleFactsByKey: Map<string, IndexedCanonicalFact>;
  conflictingClaimsByKey: Map<string, ConflictingClaimRecord>;
  attributedCountsByUrl: Map<string, number>;
  mergedScopeEvidence: ScopeEvidenceEntry[];
  verifiedClaimCount: number;
  conflictingClaimCount: number;
  exampleOnlyClaimCount: number;
  totalClaims: number;
}

export function evaluateCanonicalClaimsFromInspections(
  inspectionsInput: Record<string, UrlInspectionResult> | UrlInspectionResult[]
): CanonicalClaimEvaluation {
  const inspections = Array.isArray(inspectionsInput)
    ? inspectionsInput
    : Object.values(inspectionsInput);

  const normativeEntriesByKey = new Map<string, IndexedCanonicalFact[]>();
  const exampleEntriesByKey = new Map<string, IndexedCanonicalFact[]>();
  const scopeEvidenceByToken = new Map<string, ScopeEvidenceEntry>();

  for (const insp of inspections) {
    const inspectedUrl = tryNormalizeSourceUrl(insp.inspectedUrl) ?? insp.inspectedUrl;
    for (const fact of insp.facts || []) {
      if (fact.status !== 'fact' || !fact.evidenceSnippet?.trim() || !fact.claimKey) continue;

      if (fact.claimKey === 'scope_identifiers') {
        if (fact.scopeEvidence && fact.scopeEvidence.length > 0) {
          for (const se of fact.scopeEvidence) {
            if (!se.scope || !se.evidenceSnippet?.trim()) continue;
            const prev = scopeEvidenceByToken.get(se.scope);
            if (!prev || (prev.evidenceKind === 'example_value' && se.evidenceKind === 'requirement')) {
              scopeEvidenceByToken.set(se.scope, {
                scope: se.scope,
                evidenceSnippet: se.evidenceSnippet,
                sourceUrl: se.sourceUrl || fact.sourceUrl || inspectedUrl,
                ...(se.contentUrl || fact.contentUrl || insp.contentUrl
                  ? { contentUrl: se.contentUrl || fact.contentUrl || insp.contentUrl }
                  : {}),
                evidenceKind: se.evidenceKind ?? fact.evidenceKind ?? 'requirement'
              });
            }
          }
        } else {
          // Legacy fallback: only keep scope tokens that literally appear inside evidenceSnippet.
          const rawTokens = fact.value
            .split(/[,\s]+/)
            .map((t) => t.replace(/[()`"']/g, '').trim())
            .filter(
              (t) =>
                (/^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/i.test(t) ||
                  /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9._-]*$/i.test(t) ||
                  /^(?:read|write|admin|openid|profile|email|offline_access|files|users|billing|webhooks|all)$/i.test(t))
            );
          for (const tok of rawTokens) {
            const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const wordMatch = new RegExp(`(?<![a-z0-9._:-])${escaped}(?![a-z0-9._:-])`, 'i').test(
              fact.evidenceSnippet
            );
            if (wordMatch && !scopeEvidenceByToken.has(tok)) {
              scopeEvidenceByToken.set(tok, {
                scope: tok,
                evidenceSnippet: fact.evidenceSnippet,
                sourceUrl: fact.sourceUrl || inspectedUrl,
                ...(fact.contentUrl || insp.contentUrl
                  ? { contentUrl: fact.contentUrl || insp.contentUrl }
                  : {}),
                evidenceKind: fact.evidenceKind ?? 'requirement'
              });
            }
          }
        }
      }

      const indexed: IndexedCanonicalFact = {
        fact,
        inspectedUrl,
        contentUrl: insp.contentUrl,
        checkedAt: insp.inspectedAt
      };
      if (fact.evidenceKind === 'example_value') {
        const list = exampleEntriesByKey.get(fact.claimKey) ?? [];
        list.push(indexed);
        exampleEntriesByKey.set(fact.claimKey, list);
      } else {
        const list = normativeEntriesByKey.get(fact.claimKey) ?? [];
        list.push(indexed);
        normativeEntriesByKey.set(fact.claimKey, list);
      }
    }
  }

  const verifiedFactsByKey = new Map<string, IndexedCanonicalFact>();
  const exampleFactsByKey = new Map<string, IndexedCanonicalFact>();
  const conflictingClaimsByKey = new Map<string, ConflictingClaimRecord>();
  const attributedCountsByUrl = new Map<string, number>();

  for (const [claimKey, entries] of normativeEntriesByKey.entries()) {
    if (entries.length === 0) continue;

    // Detect any contradiction among normative entries for this claimKey.
    const conflictEntries: ConflictingEvidenceEntry[] = [];
    let hasConflict = false;
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        if (areClaimValuesConflicting(claimKey, entries[i].fact.value, entries[j].fact.value)) {
          hasConflict = true;
          break;
        }
      }
      if (hasConflict) break;
    }

    if (hasConflict) {
      const seenConflict = new Set<string>();
      for (const entry of entries) {
        const srcUrl = entry.fact.sourceUrl || entry.inspectedUrl;
        const sig = `${entry.fact.value.trim().toLowerCase()}|${srcUrl}|${entry.fact.evidenceSnippet.trim()}`;
        if (seenConflict.has(sig)) continue;
        seenConflict.add(sig);
        conflictEntries.push({
          value: entry.fact.value,
          evidenceQuote: entry.fact.evidenceSnippet,
          sourceUrl: srcUrl,
          ...(entry.fact.contentUrl || entry.contentUrl
            ? { contentUrl: entry.fact.contentUrl || entry.contentUrl }
            : {}),
          ...(entry.checkedAt ? { checkedAt: entry.checkedAt } : {})
        });
      }
      const canonicalLabel =
        CANONICAL_CLAIM_REGISTRY.find((c) => c.key === claimKey)?.label ?? entries[0].fact.label;
      conflictingClaimsByKey.set(claimKey, {
        claimKey,
        label: canonicalLabel,
        conflicts: conflictEntries
      });
      continue;
    }

    // No conflict: deduplicate across sources by preserving the first authoritative normative record.
    // Special guard: for scope_identifiers, ensure at least one non-example scope entry exists.
    if (claimKey === 'scope_identifiers') {
      const scopeList = Array.from(scopeEvidenceByToken.values());
      const reqScopes = scopeList.filter((s) => s.evidenceKind !== 'example_value');
      if (reqScopes.length === 0) {
        exampleFactsByKey.set(claimKey, entries[0]);
        continue;
      }
    }

    const chosen = entries[0];
    verifiedFactsByKey.set(claimKey, chosen);
    if (CANONICAL_CLAIM_KEYS.has(claimKey)) {
      attributedCountsByUrl.set(
        chosen.inspectedUrl,
        (attributedCountsByUrl.get(chosen.inspectedUrl) ?? 0) + 1
      );
    }
  }

  for (const [claimKey, entries] of exampleEntriesByKey.entries()) {
    if (verifiedFactsByKey.has(claimKey) || conflictingClaimsByKey.has(claimKey)) continue;
    if (entries.length > 0 && !exampleFactsByKey.has(claimKey)) {
      exampleFactsByKey.set(claimKey, entries[0]);
    }
  }

  const mergedScopeEvidence = Array.from(scopeEvidenceByToken.values()).sort((a, b) =>
    a.scope.localeCompare(b.scope)
  );

  // If scope_identifiers had scopeEvidence exclusively across example sources, ensure verifiedFactsByKey excludes it.
  if (mergedScopeEvidence.length > 0) {
    const hasNormativeScope = mergedScopeEvidence.some((s) => s.evidenceKind !== 'example_value');
    if (!hasNormativeScope && verifiedFactsByKey.has('scope_identifiers')) {
      const prev = verifiedFactsByKey.get('scope_identifiers')!;
      verifiedFactsByKey.delete('scope_identifiers');
      attributedCountsByUrl.set(
        prev.inspectedUrl,
        Math.max(0, (attributedCountsByUrl.get(prev.inspectedUrl) ?? 1) - 1)
      );
      if (!exampleFactsByKey.has('scope_identifiers')) {
        exampleFactsByKey.set('scope_identifiers', prev);
      }
    }
  }

  const verifiedClaimCount = CANONICAL_CLAIM_REGISTRY.filter((c) =>
    verifiedFactsByKey.has(c.key)
  ).length;
  const conflictingClaimCount = CANONICAL_CLAIM_REGISTRY.filter((c) =>
    conflictingClaimsByKey.has(c.key)
  ).length;
  const exampleOnlyClaimCount = CANONICAL_CLAIM_REGISTRY.filter(
    (c) =>
      !verifiedFactsByKey.has(c.key) &&
      !conflictingClaimsByKey.has(c.key) &&
      exampleFactsByKey.has(c.key)
  ).length;

  return {
    verifiedFactsByKey,
    exampleFactsByKey,
    conflictingClaimsByKey,
    attributedCountsByUrl,
    mergedScopeEvidence,
    verifiedClaimCount,
    conflictingClaimCount,
    exampleOnlyClaimCount,
    totalClaims: CANONICAL_TOTAL_CLAIMS
  };
}

export function createInitialClaimsForTopic(topic: string): ClaimVerification[] {
  const def = CHECKLIST_DEFINITIONS.find((d) => d.topic === topic);
  if (!def) return [];
  return def.claims.map((c) => ({
    key: c.key,
    label: c.label,
    status: 'unverified'
  }));
}

export function computeChecklistStatus(claims: ClaimVerification[]): VerificationStatus {
  if (!claims.length) return 'unverified';
  const hasConflict = claims.some((c) => c.status === 'conflicting');
  const verifiedCount = claims.filter((c) => c.status === 'fact' && Boolean(c.evidenceQuote)).length;
  if (hasConflict && verifiedCount === 0) return 'conflicting';
  if (hasConflict) return 'partial';
  if (verifiedCount === 0) return 'unverified';
  if (verifiedCount === claims.length) return 'fact';
  return 'partial';
}

function formatDocsLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url;
  }
}

export function isOAuthReferenceUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /oauth[-_]?ref(erence)?(\/|$)/.test(pathname);
  } catch {
    return false;
  }
}

export function getSourceAttributionLabel(url: string, appName?: string): string {
  const cleanApp = appName?.trim();
  const prefix = cleanApp ? `${cleanApp} ` : '';
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    if (/oauth[-_]?ref(erence)?(\/|$)/.test(pathname)) {
      return `${prefix}OAuth reference`;
    }
    if (/oauth[-_]?integrations?(\/|$)|oauth[-_]?guide(\/|$)/.test(pathname)) {
      return `${prefix}OAuth integrations guide`;
    }
    if (/oauth/.test(pathname) && /^support\./i.test(parsed.hostname)) {
      return `${prefix}OAuth support article`;
    }
    if (/oauth/.test(pathname)) {
      return `${prefix}OAuth documentation`;
    }
    if (/\/api(\/|$)/.test(pathname)) {
      return `${prefix}API documentation`;
    }
  } catch {
    // ignore malformed URL
  }
  return cleanApp ? `${cleanApp} documentation source` : 'Documentation source';
}

export function syncChecklistAttribution(guide: ResearchPendingGuide): ResearchPendingGuide {
  const countsByUrl = new Map<string, number>();
  for (const item of guide.itemsToVerify) {
    for (const claim of item.claims || []) {
      if (claim.status !== 'fact' || !claim.evidenceQuote?.trim() || !claim.sourceUrl) continue;
      const norm = tryNormalizeSourceUrl(claim.sourceUrl);
      if (!norm) continue;
      countsByUrl.set(norm, (countsByUrl.get(norm) ?? 0) + 1);
    }
  }

  if (countsByUrl.size === 0) return guide;

  const primaryVerifiedUrl = Array.from(countsByUrl.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const aRef = isOAuthReferenceUrl(a[0]) ? 1 : 0;
    const bRef = isOAuthReferenceUrl(b[0]) ? 1 : 0;
    return bRef - aRef;
  })[0][0];

  const submittedNorm = tryNormalizeSourceUrl(guide.documentationUrl);
  const suggestedNorm = tryNormalizeSourceUrl(guide.suggestedDocumentationUrl);

  let changed = false;
  const updatedItems = guide.itemsToVerify.map((item) => {
    const itemCounts = new Map<string, number>();
    for (const claim of item.claims || []) {
      if (claim.status !== 'fact' || !claim.evidenceQuote?.trim() || !claim.sourceUrl) continue;
      const norm = tryNormalizeSourceUrl(claim.sourceUrl);
      if (!norm) continue;
      itemCounts.set(norm, (itemCounts.get(norm) ?? 0) + 1);
    }

    const itemPrimaryUrl =
      itemCounts.size > 0
        ? Array.from(itemCounts.entries()).sort((a, b) => {
            if (b[1] !== a[1]) return b[1] - a[1];
            const aRef = isOAuthReferenceUrl(a[0]) ? 1 : 0;
            const bRef = isOAuthReferenceUrl(b[0]) ? 1 : 0;
            return bRef - aRef;
          })[0][0]
        : primaryVerifiedUrl;

    const targetLabel = formatDocsLabel(itemPrimaryUrl);
    let nextQuestion = item.question;

    // Replace stale URL labels in the category description when actual verified evidence comes from another source.
    const staleCandidates = new Set<string>();
    if (submittedNorm && submittedNorm !== itemPrimaryUrl && (countsByUrl.get(submittedNorm) ?? 0) === 0) {
      staleCandidates.add(formatDocsLabel(submittedNorm));
    }
    if (suggestedNorm && suggestedNorm !== itemPrimaryUrl && (countsByUrl.get(suggestedNorm) ?? 0) === 0) {
      staleCandidates.add(formatDocsLabel(suggestedNorm));
    }

    // Also replace any generic host/path token pointing at a 0-claim URL mentioned in the question.
    const hostPathMatches = nextQuestion.match(/[a-z0-9.-]+\.[a-z]{2,}\/[^\s,.;)]+/gi) || [];
    for (const match of hostPathMatches) {
      const candidateNorm = tryNormalizeSourceUrl(`https://${match}`);
      if (
        candidateNorm &&
        candidateNorm !== itemPrimaryUrl &&
        !itemCounts.has(candidateNorm) &&
        (countsByUrl.get(candidateNorm) ?? 0) === 0
      ) {
        staleCandidates.add(match);
      }
    }

    for (const stale of staleCandidates) {
      if (nextQuestion.includes(stale)) {
        nextQuestion = nextQuestion.split(stale).join(targetLabel);
      }
    }

    if (
      submittedNorm === primaryVerifiedUrl &&
      / rather than relying on the submitted (?:overview|support) page\.$/i.test(nextQuestion)
    ) {
      nextQuestion = nextQuestion.replace(
        / rather than relying on the submitted (?:overview|support) page\.$/i,
        '.'
      );
    }

    if (nextQuestion !== item.question) {
      changed = true;
      return {
        ...item,
        question: nextQuestion
      };
    }
    return item;
  });

  if (!changed) return guide;
  return {
    ...guide,
    itemsToVerify: updatedItems
  };
}

export function createDefaultChecklistItems(
  appName: string,
  targetDocsUrl?: string,
  options?: {
    hasDiscoveredEndpoints?: boolean;
    hasSuggestedDoc?: boolean;
    isLowRelevance?: boolean;
    isGenericDevOverview?: boolean;
  }
): ResearchPendingGuide['itemsToVerify'] {
  const cleanName = appName.trim() || 'this application';
  const label = targetDocsUrl ? formatDocsLabel(targetDocsUrl) : 'official developer documentation';
  const hasDiscoveredEndpoints = Boolean(options?.hasDiscoveredEndpoints);
  const hasSuggestedDoc = Boolean(options?.hasSuggestedDoc);
  const isLowRelevance = Boolean(options?.isLowRelevance);
  const isGenericDevOverview = Boolean(options?.isGenericDevOverview);

  return [
    {
      topic: 'OAuth 2.0 support & grant type',
      question: targetDocsUrl
        ? `Using ${label}, confirm whether ${cleanName} supports Authorization Code flow, requires PKCE, or uses API keys instead of OAuth 2.0.`
        : `Confirm whether ${cleanName} supports Authorization Code flow, requires PKCE, or uses API keys instead of OAuth 2.0.`,
      status: 'unverified',
      claims: createInitialClaimsForTopic('OAuth 2.0 support & grant type')
    },
    {
      topic: 'Authorization & token endpoints',
      question: hasDiscoveredEndpoints
        ? `Compare the discovered .well-known endpoints above with ${hasSuggestedDoc ? label : 'official developer documentation'} to confirm they are current.`
        : hasSuggestedDoc
          ? `Locate the official authorize and token URLs inside ${label} rather than relying on the submitted ${isGenericDevOverview ? 'overview' : 'support'} page.`
          : isLowRelevance
            ? `Locate the official ${cleanName} developer documentation to find authorize and token URLs rather than relying on the submitted support page.`
            : `Locate the official authorize and token URLs inside ${label}.`,
      status: 'unverified',
      claims: createInitialClaimsForTopic('Authorization & token endpoints')
    },
    {
      topic: 'Redirect URI rules',
      question: targetDocsUrl
        ? `In ${label}, check HTTPS requirements, localhost exceptions, and exact trailing-slash matching.`
        : 'Check HTTPS requirements, localhost exceptions, and exact trailing-slash matching.',
      status: 'unverified',
      claims: createInitialClaimsForTopic('Redirect URI rules')
    },
    {
      topic: 'Scopes & least-privilege tiers',
      question: targetDocsUrl
        ? `In ${label}, identify the narrowest scopes required and whether any scopes trigger elevated review.`
        : 'Identify the narrowest scopes required and whether any scopes trigger elevated review.',
      status: 'unverified',
      claims: createInitialClaimsForTopic('Scopes & least-privilege tiers')
    },
    {
      topic: 'Verification, review & admin consent',
      question: targetDocsUrl
        ? `Using ${label}, check whether public distribution requires production access, marketplace review, security audits, or customer admin approval.`
        : 'Check whether public distribution requires production access, marketplace review, security audits, or customer admin approval.',
      status: 'unverified',
      claims: createInitialClaimsForTopic('Verification, review & admin consent')
    },
    {
      topic: 'Token lifetime & refresh behavior',
      question: targetDocsUrl
        ? `In ${label}, verify access token expiration, refresh token rotation, and storage length requirements.`
        : 'Verify access token expiration, refresh token rotation, and storage length requirements.',
      status: 'unverified',
      claims: createInitialClaimsForTopic('Token lifetime & refresh behavior')
    }
  ];
}

export function applyEvidenceToChecklist(
  items: ResearchPendingGuide['itemsToVerify'],
  inspectionsByUrl: Record<string, UrlInspectionResult>
): ResearchPendingGuide['itemsToVerify'] {
  const canonical = evaluateCanonicalClaimsFromInspections(inspectionsByUrl);

  return items.map((item) => {
    const def = CHECKLIST_DEFINITIONS.find((d) => d.topic === item.topic);
    const baseClaims =
      def
        ? def.claims.map((c) => {
            const existingClaim = item.claims?.find((ec) => ec.key === c.key);
            return existingClaim ?? { key: c.key, label: c.label, status: 'unverified' as const };
          })
        : item.claims && item.claims.length > 0
          ? item.claims
          : createInitialClaimsForTopic(item.topic);

    const updatedClaims: ClaimVerification[] = baseClaims.map((claim) => {
      // Conflicting evidence overrides any prior single-source verification and stays outside verified count.
      const conflictRecord = canonical.conflictingClaimsByKey.get(claim.key);
      if (conflictRecord) {
        return {
          key: claim.key,
          label: claim.label,
          status: 'conflicting',
          value: conflictRecord.conflicts.map((c) => c.value).join(' vs '),
          evidenceQuote: conflictRecord.conflicts[0]?.evidenceQuote,
          evidenceExplanation: `Conflicting values found across ${conflictRecord.conflicts.length} official statements; resolve manually before relying on either value.`,
          sourceUrl: conflictRecord.conflicts[0]?.sourceUrl,
          checkedAt: conflictRecord.conflicts[0]?.checkedAt,
          conflicts: conflictRecord.conflicts
        };
      }

      // Preserve an already-verified normative claim if no conflict superseded it.
      if (claim.status === 'fact' && claim.evidenceQuote?.trim()) {
        return claim;
      }

      const matched = canonical.verifiedFactsByKey.get(claim.key);
      if (!matched) {
        return {
          key: claim.key,
          label: claim.label,
          status: 'unverified'
        };
      }

      return {
        key: claim.key,
        label: claim.label,
        status: 'fact',
        value: matched.fact.value,
        evidenceQuote: matched.fact.evidenceSnippet,
        evidenceExplanation: matched.fact.evidenceExplanation,
        sourceUrl: matched.fact.sourceUrl,
        contentUrl: matched.fact.contentUrl,
        checkedAt: matched.checkedAt
      };
    });

    const status = computeChecklistStatus(updatedClaims);
    return {
      ...item,
      claims: updatedClaims,
      status
    };
  });
}

export function mergeInspectionsIntoResearchPending(params: {
  appName: string;
  existing: ResearchPendingGuide | null | undefined;
  discovery: DiscoveryResult | null | undefined;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  inspectedUrl: string;
}): ResearchPendingGuide {
  const { appName, existing, discovery, inspectionsByUrl, inspectedUrl } = params;

  if (existing) {
    return syncChecklistAttribution({
      ...existing,
      itemsToVerify: applyEvidenceToChecklist(existing.itemsToVerify, inspectionsByUrl)
    });
  }

  const submittedUrl = discovery?.checkedUrl || inspectedUrl;
  const relevance = discovery?.sourceRelevance;
  const bestOAuthDoc = relevance?.suggestedOfficialDocs?.find((d) => d.kind === 'oauth_docs');
  const suggestedUrl =
    bestOAuthDoc?.url && bestOAuthDoc.url !== submittedUrl
      ? bestOAuthDoc.url
      : inspectedUrl !== submittedUrl
        ? inspectedUrl
        : undefined;
  const suggestedTitle =
    suggestedUrl && bestOAuthDoc?.url === suggestedUrl
      ? bestOAuthDoc.title
      : suggestedUrl
        ? inspectionsByUrl[suggestedUrl]?.pageTitle
        : undefined;
  const targetUrl = suggestedUrl || submittedUrl;
  const hasDiscoveredEndpoints = Boolean(
    discovery?.authorizationEndpoint || discovery?.tokenEndpoint
  );

  const initialItems = createDefaultChecklistItems(appName, targetUrl, {
    hasDiscoveredEndpoints,
    hasSuggestedDoc: Boolean(suggestedUrl),
    isLowRelevance: relevance?.level === 'low',
    isGenericDevOverview:
      relevance?.level === 'medium' &&
      relevance?.pageCategory === 'developer_docs' &&
      (relevance?.strongSignalCount ?? 0) === 0
  });

  return syncChecklistAttribution({
    appName: appName.trim(),
    documentationUrl: submittedUrl,
    suggestedDocumentationUrl: suggestedUrl,
    suggestedDocumentationTitle: suggestedTitle,
    createdAt: new Date().toISOString(),
    statusLabel: 'Research Pending',
    notice:
      'Checklist updated directly inside this research session from inspected official documentation. HTTP 200 responses, example values, estimates, recommendations, unresolved conflicts, and text extraction never count toward verified claims—only unique claims backed by verbatim normative quotations are marked Verified.',
    discoveredMetadataAvailable: hasDiscoveredEndpoints,
    itemsToVerify: applyEvidenceToChecklist(initialItems, inspectionsByUrl)
  });
}

export function computeChecklistSummary(
  items: ResearchPendingGuide['itemsToVerify']
): ChecklistSummary {
  const totalCategories = items.length;
  const verifiedCategories = items.filter((item) => item.status === 'fact').length;
  const conflictingCategories = items.filter((item) => item.status === 'conflicting').length;
  const partialCategories = items.filter((item) => item.status === 'partial').length;
  const unverifiedCategories =
    totalCategories - verifiedCategories - partialCategories - conflictingCategories;

  // Canonical deduplicated counting by canonical claim key so numerator & denominator match everywhere.
  const seenKeys = new Map<string, ClaimVerification>();
  for (const item of items) {
    for (const c of item.claims || []) {
      if (!CANONICAL_CLAIM_KEYS.has(c.key)) continue;
      if (!seenKeys.has(c.key)) {
        seenKeys.set(c.key, c);
      }
    }
  }

  const canonicalClaims =
    seenKeys.size > 0
      ? Array.from(seenKeys.values())
      : items.flatMap((item) => item.claims || []);
  const totalClaims = seenKeys.size > 0 ? CANONICAL_TOTAL_CLAIMS : canonicalClaims.length;
  const verifiedClaims = canonicalClaims.filter(
    (c) => c.status === 'fact' && Boolean(c.evidenceQuote?.trim())
  ).length;
  const conflictingClaims = canonicalClaims.filter((c) => c.status === 'conflicting').length;

  return {
    totalCategories,
    verifiedCategories,
    partialCategories,
    conflictingCategories,
    unverifiedCategories,
    totalClaims,
    verifiedClaims,
    conflictingClaims,
    unverifiedClaims: totalClaims - verifiedClaims
  };
}
