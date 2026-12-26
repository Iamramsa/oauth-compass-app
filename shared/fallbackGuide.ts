import {
  CANONICAL_CLAIM_REGISTRY,
  evaluateCanonicalClaimsFromInspections,
  type CanonicalClaimEvaluation,
  type IndexedCanonicalFact
} from './checklist.ts';
import {
  computeEvidenceCoverage,
  getEffectiveClaimStatus,
  resolveClaimSources
} from './evidence.ts';
import type {
  DiscoveryResult,
  DocumentedNavigationLink,
  EpistemicStatus,
  EvidenceBasedFallbackGuide,
  FallbackGuideItem,
  FallbackGuideSource,
  GuideStartHere,
  IntegrationGuide,
  LiveGeneratedGuide,
  OfficialLink,
  ScopeEvidenceEntry,
  StartHereLinkRef,
  UrlInspectionResult
} from './types.ts';
import { normalizeInspectionsMap, tryNormalizeSourceUrl } from './url.ts';

export const FALLBACK_GUIDE_LABEL = 'Evidence-Based Fallback Guide (Not AI-Generated)' as const;
export const DEFAULT_MAX_ADDITIONAL_PAGES = 5;

const FALLBACK_DISCLAIMER =
  'Generated deterministically from retrieved official documentation without AI/Gemini API calls. Only statements backed by verbatim normative quotations are marked Verified Fact; example values, estimates, recommendations, unresolved conflicts, and Unknown claims are tracked separately and excluded from the verified count.';

interface LinkCandidate {
  url: string;
  title: string;
}

function collectLinkPool(
  discovery: DiscoveryResult | null | undefined,
  inspections: UrlInspectionResult[],
  submittedUrl: string
): LinkCandidate[] {
  const seen = new Set<string>();
  const pool: LinkCandidate[] = [];
  const push = (rawUrl: string | undefined, title: string) => {
    const norm = tryNormalizeSourceUrl(rawUrl);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    pool.push({ url: norm, title });
  };

  for (const doc of discovery?.sourceRelevance?.suggestedOfficialDocs || []) {
    push(doc.url, doc.title || '');
  }
  for (const link of discovery?.discoveredLinks || []) {
    push(link.url, link.title || '');
  }
  for (const insp of inspections) {
    push(insp.inspectedUrl, insp.pageTitle || '');
  }
  push(submittedUrl, 'Submitted official documentation');
  return pool;
}

function pickRelevantOfficialLink(
  keywords: RegExp,
  pool: LinkCandidate[],
  fallbackUrl?: string
): string | undefined {
  let best: { url: string; score: number } | null = null;
  for (const item of pool) {
    const hay = `${item.url} ${item.title}`;
    const match = hay.match(keywords);
    if (!match) continue;
    let score = 10;
    try {
      const path = new URL(item.url).pathname;
      if (keywords.test(path)) score += 10;
      if (/\b(?:oauth|auth|scope|review|marketplace|production|app)\b/i.test(path)) score += 4;
    } catch {
      // ignore
    }
    if (!best || score > best.score) {
      best = { url: item.url, score };
    }
  }
  if (best) return best.url;
  return tryNormalizeSourceUrl(fallbackUrl) ?? undefined;
}

function formatUnknown(
  key: string,
  label: string,
  detail: string,
  nextAction: string,
  suggestedUrl?: string
): FallbackGuideItem {
  return {
    key,
    label,
    value: `Unknown — ${detail}`,
    status: 'unverified',
    nextAction,
    ...(suggestedUrl ? { suggestedUrl } : {})
  };
}

function formatFromClaim(
  key: string,
  label: string,
  canonical: CanonicalClaimEvaluation,
  options: {
    unknownDetail?: string;
    nextAction: string;
    suggestedUrl?: string;
  }
): FallbackGuideItem {
  const conflict = canonical.conflictingClaimsByKey.get(key);
  if (conflict) {
    return {
      key,
      label,
      value: `Conflicting evidence across official sources: ${conflict.conflicts.map((c) => c.value).join(' vs ')}`,
      status: 'conflicting',
      conflicts: conflict.conflicts,
      sourceUrl: conflict.conflicts[0]?.sourceUrl,
      contentUrl: conflict.conflicts[0]?.contentUrl,
      evidenceQuote: conflict.conflicts[0]?.evidenceQuote,
      note: 'Contradictory official statements detected across sources; excluded from verified claims until reconciled manually.',
      nextAction: options.nextAction,
      ...(options.suggestedUrl ? { suggestedUrl: options.suggestedUrl } : {})
    };
  }

  const verified = canonical.verifiedFactsByKey.get(key);
  if (verified) {
    return {
      key,
      label,
      value: verified.fact.value,
      status: 'fact',
      evidenceKind: 'requirement',
      sourceUrl: verified.fact.sourceUrl || verified.inspectedUrl,
      contentUrl: verified.fact.contentUrl || verified.contentUrl,
      evidenceQuote: verified.fact.evidenceSnippet,
      note: verified.fact.evidenceExplanation || undefined
    };
  }

  const example = canonical.exampleFactsByKey.get(key);
  if (example) {
    return {
      key,
      label,
      value: example.fact.value,
      status: 'example_value',
      evidenceKind: 'example_value',
      sourceUrl: example.fact.sourceUrl || example.inspectedUrl,
      contentUrl: example.fact.contentUrl || example.contentUrl,
      evidenceQuote: example.fact.evidenceSnippet,
      note: `Example response value only — NOT confirmed as a guaranteed provider requirement. ${example.fact.evidenceExplanation || ''}`.trim(),
      nextAction: options.nextAction,
      ...(options.suggestedUrl ? { suggestedUrl: options.suggestedUrl } : {})
    };
  }

  return formatUnknown(
    key,
    label,
    options.unknownDetail || 'not confirmed in inspected pages.',
    options.nextAction,
    options.suggestedUrl
  );
}

function buildCombinedRedirectRuleItem(
  canonical: CanonicalClaimEvaluation,
  redirectLink?: string
): FallbackGuideItem {
  const keys = [
    'redirect_exact_match',
    'redirect_https',
    'redirect_localhost',
    'redirect_trailing_slash'
  ];
  const conflicts = keys
    .map((k) => canonical.conflictingClaimsByKey.get(k))
    .filter((c): c is NonNullable<typeof c> => Boolean(c));
  if (conflicts.length > 0) {
    const mergedConflicts = conflicts.flatMap((c) => c.conflicts);
    return {
      key: 'redirect_uri_registration',
      label: 'Redirect URI registration requirements',
      value: `Conflicting evidence detected for ${conflicts.map((c) => c.label).join(', ')}`,
      status: 'conflicting',
      conflicts: mergedConflicts,
      note: 'Redirect URI documentation contains conflicting rules across sources.',
      nextAction: 'Compare the conflicting redirect URI rules in the official docs before registering callback URLs.',
      ...(redirectLink ? { suggestedUrl: redirectLink } : {})
    };
  }
  const matched = keys
    .map((k) => canonical.verifiedFactsByKey.get(k))
    .filter((entry): entry is IndexedCanonicalFact => Boolean(entry));
  if (matched.length === 0) {
    return formatUnknown(
      'redirect_uri_registration',
      'Redirect URI registration requirements',
      'no redirect URI matching, HTTPS, localhost, or trailing-slash rules were quoted.',
      'Open the OAuth / callback URI documentation to verify exact matching, HTTPS rules, and localhost exceptions before registering callbacks.',
      redirectLink
    );
  }
  const primary = matched[0];
  return {
    key: 'redirect_uri_registration',
    label: 'Redirect URI registration requirements',
    value: matched.map((m) => m.fact.value).join(' · '),
    status: 'fact',
    evidenceKind: 'requirement',
    sourceUrl: primary.fact.sourceUrl || primary.inspectedUrl,
    contentUrl: primary.fact.contentUrl || primary.contentUrl,
    evidenceQuote: primary.fact.evidenceSnippet,
    note: `Derived from ${matched.length} documented redirect URI rule${matched.length === 1 ? '' : 's'} (see OAuth configuration for individual quotes).`
  };
}

export function formatEngineeringDayRange(minDays: number, maxDays: number): string {
  const fmt = (n: number) => {
    const rounded = Math.round(n * 100) / 100;
    return Number.isInteger(rounded) ? String(rounded) : String(rounded);
  };
  const unit = maxDays === 1 ? 'engineering day' : 'engineering days';
  return `${fmt(minDays)}–${fmt(maxDays)} ${unit}`;
}

export function sumEffortTaskBounds(
  tasks: Array<Pick<FallbackGuideItem, 'minDays' | 'maxDays'>>
): { minDays: number; maxDays: number } {
  let minDays = 0;
  let maxDays = 0;
  for (const task of tasks) {
    if (typeof task.minDays === 'number' && Number.isFinite(task.minDays)) {
      minDays += task.minDays;
    }
    if (typeof task.maxDays === 'number' && Number.isFinite(task.maxDays)) {
      maxDays += task.maxDays;
    }
  }
  return {
    minDays: Math.round(minDays * 100) / 100,
    maxDays: Math.round(maxDays * 100) / 100
  };
}

function buildEffortEstimateItems(
  canonical: CanonicalClaimEvaluation,
  reviewLink?: string
): FallbackGuideItem[] {
  const factsByKey = canonical.verifiedFactsByKey;
  const pkceRequired = factsByKey.has('pkce_required') || factsByKey.has('pkce_support');
  const hasRotation = factsByKey.has('refresh_rotation');
  const hasUnknownLifecycle =
    !factsByKey.has('access_token_ttl') ||
    !factsByKey.has('refresh_token_ttl') ||
    !hasRotation;
  const hasUnknownEndpoints =
    !factsByKey.has('authorize_endpoint') || !factsByKey.has('token_endpoint');
  const hasUnknownScopes = !factsByKey.has('scope_identifiers');

  const task1Min = hasUnknownEndpoints ? 1.5 : 1;
  const task1Max = hasUnknownEndpoints ? 2.5 : pkceRequired ? 2 : 1.5;

  const task2Min = hasRotation ? 1 : hasUnknownLifecycle ? 1 : 0.5;
  const task2Max = hasRotation ? 1.5 : hasUnknownLifecycle ? 2 : 1;

  const task3Min = 0.5;
  const task3Max = hasUnknownScopes ? 1.5 : 1;

  const task4Min = 0.5;
  const task4Max = 1;

  const taskItems: FallbackGuideItem[] = [
    {
      key: 'effort_task_auth_flow',
      label: 'Task 1: Authorization, callback & PKCE flow',
      minDays: task1Min,
      maxDays: task1Max,
      value: hasUnknownEndpoints
        ? `${formatEngineeringDayRange(task1Min, task1Max)} (estimate; adds buffer because authorize/token endpoints need manual confirmation)`
        : `${formatEngineeringDayRange(task1Min, task1Max)} (estimate)`,
      status: 'estimate',
      note: 'Assumptions: standard Authorization Code flow on one backend service, state/CSRF verification, PKCE S256 handling, callback error handling, and existing session/auth infrastructure.'
    },
    {
      key: 'effort_task_token_lifecycle',
      label: 'Task 2: Token storage, refresh & revocation lifecycle',
      minDays: task2Min,
      maxDays: task2Max,
      value: hasRotation
        ? `${formatEngineeringDayRange(task2Min, task2Max)} (estimate)`
        : hasUnknownLifecycle
          ? `${formatEngineeringDayRange(task2Min, task2Max)} (estimate; includes buffer to verify expiry/rotation rules during integration)`
          : `${formatEngineeringDayRange(task2Min, task2Max)} (estimate)`,
      status: 'estimate',
      note: hasRotation
        ? 'Assumptions: encrypted token storage, proactive refresh using runtime expires_in, serialized refresh lock for rotating refresh tokens, and invalid_grant reconnect handling.'
        : 'Assumptions: encrypted token storage, refresh flow using runtime expires_in, and reconnect path on revoked/expired tokens. Re-size if rotation or grace windows apply.'
    },
    {
      key: 'effort_task_app_setup_scopes',
      label: 'Task 3: App registration, redirect URIs & scope setup',
      minDays: task3Min,
      maxDays: task3Max,
      value: hasUnknownScopes
        ? `${formatEngineeringDayRange(task3Min, task3Max)} (estimate; includes manual scope catalog review)`
        : `${formatEngineeringDayRange(task3Min, task3Max)} (estimate)`,
      status: 'estimate',
      note: 'Assumptions: developer account access is already available, separate dev/prod apps or redirect URIs are configured, and least-privilege scopes are audited against product features.'
    },
    {
      key: 'effort_task_qa_edge_cases',
      label: 'Task 4: Automated tests & edge-case verification',
      minDays: task4Min,
      maxDays: task4Max,
      value: `${formatEngineeringDayRange(task4Min, task4Max)} (estimate)`,
      status: 'estimate',
      note: 'Assumptions: unit/integration coverage for denied consent, state mismatch, redirect URI mismatch, expired tokens, and reconnect flows.'
    }
  ];

  const { minDays: totalMinDays, maxDays: totalMaxDays } = sumEffortTaskBounds(taskItems);
  const items: FallbackGuideItem[] = [
    ...taskItems,
    {
      key: 'engineering_effort_total',
      label: 'Total engineering build effort (excludes provider approval wait time)',
      minDays: totalMinDays,
      maxDays: totalMaxDays,
      value: `${formatEngineeringDayRange(totalMinDays, totalMaxDays)} (planning estimate summed from Tasks 1–4 above)`,
      status: 'estimate',
      note: 'Dynamically summed from individual task estimates — excludes vendor onboarding delays, security questionnaires, and external approval queue time.'
    }
  ];

  const timelineConflict = canonical.conflictingClaimsByKey.get('review_timeline');
  const timelineFact = factsByKey.get('review_timeline');
  const mktReviewFact = factsByKey.get('marketplace_review');
  const prodAccessFact = factsByKey.get('production_access');
  const isMarketplaceOptional = Boolean(
    mktReviewFact &&
    /\b(?:optional|without\s+being\s+listed|can\s+be\s+used\s+via\s+its?\s+oauth\s+flow\s+without\s+being\s+listed|not\s+required)\b/i.test(
      mktReviewFact.fact.evidenceSnippet + ' ' + (prodAccessFact?.fact.evidenceSnippet ?? '')
    )
  );

  const approvalWaitItem: FallbackGuideItem = timelineConflict
    ? {
        key: 'approval_timeline_estimate',
        label: 'Provider approval / review wait time (separate from engineering effort)',
        value: `Conflicting published timelines: ${timelineConflict.conflicts.map((c) => c.value).join(' vs ')}`,
        status: 'conflicting',
        conflicts: timelineConflict.conflicts,
        note: 'Different official pages list contradictory review durations. Verify the current SLA directly in the provider submission portal.',
        nextAction: 'Check the provider’s marketplace submission portal for the authoritative review turnaround.',
        ...(reviewLink ? { suggestedUrl: reviewLink } : {})
      }
    : timelineFact
      ? {
          key: 'approval_timeline_estimate',
          label: 'Provider approval / review wait time (separate from engineering effort)',
          value: isMarketplaceOptional
            ? `Mandatory OAuth Approval: None (standard OAuth flow works immediately without marketplace submission). Optional Marketplace Listing Review: ${timelineFact.fact.value}`
            : `Mandatory Marketplace Review: ${timelineFact.fact.value}`,
          status: 'estimate',
          sourceUrl: timelineFact.fact.sourceUrl || timelineFact.inspectedUrl,
          contentUrl: timelineFact.fact.contentUrl || timelineFact.contentUrl,
          evidenceQuote: timelineFact.fact.evidenceSnippet,
          note: isMarketplaceOptional
            ? 'Standard OAuth authorization operates immediately without mandatory review; published timeline applies only if submitting for public marketplace listing.'
            : 'Published review durations are external provider wait times and do not guarantee approval timelines.'
        }
      : {
          key: 'approval_timeline_estimate',
          label: 'Provider approval / review wait time (separate from engineering effort)',
          value: 'Unknown — no published mandatory review timeline was quoted in the inspected pages.',
          status: 'unverified',
          note: 'Keep external review wait time separate from engineering effort. Do not assume instant approval or invent a review duration.',
          nextAction:
            'Check the provider’s marketplace review, security review, or production access guidelines for published SLA/review windows.',
          ...(reviewLink ? { suggestedUrl: reviewLink } : {})
        };

  items.push(approvalWaitItem);
  return items;
}

function buildBlockerItems(
  canonical: CanonicalClaimEvaluation,
  pagesFailed: Array<{ url: string; error: string }>,
  links: {
    oauthLink?: string;
    scopesLink?: string;
    redirectLink?: string;
    tokenLink?: string;
    productionLink?: string;
    marketplaceLink?: string;
    adminLink?: string;
  }
): FallbackGuideItem[] {
  const { verifiedFactsByKey: factsByKey, exampleFactsByKey, conflictingClaimsByKey } = canonical;
  const blockers: FallbackGuideItem[] = [];

  for (const conflict of conflictingClaimsByKey.values()) {
    blockers.push({
      key: `blocker_conflict_${conflict.claimKey}`,
      label: `Conflicting evidence: ${conflict.label}`,
      value: conflict.conflicts.map((c) => `${c.value} (${c.sourceUrl})`).join(' vs '),
      status: 'conflicting',
      conflicts: conflict.conflicts,
      sourceUrl: conflict.conflicts[0]?.sourceUrl,
      evidenceQuote: conflict.conflicts[0]?.evidenceQuote,
      note: 'Two or more official pages state contradictory values for this claim. Excluded from verified claims until manually confirmed.',
      nextAction: 'Compare the quoted official sources and confirm the current behavior directly in the developer portal or support docs.',
      ...(conflict.conflicts[0]?.sourceUrl ? { suggestedUrl: conflict.conflicts[0].sourceUrl } : {})
    });
  }

  if (
    (!factsByKey.has('authorize_endpoint') && !conflictingClaimsByKey.has('authorize_endpoint')) ||
    (!factsByKey.has('token_endpoint') && !conflictingClaimsByKey.has('token_endpoint'))
  ) {
    blockers.push({
      key: 'blocker_endpoints',
      label: 'Missing verified authorization or token endpoint',
      value: 'Unknown — confirm both authorize and token URLs directly in the official OAuth reference before coding.',
      status: 'unverified',
      nextAction: 'Open the official OAuth authorization/token endpoint reference and inspect its URL.',
      ...(links.oauthLink ? { suggestedUrl: links.oauthLink } : {})
    });
  }

  if (!factsByKey.has('pkce_required') && !conflictingClaimsByKey.has('pkce_required')) {
    blockers.push({
      key: 'blocker_pkce',
      label: 'PKCE requirement not confirmed',
      value: 'Unknown — verify whether PKCE is mandatory, optional, or unsupported for your app type.',
      status: 'unverified',
      nextAction: 'Search the OAuth setup guide for “PKCE” or “code_challenge” to confirm enforcement rules.',
      ...(links.oauthLink ? { suggestedUrl: links.oauthLink } : {})
    });
  }

  if (
    !factsByKey.has('redirect_exact_match') &&
    !factsByKey.has('redirect_https') &&
    !factsByKey.has('redirect_localhost') &&
    !factsByKey.has('redirect_trailing_slash') &&
    !conflictingClaimsByKey.has('redirect_exact_match') &&
    !conflictingClaimsByKey.has('redirect_https')
  ) {
    blockers.push({
      key: 'blocker_redirect_uri',
      label: 'Redirect URI rules not confirmed',
      value: 'Unknown — check HTTPS enforcement, localhost exceptions, and exact matching rules before registering callbacks.',
      status: 'unverified',
      nextAction: 'Review the redirect URI / callback configuration rules in the official OAuth docs.',
      ...(links.redirectLink ? { suggestedUrl: links.redirectLink } : {})
    });
  }

  if (!factsByKey.has('scope_identifiers')) {
    if (exampleFactsByKey.has('scope_identifiers')) {
      blockers.push({
        key: 'blocker_scopes',
        label: 'Scopes only observed in example requests/payloads',
        value: 'Unconfirmed — scopes appeared in sample payloads or example URLs, not in a normative scopes definition table/list.',
        status: 'example_value',
        evidenceKind: 'example_value',
        nextAction: 'Locate the dedicated OAuth scopes/permissions table and verify exact permission requirements.',
        ...(links.scopesLink ? { suggestedUrl: links.scopesLink } : {})
      });
    } else {
      blockers.push({
        key: 'blocker_scopes',
        label: 'Specific OAuth scopes not confirmed',
        value: 'Unknown — inspect the official scopes/permissions reference to identify least-privilege scopes.',
        status: 'unverified',
        nextAction: 'Locate the dedicated OAuth scopes or permissions catalog and verify each scope individually.',
        ...(links.scopesLink ? { suggestedUrl: links.scopesLink } : {})
      });
    }
  }

  const verifiedTtl = factsByKey.get('access_token_ttl');
  const exampleTtl = exampleFactsByKey.get('access_token_ttl');
  if (
    !verifiedTtl &&
    !exampleTtl &&
    !conflictingClaimsByKey.has('access_token_ttl') &&
    !factsByKey.has('refresh_token_ttl') &&
    !conflictingClaimsByKey.has('refresh_token_ttl') &&
    !factsByKey.has('refresh_rotation') &&
    !conflictingClaimsByKey.has('refresh_rotation')
  ) {
    blockers.push({
      key: 'blocker_token_lifecycle',
      label: 'Token expiry and refresh behavior not confirmed',
      value: 'Unknown — confirm access/refresh token lifetimes and whether refresh tokens rotate.',
      status: 'unverified',
      nextAction: 'Inspect the token refresh/expiry section of the official OAuth documentation.',
      ...(links.tokenLink ? { suggestedUrl: links.tokenLink } : {})
    });
  } else if (!verifiedTtl && !conflictingClaimsByKey.has('access_token_ttl') && exampleTtl) {
    blockers.push({
      key: 'blocker_example_ttl',
      label: 'Access token expiry only observed in example payload',
      value: 'Unconfirmed — documented expires_in value appeared in a sample response, not a normative policy.',
      status: 'example_value',
      evidenceKind: 'example_value',
      nextAction: 'Read runtime expires_in from the token response and verify lifetime policy in the token docs.',
      ...(links.tokenLink ? { suggestedUrl: links.tokenLink } : {})
    });
  }

  const prodAccessFact = factsByKey.get('production_access');
  if (prodAccessFact) {
    blockers.push({
      key: 'blocker_production_access',
      label: 'OAuth production access / distribution rule documented',
      value: prodAccessFact.fact.value,
      status: 'fact',
      sourceUrl: prodAccessFact.fact.sourceUrl || prodAccessFact.inspectedUrl,
      evidenceQuote: prodAccessFact.fact.evidenceSnippet,
      note: 'Distinct from vendor marketplace listing approval and customer administrator consent.'
    });
  } else if (!conflictingClaimsByKey.has('production_access')) {
    blockers.push({
      key: 'blocker_production_access',
      label: 'OAuth production access criteria not confirmed separately',
      value: 'Unknown — confirm separately whether moving from dev/sandbox to production/public OAuth requires verification or quotas.',
      status: 'unverified',
      nextAction: 'Check the provider’s production access / public distribution documentation (separate from marketplace listing).',
      ...(links.productionLink ? { suggestedUrl: links.productionLink } : {})
    });
  }

  const reviewFact = factsByKey.get('marketplace_review');
  if (reviewFact) {
    blockers.push({
      key: 'blocker_marketplace_dependency',
      label: 'Marketplace listing / app review dependency documented',
      value: reviewFact.fact.value,
      status: 'fact',
      sourceUrl: reviewFact.fact.sourceUrl || reviewFact.inspectedUrl,
      evidenceQuote: reviewFact.fact.evidenceSnippet,
      note: factsByKey.has('review_timeline')
        ? 'Plan launch sequencing around the documented review process (published estimates are not guaranteed).'
        : 'Marketplace/app review is mentioned, but the review timeline remains Unknown.'
    });
  } else if (!conflictingClaimsByKey.has('marketplace_review')) {
    blockers.push({
      key: 'blocker_marketplace_unknown',
      label: 'Marketplace listing approval status unknown',
      value: 'Unknown — verify whether public apps require marketplace listing review or security review.',
      status: 'unverified',
      nextAction: 'Review the provider’s marketplace submission criteria and security review documentation.',
      ...(links.marketplaceLink ? { suggestedUrl: links.marketplaceLink } : {})
    });
  }

  const adminFact = factsByKey.get('admin_consent');
  if (adminFact) {
    blockers.push({
      key: 'blocker_admin_consent',
      label: 'Customer administrator consent may apply',
      value: adminFact.fact.value,
      status: 'fact',
      sourceUrl: adminFact.fact.sourceUrl || adminFact.inspectedUrl,
      evidenceQuote: adminFact.fact.evidenceSnippet,
      note: 'This is a customer-tenant approval requirement, separate from vendor-side production access or marketplace listing.'
    });
  } else if (!conflictingClaimsByKey.has('admin_consent')) {
    blockers.push({
      key: 'blocker_admin_consent_unknown',
      label: 'Customer administrator consent behavior unknown',
      value: 'Unknown — verify whether customer workspace/org admins must pre-approve installations.',
      status: 'unverified',
      nextAction: 'Check workspace/organization admin approval and enterprise security settings docs.',
      ...(links.adminLink ? { suggestedUrl: links.adminLink } : {})
    });
  }

  for (const failed of pagesFailed) {
    blockers.push({
      key: `blocker_fetch_${failed.url}`,
      label: 'Official documentation page could not be retrieved',
      value: `${failed.url} — ${failed.error}`,
      status: 'unverified',
      note: 'Any requirements hosted exclusively on this page remain Unknown.',
      nextAction: 'Open this official page directly in your browser to review any requirements missed by automated retrieval.',
      suggestedUrl: failed.url
    });
  }

  return blockers;
}

export interface BuildFallbackGuideParams {
  appName: string;
  submittedUrl: string;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  discovery?: DiscoveryResult | null;
  documentedNavigationLinks?: DocumentedNavigationLink[];
  pagesAttempted?: string[];
  pagesFailed?: Array<{ url: string; error: string }>;
  generatedAt?: string;
  maxAdditionalPages?: number;
}

const REG_NAV_RE =
  /\b(?:create|register|new|manage)[-_ ]+(?:an?[-_ ]+)?(?:oauth2?|api)?[-_ ]*(?:app|application|integration|client)\b|\bapp[-_ ]*(?:console|registration|settings)\b|\/(?:settings\/api|oauth\/applications?|developers\/apps?|apps?\/new|create[-_]?app|register[-_]?app)\b/i;

const PORTAL_NAV_RE =
  /\b(?:developer[-_ ]*(?:portal|console|dashboard|hub|center|settings|account|apps)|api[-_ ]*console|oauth[-_ ]*console|app[-_ ]*console)\b|^https?:\/\/(?:console|portal|dashboard)\.[^/]+\/?$/i;

function isInteractiveConsoleUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    return (
      /^(?:console|dashboard|app|portal|account|accounts|auth|login)\./.test(host) ||
      /\/(?:~?login|signin|sign-in|settings\/api|settings\/applications?|oauth\/applications?|developers\/apps|apps?\/new|create[-_]?app|register[-_]?app|console|dashboard)(?:\/|$)/.test(
        path
      )
    );
  } catch {
    return false;
  }
}

function isStaticOrAssetUrl(urlStr?: string): boolean {
  if (!urlStr) return false;
  try {
    const u = new URL(urlStr);
    return (
      /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|tiff|pdf|zip|tar|gz|mp4|webm|mp3|wav|ogg|css|js|map|woff2?|ttf|eot)(?:[?#]|$)/i.test(
        u.pathname
      ) ||
      /^(?:cdn|assets?|static|images?|img|media|files?|download|downloads?)\./i.test(u.hostname) ||
      /\/(?:images?|assets?|static|media|dist|bundles?|fonts?)\//i.test(u.pathname)
    );
  } catch {
    return false;
  }
}

function collectDocumentedNavigationLinks(
  inspections: UrlInspectionResult[],
  discovery: DiscoveryResult | null | undefined,
  explicitNavLinks: DocumentedNavigationLink[] | undefined,
  fallbackSourceUrl: string
): DocumentedNavigationLink[] {
  const byUrl = new Map<string, DocumentedNavigationLink>();
  const add = (entry: DocumentedNavigationLink) => {
    const norm = tryNormalizeSourceUrl(entry.url);
    if (!norm || isStaticOrAssetUrl(norm)) return;
    const prev = byUrl.get(norm);
    if (!prev || (prev.kind === 'developer_portal' && entry.kind === 'app_registration')) {
      byUrl.set(norm, { ...entry, url: norm });
    }
  };

  for (const nav of explicitNavLinks || []) {
    add(nav);
  }
  for (const insp of inspections) {
    for (const nav of insp.documentedNavigationLinks || []) {
      add(nav);
    }
  }

  for (const link of [
    ...(discovery?.sourceRelevance?.suggestedOfficialDocs || []).map((d) => ({
      title: d.title,
      url: d.url
    })),
    ...(discovery?.discoveredLinks || []).map((d) => ({
      title: d.title,
      url: d.url
    }))
  ]) {
    const norm = tryNormalizeSourceUrl(link.url);
    if (!norm || byUrl.has(norm) || isStaticOrAssetUrl(norm)) continue;
    const combined = `${link.title} ${norm}`;
    const isReg = REG_NAV_RE.test(combined);
    const isPortal = !isReg && PORTAL_NAV_RE.test(combined);
    if (!isReg && !isPortal) continue;
    const interactive = isInteractiveConsoleUrl(norm);
    add({
      label: link.title || (isReg ? 'App registration link' : 'Developer portal'),
      url: norm,
      kind: isReg ? 'app_registration' : 'developer_portal',
      status: 'documented_navigation_link',
      note: interactive
        ? 'Documented navigation link — destination is an interactive portal or console that may require login or browser JavaScript rendering; not treated as a failed documentation source.'
        : 'Documented navigation link discovered in official documentation.',
      sourceUrl: discovery?.checkedUrl || fallbackSourceUrl
    });
  }

  return Array.from(byUrl.values());
}

function resolvePortalAndRegistrationRefs(params: {
  navLinks: DocumentedNavigationLink[];
  links: { appRegLink?: string; oauthLink?: string };
  submittedUrl: string;
  checkedUrl?: string;
}): {
  developerPortal: StartHereLinkRef;
  appRegistrationLink: StartHereLinkRef;
} {
  const { navLinks, links, submittedUrl, checkedUrl } = params;
  const portalNav = navLinks.find((n) => n.kind === 'developer_portal');
  const regNav = navLinks.find((n) => n.kind === 'app_registration');

  const isDocsHubUrl = (urlStr?: string): boolean => {
    if (!urlStr) return false;
    try {
      const u = new URL(urlStr);
      return /^(?:developers?|docs|dev|api)\./i.test(u.hostname);
    } catch {
      return false;
    }
  };

  let developerPortal: StartHereLinkRef;
  if (portalNav) {
    developerPortal = {
      label: portalNav.label,
      url: portalNav.url,
      status: 'navigation_link',
      note: portalNav.note,
      sourceUrl: portalNav.sourceUrl,
      ...(portalNav.evidenceSnippet ? { evidenceQuote: portalNav.evidenceSnippet } : {})
    };
  } else if (isDocsHubUrl(submittedUrl) || isDocsHubUrl(checkedUrl)) {
    const hubUrl = (() => {
      const base = tryNormalizeSourceUrl(checkedUrl || submittedUrl) || submittedUrl;
      try {
        return new URL(base).origin;
      } catch {
        return base;
      }
    })();
    developerPortal = {
      label: 'Official developer portal / docs hub',
      url: hubUrl,
      status: 'fact',
      note: 'Derived from the inspected official developer documentation host.',
      sourceUrl: submittedUrl
    };
  } else {
    developerPortal = {
      label: 'Developer portal',
      status: 'unverified',
      note: 'Unknown — no dedicated developer portal URL was explicitly linked in the inspected pages.',
      nextAction: 'Locate the provider’s official developer dashboard or API settings page before creating credentials.'
    };
  }

  let appRegistrationLink: StartHereLinkRef;
  if (regNav) {
    appRegistrationLink = {
      label: regNav.label,
      url: regNav.url,
      status: 'navigation_link',
      note: regNav.note,
      sourceUrl: regNav.sourceUrl,
      ...(regNav.evidenceSnippet ? { evidenceQuote: regNav.evidenceSnippet } : {})
    };
  } else if (
    links.appRegLink &&
    !isStaticOrAssetUrl(links.appRegLink) &&
    /register|create[-_]?app|app[-_]?setup|console|settings\/api|oauth\/applications?|apps?\/new/i.test(
      links.appRegLink
    )
  ) {
    appRegistrationLink = {
      label: 'Documented app registration page',
      url: links.appRegLink,
      status: isInteractiveConsoleUrl(links.appRegLink) ? 'navigation_link' : 'fact',
      note: isInteractiveConsoleUrl(links.appRegLink)
        ? 'Documented navigation link — open this link in a logged-in browser session (may require login or JavaScript). Registration steps are not invented.'
        : 'Official page referencing OAuth application setup. Follow the official console workflow directly.',
      sourceUrl: links.appRegLink
    };
  } else if (developerPortal.url) {
    appRegistrationLink = {
      label: `Developer portal (${developerPortal.label})`,
      url: developerPortal.url,
      status: 'navigation_link',
      note: 'Direct OAuth client registration URL was unavailable; use the documented developer portal to locate app registration and credentials.',
      sourceUrl: developerPortal.sourceUrl
    };
  } else {
    appRegistrationLink = {
      label: 'App registration link',
      status: 'unverified',
      note: 'Unknown — no direct app creation or OAuth client registration link was extracted from the retrieved pages.',
      nextAction:
        'Open the developer portal or primary OAuth setup guide to locate where OAuth apps are registered.'
    };
  }

  return { developerPortal, appRegistrationLink };
}

function buildFallbackStartHere(params: {
  submittedUrl: string;
  canonical: CanonicalClaimEvaluation;
  developerPortal: StartHereLinkRef;
  appRegistrationLink: StartHereLinkRef;
}): GuideStartHere {
  const { submittedUrl, canonical, developerPortal, appRegistrationLink } = params;
  const { verifiedFactsByKey: factsByKey, mergedScopeEvidence } = canonical;

  const prerequisites: GuideStartHere['prerequisites'] = [];
  if (appRegistrationLink.url || developerPortal.url) {
    const activeRef = appRegistrationLink.url ? appRegistrationLink : developerPortal;
    prerequisites.push({
      text: `Access to the provider’s ${
        appRegistrationLink.url ? 'app registration page' : 'developer portal'
      } (${activeRef.url}).`,
      status:
        activeRef.status === 'navigation_link'
          ? 'navigation_link'
          : activeRef.evidenceQuote
            ? 'fact'
            : 'recommendation',
      ...(activeRef.sourceUrl ? { sourceUrl: activeRef.sourceUrl } : {}),
      ...(activeRef.evidenceQuote ? { evidenceQuote: activeRef.evidenceQuote } : {})
    });
  }

  const pkceReq = factsByKey.get('pkce_required');
  if (pkceReq) {
    prerequisites.push({
      text: `Client security requirement: ${pkceReq.fact.value}`,
      status: 'fact',
      sourceUrl: pkceReq.fact.sourceUrl || pkceReq.inspectedUrl,
      evidenceQuote: pkceReq.fact.evidenceSnippet
    });
  }
  const prodFact = factsByKey.get('production_access');
  if (prodFact) {
    prerequisites.push({
      text: `Production access condition: ${prodFact.fact.value}`,
      status: 'fact',
      sourceUrl: prodFact.fact.sourceUrl || prodFact.inspectedUrl,
      evidenceQuote: prodFact.fact.evidenceSnippet
    });
  }
  const adminFact = factsByKey.get('admin_consent');
  if (adminFact) {
    prerequisites.push({
      text: `Tenant / administrator consent: ${adminFact.fact.value}`,
      status: 'fact',
      sourceUrl: adminFact.fact.sourceUrl || adminFact.inspectedUrl,
      evidenceQuote: adminFact.fact.evidenceSnippet
    });
  }
  const leastPrivFact = factsByKey.get('scope_least_privilege');
  if (leastPrivFact) {
    prerequisites.push({
      text: `Scope policy: ${leastPrivFact.fact.value}`,
      status: 'fact',
      sourceUrl: leastPrivFact.fact.sourceUrl || leastPrivFact.inspectedUrl,
      evidenceQuote: leastPrivFact.fact.evidenceSnippet
    });
  }
  prerequisites.push({
    text: 'Unknown — confirm developer account tier, workspace/org admin role, and any credential creation prerequisites directly in the provider portal (not inferred or fabricated).',
    status: 'unverified'
  });

  const firstAction = appRegistrationLink.url
    ? appRegistrationLink.status === 'navigation_link'
      ? `Open the documented navigation link (${appRegistrationLink.url}) in a logged-in browser session to create your OAuth client, then confirm redirect URI rules before coding.`
      : `Review the official app registration reference (${appRegistrationLink.url}) to create your OAuth client and retrieve a client ID/secret.`
    : developerPortal.url
      ? `Open the developer portal (${developerPortal.url}) to locate app registration settings and confirm your OAuth client setup.`
      : `Review the primary official documentation (${submittedUrl}) to locate the developer portal and app registration link before writing OAuth code.`;

  const endpointsKnown =
    factsByKey.has('authorize_endpoint') && factsByKey.has('token_endpoint');
  const redirectKnown =
    factsByKey.has('redirect_exact_match') ||
    factsByKey.has('redirect_https') ||
    factsByKey.has('redirect_localhost') ||
    factsByKey.has('redirect_trailing_slash');
  const hasNormativeScopes = mergedScopeEvidence.some((e) => e.evidenceKind !== 'example_value');

  // Recommended implementation steps are always labeled Recommendation (or Unknown when ungrounded), NEVER Verified Fact.
  const recommendedSequence: GuideStartHere['recommendedSequence'] = [
    {
      step: 1,
      title: 'Register or confirm OAuth client credentials',
      detail: appRegistrationLink.url
        ? `Use ${appRegistrationLink.url} in your browser to inspect client settings (console steps are never fabricated).`
        : 'Unknown — locate the provider console / app settings page before configuring credentials.',
      status: appRegistrationLink.url ? 'recommendation' : 'unverified'
    },
    {
      step: 2,
      title: 'Configure redirect URIs & PKCE rules',
      detail:
        redirectKnown || factsByKey.has('pkce_support') || factsByKey.has('pkce_required')
          ? 'Apply the verified redirect URI matching and PKCE rules from Section 2; confirm any remaining Unknown flags.'
          : 'Unknown — confirm HTTPS, localhost, exact matching, and PKCE enforcement in official docs before registering callback URLs.',
      status:
        redirectKnown || factsByKey.has('pkce_support') || factsByKey.has('pkce_required')
          ? 'recommendation'
          : 'unverified'
    },
    {
      step: 3,
      title: 'Select least-privilege OAuth scopes',
      detail:
        mergedScopeEvidence.length > 0
          ? `${mergedScopeEvidence.length} scope identifier${mergedScopeEvidence.length === 1 ? '' : 's'} extracted below; audit against your minimum product requirements.`
          : 'Unknown — open the official scopes/permissions reference and verify each needed scope individually.',
      status: hasNormativeScopes ? 'recommendation' : 'unverified'
    },
    {
      step: 4,
      title: 'Build Authorization Code exchange & token lifecycle',
      detail: endpointsKnown
        ? 'Wire verified authorize and token endpoints from Section 2, using runtime expires_in and verifying refresh/rotation behavior.'
        : 'Unknown — confirm exact authorize/token endpoints and token rotation policy before implementing token storage.',
      status: endpointsKnown ? 'recommendation' : 'unverified'
    },
    {
      step: 5,
      title: 'Check production access, marketplace review & admin consent',
      detail:
        factsByKey.has('production_access') ||
        factsByKey.has('marketplace_review') ||
        factsByKey.has('admin_consent')
          ? 'Review Sections 4 & 5 before launch — production access, marketplace listing approval, and customer admin consent are separate gates.'
          : 'Unknown — confirm whether moving beyond development/sandbox requires production access, marketplace review, or customer admin consent.',
      status:
        factsByKey.has('production_access') ||
        factsByKey.has('marketplace_review') ||
        factsByKey.has('admin_consent')
          ? 'recommendation'
          : 'unverified'
    }
  ];

  return {
    developerPortal,
    appRegistrationLink,
    prerequisites,
    firstAction,
    recommendedSequence
  };
}

export function buildStartHereForLiveGuide(
  guide: LiveGeneratedGuide,
  discovery?: DiscoveryResult | null,
  inspectionsByUrl?: Record<string, UrlInspectionResult>
): GuideStartHere {
  const normalizedInspections = inspectionsByUrl ? normalizeInspectionsMap(inspectionsByUrl) : {};
  const inspections = Object.values(normalizedInspections);
  const baseSubmitted =
    tryNormalizeSourceUrl(guide.websiteUrl) ||
    tryNormalizeSourceUrl(discovery?.checkedUrl) ||
    tryNormalizeSourceUrl(guide.sources[0]?.url) ||
    guide.websiteUrl ||
    '';

  // Include live guide source URLs as discovery candidates so portal/registration links are always matched.
  const syntheticDiscovery: DiscoveryResult | null = {
    checkedUrl: discovery?.checkedUrl || baseSubmitted,
    discoveredLinks: [
      ...(discovery?.discoveredLinks || []),
      ...guide.sources.map((s) => ({ title: s.title, url: s.url }))
    ],
    notes: discovery?.notes || [],
    ...(discovery?.sourceRelevance ? { sourceRelevance: discovery.sourceRelevance } : {})
  };

  const navLinks = collectDocumentedNavigationLinks(
    inspections,
    syntheticDiscovery,
    undefined,
    baseSubmitted
  );
  const linkPool = collectLinkPool(syntheticDiscovery, inspections, baseSubmitted);
  const appRegLink = pickRelevantOfficialLink(
    /register|create[-_]?app|app[-_]?setup|console|credential|apps?/i,
    linkPool,
    baseSubmitted
  );
  const { developerPortal, appRegistrationLink } = resolvePortalAndRegistrationRefs({
    navLinks,
    links: { appRegLink },
    submittedUrl: baseSubmitted,
    checkedUrl: syntheticDiscovery.checkedUrl
  });

  const prerequisites: GuideStartHere['prerequisites'] = [];
  if (appRegistrationLink.url || developerPortal.url) {
    const activeRef = appRegistrationLink.url ? appRegistrationLink : developerPortal;
    prerequisites.push({
      text: `Access to the provider’s ${
        appRegistrationLink.url ? 'app registration page' : 'developer portal'
      } (${activeRef.url}).`,
      status: activeRef.status === 'navigation_link' ? 'navigation_link' : 'recommendation',
      ...(activeRef.sourceUrl ? { sourceUrl: activeRef.sourceUrl } : {})
    });
  }
  for (const req of guide.approvalRequirements) {
    if (req.status === 'fact') {
      prerequisites.push({
        text: `${req.requirement}: ${req.detail}`,
        status: 'fact',
        ...(req.sourceUrl ? { sourceUrl: req.sourceUrl } : {})
      });
    }
  }
  if (prerequisites.length === 0) {
    prerequisites.push({
      text: 'Unknown — confirm developer account tier, organization permissions, and credential prerequisites directly in official vendor documentation.',
      status: 'unverified'
    });
  }

  const firstAction = guide.immediateNextAction?.trim()
    ? guide.immediateNextAction.trim()
    : appRegistrationLink.url
      ? appRegistrationLink.status === 'navigation_link'
        ? `Open the documented navigation link (${appRegistrationLink.url}) in a logged-in browser session to create your OAuth app, then review the OAuth configuration steps below.`
        : `Open the official app registration documentation (${appRegistrationLink.url}) to create client credentials before implementing Step 1.`
      : developerPortal.url
        ? `Open the developer portal (${developerPortal.url}) to locate app registration settings and confirm official OAuth requirements.`
        : `Verify the official developer portal and app registration URL before writing integration code.`;

  // Recommended sequence steps are instructional recommendations, NEVER labeled Verified Fact.
  const recommendedSequence: GuideStartHere['recommendedSequence'] =
    guide.oauthConfigurationSteps.length > 0
      ? guide.oauthConfigurationSteps.slice(0, 6).map((s, idx) => ({
          step: idx + 1,
          title: s.title,
          detail: s.instruction,
          status:
            s.status === 'unverified'
              ? 'unverified'
              : s.status === 'conflicting'
                ? 'conflicting'
                : 'recommendation'
        }))
      : [
          {
            step: 1,
            title: 'Locate developer portal & register OAuth client',
            detail:
              appRegistrationLink.url ||
              'Unknown — find the provider’s OAuth client registration console.',
            status: appRegistrationLink.url ? 'recommendation' : 'unverified'
          },
          {
            step: 2,
            title: 'Confirm OAuth endpoints, PKCE, scopes & approval gates',
            detail:
              'Inspect official documentation URLs to verify exact endpoints, scopes, and production/marketplace approval rules.',
            status: 'unverified'
          }
        ];

  return {
    developerPortal,
    appRegistrationLink,
    prerequisites,
    firstAction,
    recommendedSequence
  };
}

export function buildFallbackGuideFromInspections(
  params: BuildFallbackGuideParams
): EvidenceBasedFallbackGuide {
  const {
    appName,
    submittedUrl,
    inspectionsByUrl,
    discovery = null,
    documentedNavigationLinks: explicitNavLinks,
    pagesFailed = [],
    generatedAt = new Date().toISOString(),
    maxAdditionalPages = DEFAULT_MAX_ADDITIONAL_PAGES
  } = params;

  const inspections = Object.values(inspectionsByUrl);
  const canonical = evaluateCanonicalClaimsFromInspections(inspections);
  const {
    verifiedFactsByKey: factsByKey,
    attributedCountsByUrl,
    mergedScopeEvidence,
    verifiedClaimCount: uniqueClaimsVerified,
    conflictingClaimCount,
    exampleOnlyClaimCount,
    totalClaims: totalChecklistClaims
  } = canonical;
  const normalizedSubmitted = tryNormalizeSourceUrl(submittedUrl) ?? submittedUrl.trim();
  const linkPool = collectLinkPool(discovery, inspections, normalizedSubmitted);
  const documentedNavigationLinks = collectDocumentedNavigationLinks(
    inspections,
    discovery,
    explicitNavLinks,
    normalizedSubmitted
  );

  const links = {
    appRegLink: pickRelevantOfficialLink(/register|create[-_]?app|app[-_]?setup|console|credential|apps?/i, linkPool, normalizedSubmitted),
    oauthLink: pickRelevantOfficialLink(/oauth|authoriz|pkce|auth/i, linkPool, normalizedSubmitted),
    tokenLink: pickRelevantOfficialLink(/token|refresh|oauth|revok/i, linkPool, normalizedSubmitted),
    redirectLink: pickRelevantOfficialLink(/redirect|callback|oauth/i, linkPool, normalizedSubmitted),
    scopesLink: pickRelevantOfficialLink(/scope|permission|oauth/i, linkPool, normalizedSubmitted),
    productionLink: pickRelevantOfficialLink(/production|go[-_]?live|public[-_]?app|distribution|launch/i, linkPool, normalizedSubmitted),
    marketplaceLink: pickRelevantOfficialLink(/marketplace|directory|listing|submit|review|publish|security[-_]?review|verif/i, linkPool, normalizedSubmitted),
    adminLink: pickRelevantOfficialLink(/admin|consent|enterprise|workspace|organization|install/i, linkPool, normalizedSubmitted)
  };

  const sources: FallbackGuideSource[] = inspections
    .map((insp) => {
      const inspectedUrl = tryNormalizeSourceUrl(insp.inspectedUrl) ?? insp.inspectedUrl;
      return {
        requestedUrl: tryNormalizeSourceUrl(insp.requestedUrl) ?? undefined,
        inspectedUrl,
        contentUrl: insp.contentUrl,
        pageTitle: insp.pageTitle,
        httpStatus: insp.httpStatus,
        sourceFormat: insp.sourceFormat,
        factsCount: insp.facts.length,
        attributedClaimsCount: attributedCountsByUrl.get(inspectedUrl) ?? 0
      };
    })
    .sort((a, b) => {
      if (b.attributedClaimsCount !== a.attributedClaimsCount) {
        return b.attributedClaimsCount - a.attributedClaimsCount;
      }
      return a.inspectedUrl.localeCompare(b.inspectedUrl);
    });

  const missingItems = CANONICAL_CLAIM_REGISTRY
    .filter((c) => !factsByKey.has(c.key))
    .map((c) =>
      canonical.conflictingClaimsByKey.has(c.key)
        ? `${c.label} (Conflicting Evidence)`
        : canonical.exampleFactsByKey.has(c.key)
          ? `${c.label} (Example Value only)`
          : c.label
    );

  const authorizeEndpointItem =
    factsByKey.has('authorize_endpoint') ||
    canonical.conflictingClaimsByKey.has('authorize_endpoint') ||
    canonical.exampleFactsByKey.has('authorize_endpoint')
      ? formatFromClaim('authorize_endpoint', 'Authorization endpoint', canonical, {
          nextAction: 'Verify the exact authorization endpoint URL in the official OAuth reference.',
          suggestedUrl: links.oauthLink
        })
      : discovery?.authorizationEndpoint
        ? {
            key: 'authorize_endpoint',
            label: 'Authorization endpoint',
            value: `Unknown (unverified .well-known metadata advertised: ${discovery.authorizationEndpoint})`,
            status: 'unverified' as const,
            note: 'Metadata discovery alone does not confirm the endpoint is current or intended for your app type.',
            nextAction: 'Confirm this authorization endpoint in the official OAuth documentation before coding.',
            suggestedUrl: links.oauthLink
          }
        : formatUnknown(
            'authorize_endpoint',
            'Authorization endpoint',
            'not confirmed in inspected pages.',
            'Open the official OAuth reference to locate the authorization endpoint URL.',
            links.oauthLink
          );

  const tokenEndpointItem =
    factsByKey.has('token_endpoint') ||
    canonical.conflictingClaimsByKey.has('token_endpoint') ||
    canonical.exampleFactsByKey.has('token_endpoint')
      ? formatFromClaim('token_endpoint', 'Token exchange endpoint', canonical, {
          nextAction: 'Verify the exact token exchange endpoint URL in the official OAuth reference.',
          suggestedUrl: links.tokenLink
        })
      : discovery?.tokenEndpoint
        ? {
            key: 'token_endpoint',
            label: 'Token exchange endpoint',
            value: `Unknown (unverified .well-known metadata advertised: ${discovery.tokenEndpoint})`,
            status: 'unverified' as const,
            note: 'Metadata discovery alone does not confirm the endpoint is current or intended for your app type.',
            nextAction: 'Confirm this token exchange endpoint in the official OAuth documentation before coding.',
            suggestedUrl: links.tokenLink
          }
        : formatUnknown(
            'token_endpoint',
            'Token exchange endpoint',
            'not confirmed in inspected pages.',
            'Open the official OAuth reference to locate the token exchange endpoint URL.',
            links.tokenLink
          );

  const { developerPortal, appRegistrationLink } = resolvePortalAndRegistrationRefs({
    navLinks: documentedNavigationLinks,
    links,
    submittedUrl: normalizedSubmitted,
    checkedUrl: discovery?.checkedUrl
  });

  const startHere = buildFallbackStartHere({
    submittedUrl: normalizedSubmitted,
    canonical,
    developerPortal,
    appRegistrationLink
  });

  const appRegistration: FallbackGuideItem[] = [
    appRegistrationLink.url
      ? {
          key: 'developer_console_url',
          label: 'Developer console / app registration URL',
          value: appRegistrationLink.url,
          status: appRegistrationLink.status === 'navigation_link' ? 'navigation_link' : 'fact',
          sourceUrl: appRegistrationLink.sourceUrl || appRegistrationLink.url,
          ...(appRegistrationLink.evidenceQuote
            ? { evidenceQuote: appRegistrationLink.evidenceQuote }
            : {}),
          note:
            appRegistrationLink.status === 'navigation_link'
              ? 'Documented navigation link (destination may require login or JavaScript rendering; not treated as a failed doc source). Console registration clicks are never fabricated.'
              : 'Extracted from official documentation. Console registration steps are never fabricated.'
        }
      : formatUnknown(
          'developer_console_url',
          'Developer console / app registration URL',
          'no direct app registration link was extracted; automated extraction does not infer or fabricate app creation steps.',
          'Open the provider’s developer portal / app settings docs to verify app creation steps and app-type options.',
          developerPortal.url || links.appRegLink
        ),
    formatUnknown(
      'client_credentials_setup',
      'Client ID & client secret setup',
      'verify credential creation, rotation, and confidential vs public client options directly in the provider console.',
      'Inspect the developer app setup guide for client credential creation and secret rotation instructions.',
      appRegistrationLink.url || links.appRegLink
    ),
    buildCombinedRedirectRuleItem(canonical, links.redirectLink)
  ];

  const oauthConfiguration: FallbackGuideItem[] = [
    formatFromClaim('auth_code_grant', 'Authorization Code grant', canonical, {
      nextAction: 'Verify supported OAuth grant types in the official OAuth setup documentation.',
      suggestedUrl: links.oauthLink
    }),
    formatFromClaim('refresh_grant', 'Refresh token grant', canonical, {
      nextAction: 'Confirm whether grant_type=refresh_token is supported in the official token documentation.',
      suggestedUrl: links.tokenLink
    }),
    authorizeEndpointItem,
    tokenEndpointItem,
    formatFromClaim('revoke_endpoint', 'Token revocation endpoint', canonical, {
      nextAction: 'Check the official OAuth reference for a token revocation endpoint and disconnect procedure.',
      suggestedUrl: links.tokenLink
    }),
    formatFromClaim('pkce_support', 'PKCE support & parameters', canonical, {
      nextAction: 'Search the OAuth docs for PKCE, code_challenge, and code_verifier support.',
      suggestedUrl: links.oauthLink
    }),
    formatFromClaim('pkce_required', 'PKCE mandatory / required', canonical, {
      nextAction: 'Confirm whether PKCE is mandatory for public/confidential apps in the official OAuth guide.',
      suggestedUrl: links.oauthLink
    }),
    formatFromClaim('pkce_s256', 'PKCE S256 challenge method', canonical, {
      nextAction: 'Check whether S256 is required or if other code_challenge_method values are allowed.',
      suggestedUrl: links.oauthLink
    }),
    formatFromClaim('redirect_exact_match', 'Redirect URI exact match', canonical, {
      nextAction: 'Check callback URI validation rules for exact string matching requirements.',
      suggestedUrl: links.redirectLink
    }),
    formatFromClaim('redirect_https', 'Redirect URI HTTPS requirement', canonical, {
      nextAction: 'Verify HTTPS enforcement rules for production redirect URIs.',
      suggestedUrl: links.redirectLink
    }),
    formatFromClaim('redirect_localhost', 'Redirect URI localhost exception', canonical, {
      nextAction: 'Check whether localhost / 127.0.0.1 HTTP callbacks are allowed for local development.',
      suggestedUrl: links.redirectLink
    }),
    formatFromClaim('redirect_trailing_slash', 'Redirect URI trailing-slash rule', canonical, {
      nextAction: 'Verify whether trailing slashes are ignored or must match character-for-character.',
      suggestedUrl: links.redirectLink
    }),
    formatFromClaim('auth_code_ttl', 'Authorization code expiry', canonical, {
      nextAction: 'Verify how long an authorization code remains valid before exchange.',
      suggestedUrl: links.tokenLink
    }),
    formatFromClaim('access_token_ttl', 'Access token expiration', canonical, {
      nextAction: 'Confirm guaranteed access token lifetime policy (do not rely solely on sample JSON expires_in values).',
      suggestedUrl: links.tokenLink
    }),
    formatFromClaim('refresh_token_ttl', 'Refresh token expiration', canonical, {
      nextAction: 'Confirm refresh token expiry, inactivity timeouts, and re-authorization behavior.',
      suggestedUrl: links.tokenLink
    }),
    formatFromClaim('refresh_rotation', 'Refresh token rotation', canonical, {
      nextAction: 'Check whether each refresh returns a new refresh token (rotation) or reuses the existing token.',
      suggestedUrl: links.tokenLink
    }),
    formatFromClaim('refresh_old_tokens_invalid', 'Previous tokens invalidated after refresh', canonical, {
      nextAction: 'Verify whether old access/refresh tokens are immediately invalidated after a refresh.',
      suggestedUrl: links.tokenLink
    }),
    formatFromClaim('refresh_retry_grace_window', 'Refresh retry grace window', canonical, {
      nextAction: 'Check whether network retries during rotation have a grace window returning the same token pair.',
      suggestedUrl: links.tokenLink
    }),
    formatFromClaim('refresh_stale_token_failure', 'Stale refresh token error behavior', canonical, {
      nextAction: 'Verify the exact HTTP status and error code returned for reused or expired refresh tokens.',
      suggestedUrl: links.tokenLink
    })
  ];

  const scopeIdentifiersItem: FallbackGuideItem =
    mergedScopeEvidence.length > 0
      ? (() => {
          const allExample = mergedScopeEvidence.every((e) => e.evidenceKind === 'example_value');
          return {
            key: 'scope_identifiers',
            label: 'Documented scope identifiers (individually evidenced)',
            value: mergedScopeEvidence.map((e) => e.scope).join(', '),
            status: allExample ? 'example_value' : 'fact',
            evidenceKind: allExample ? 'example_value' : 'requirement',
            sourceUrl: mergedScopeEvidence[0].sourceUrl,
            scopeEvidence: mergedScopeEvidence,
            note: allExample
              ? 'Each scope below was individually matched only in example requests/payloads — confirm definitions and permission tiers in the dedicated scopes catalog.'
              : 'Every scope identifier below has its own individual verbatim quote and source URL. No scope is verified from another scope’s evidence.',
            ...(allExample
              ? {
                  nextAction: 'Open the dedicated OAuth scopes reference to verify each scope’s exact behavior and review tier.',
                  suggestedUrl: links.scopesLink
                }
              : {})
          };
        })()
      : discovery?.scopesSupported && discovery.scopesSupported.length > 0
        ? {
            key: 'scope_identifiers',
            label: 'Documented scope identifiers (individually evidenced)',
            value: `Unknown (unverified .well-known scopes_supported advertised: ${discovery.scopesSupported.slice(0, 12).join(', ')})`,
            status: 'unverified',
            note: 'Discovery metadata is not backed by per-scope documentation quotes.',
            nextAction: 'Open the official scopes/permissions reference to confirm exact scope names and permission tiers.',
            suggestedUrl: links.scopesLink
          }
        : formatUnknown(
            'scope_identifiers',
            'Documented scope identifiers (individually evidenced)',
            'no individual scope identifiers with verbatim supporting quotes were found.',
            'Locate the dedicated OAuth scopes/permissions catalog and verify only the least-privilege scopes your integration needs.',
            links.scopesLink
          );

  const permissions: FallbackGuideItem[] = [
    formatFromClaim('scope_delimiter', 'Scope parameter delimiter', canonical, {
      nextAction: 'Check whether multiple scopes must be space-delimited or comma-separated in the authorize request.',
      suggestedUrl: links.scopesLink
    }),
    scopeIdentifiersItem,
    formatFromClaim('scope_least_privilege', 'Least-privilege / elevated review scopes', canonical, {
      nextAction: 'Confirm whether any requested scopes are restricted/sensitive or trigger elevated security review.',
      suggestedUrl: links.scopesLink
    })
  ];

  // Explicitly distinguish: (1) OAuth production access, (2) Marketplace listing approval, (3) Customer admin consent.
  const productionAccess: FallbackGuideItem[] = [
    formatFromClaim('production_access', 'OAuth production access (separate from marketplace listing)', canonical, {
      unknownDetail: 'no quoted criteria distinguish development/sandbox mode from production/public OAuth access.',
      nextAction: 'Check the provider’s production access, public distribution, or go-live docs to confirm whether unreviewed public OAuth installs are allowed or capped.',
      suggestedUrl: links.productionLink
    }),
    formatFromClaim('redirect_https', 'Production callback HTTPS requirement', canonical, {
      nextAction: 'Confirm HTTPS requirements specifically for production redirect URIs.',
      suggestedUrl: links.redirectLink
    })
  ];

  const approvalRequirements: FallbackGuideItem[] = [
    formatFromClaim('marketplace_review', 'Marketplace listing & app review (vendor-side listing approval)', canonical, {
      unknownDetail: 'not confirmed separately from OAuth production access or customer admin consent.',
      nextAction: 'Open the provider’s marketplace submission criteria and security review guide to confirm listing eligibility and audit requirements.',
      suggestedUrl: links.marketplaceLink
    }),
    formatFromClaim('review_timeline', 'Published review timeline (external wait time)', canonical, {
      unknownDetail: 'no published review timeline was quoted in the inspected pages.',
      nextAction: 'Check the marketplace review guidelines or developer submission dashboard for published review turnaround times.',
      suggestedUrl: links.marketplaceLink
    }),
    formatFromClaim('scope_least_privilege', 'Elevated / restricted scope review', canonical, {
      unknownDetail: 'not confirmed whether sensitive scopes require separate review.',
      nextAction: 'Verify in the scopes catalog whether specific permissions trigger additional security review.',
      suggestedUrl: links.scopesLink
    }),
    formatFromClaim('admin_consent', 'Customer administrator consent (separate per-tenant approval)', canonical, {
      unknownDetail: 'not confirmed whether customer workspace/org admins must pre-approve installs.',
      nextAction: 'Check enterprise / workspace admin approval documentation to see whether end users can self-install or require admin consent.',
      suggestedUrl: links.adminLink
    })
  ];

  const effortEstimates = buildEffortEstimateItems(canonical, links.marketplaceLink);
  const blockers = buildBlockerItems(canonical, pagesFailed, links);

  const pagesInspectedCount = inspections.length;
  const additionalPagesInspectedCount = Math.max(0, pagesInspectedCount - 1);
  const pagesAttempted = Array.from(
    new Set(
      (params.pagesAttempted && params.pagesAttempted.length > 0
        ? params.pagesAttempted
        : [
            normalizedSubmitted,
            ...inspections.map((i) => tryNormalizeSourceUrl(i.requestedUrl) ?? i.inspectedUrl),
            ...pagesFailed.map((f) => f.url)
          ]
      ).filter(Boolean)
    )
  );

  return {
    appName: appName.trim() || 'Integration',
    submittedUrl: normalizedSubmitted,
    generatedAt,
    label: FALLBACK_GUIDE_LABEL,
    disclaimer: FALLBACK_DISCLAIMER,
    startHere,
    documentedNavigationLinks,
    pagesInspectedCount,
    additionalPagesInspectedCount,
    maxAdditionalPages,
    pagesAttempted,
    pagesFailed,
    uniqueClaimsVerified,
    totalChecklistClaims,
    conflictingClaimsCount: conflictingClaimCount,
    exampleOnlyClaimsCount: exampleOnlyClaimCount,
    sections: {
      appRegistration,
      oauthConfiguration,
      permissions,
      productionAccess,
      approvalRequirements,
      effortEstimates,
      blockers
    },
    sources,
    missingItems
  };
}

function epistemicStatusLabel(status: EpistemicStatus, evidenceKind?: 'requirement' | 'example_value'): string {
  if (status === 'conflicting') return 'Conflicting Evidence';
  if (status === 'example_value' || evidenceKind === 'example_value') return 'Example Value';
  if (status === 'navigation_link') return 'Documented Navigation Link';
  if (status === 'recommendation') return 'Recommendation';
  if (status === 'estimate') return 'Estimate';
  if (status === 'fact') return 'Verified Fact';
  return 'Unknown';
}

function statusTag(item: FallbackGuideItem): string {
  return epistemicStatusLabel(item.status, item.evidenceKind);
}

function startHereRefStatusLabel(ref: StartHereLinkRef): string {
  if (ref.status === 'navigation_link') return 'Documented Navigation Link';
  if (ref.status === 'fact') return 'Verified Fact';
  return 'Unknown';
}

function renderStartHereMarkdown(startHere: GuideStartHere): string {
  const lines: string[] = ['## Start Here', ''];

  lines.push(
    `- **Developer Portal** [${startHereRefStatusLabel(startHere.developerPortal)}]: ${
      startHere.developerPortal.url
        ? `${startHere.developerPortal.label} (${startHere.developerPortal.url})`
        : startHere.developerPortal.label
    }`
  );
  lines.push(`  - *Details:* ${startHere.developerPortal.note}`);
  if (startHere.developerPortal.evidenceQuote) {
    lines.push(`  > “${startHere.developerPortal.evidenceQuote.replace(/\s+/g, ' ').trim()}”`);
  }

  lines.push(
    `- **App Registration Link** [${startHereRefStatusLabel(startHere.appRegistrationLink)}]: ${
      startHere.appRegistrationLink.url
        ? `${startHere.appRegistrationLink.label} (${startHere.appRegistrationLink.url})`
        : startHere.appRegistrationLink.label
    }`
  );
  lines.push(`  - *Details:* ${startHere.appRegistrationLink.note}`);
  if (startHere.appRegistrationLink.evidenceQuote) {
    lines.push(`  > “${startHere.appRegistrationLink.evidenceQuote.replace(/\s+/g, ' ').trim()}”`);
  }

  lines.push(`- **First Action:** ${startHere.firstAction}`);
  lines.push('');

  lines.push('### Prerequisites', '');
  for (const pre of startHere.prerequisites) {
    lines.push(`- [${epistemicStatusLabel(pre.status)}] ${pre.text}`);
    if (pre.evidenceQuote) {
      lines.push(`  > “${pre.evidenceQuote.replace(/\s+/g, ' ').trim()}”`);
    }
  }
  lines.push('');

  lines.push('### Recommended Sequence of Setup Steps', '');
  for (const step of startHere.recommendedSequence) {
    lines.push(`${step.step}. **${step.title}** [${epistemicStatusLabel(step.status)}]: ${step.detail}`);
  }
  lines.push('');

  return lines.join('\n');
}

function renderMarkdownSection(title: string, items: FallbackGuideItem[]): string {
  const lines: string[] = [`## ${title}`, ''];
  for (const item of items) {
    lines.push(`- **${item.label}** [${statusTag(item)}]: ${item.value}`);
    if (item.conflicts && item.conflicts.length > 0) {
      for (const [idx, c] of item.conflicts.entries()) {
        lines.push(
          `  - *Conflicting claim ${idx + 1}:* \`${c.value}\` — “${c.evidenceQuote.replace(/\s+/g, ' ').trim()}” (${c.sourceUrl})`
        );
      }
    } else if (item.scopeEvidence && item.scopeEvidence.length > 0) {
      for (const se of item.scopeEvidence) {
        const tag = se.evidenceKind === 'example_value' ? 'Example Value' : 'Verified Fact';
        lines.push(`  - \`${se.scope}\` [${tag}]: “${se.evidenceSnippet.replace(/\s+/g, ' ').trim()}” (${se.sourceUrl})`);
      }
    } else if (item.evidenceQuote) {
      lines.push(`  > “${item.evidenceQuote.replace(/\s+/g, ' ').trim()}”`);
    }
    if (item.note) {
      lines.push(`  - *Note:* ${item.note}`);
    }
    if (
      item.sourceUrl &&
      !(item.scopeEvidence && item.scopeEvidence.length > 0) &&
      !(item.conflicts && item.conflicts.length > 0)
    ) {
      lines.push(`  - *Source:* ${item.sourceUrl}`);
    }
    if (item.nextAction) {
      lines.push(`  - *Next action:* ${item.nextAction}`);
    }
    if (item.suggestedUrl) {
      lines.push(`  - *Relevant docs:* ${item.suggestedUrl}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function formatFallbackGuideMarkdown(guide: EvidenceBasedFallbackGuide): string {
  const lines: string[] = [
    `# ${guide.appName} — OAuth Onboarding Guide`,
    '',
    `> **${guide.label}**`,
    `> ${guide.disclaimer}`,
    '',
    `- **Submitted URL:** ${guide.submittedUrl}`,
    `- **Generated:** ${guide.generatedAt}`,
    `- **Pages inspected:** ${guide.pagesInspectedCount} (${guide.additionalPagesInspectedCount} additional discovered page${guide.additionalPagesInspectedCount === 1 ? '' : 's'}, max ${guide.maxAdditionalPages})`,
    `- **Verified normative unique claims:** ${guide.uniqueClaimsVerified} of ${guide.totalChecklistClaims}`,
    ...(guide.conflictingClaimsCount && guide.conflictingClaimsCount > 0
      ? [
          `- **Conflicting evidence claims (excluded from verified count):** ${guide.conflictingClaimsCount}`
        ]
      : []),
    `- **Failed page retrievals:** ${guide.pagesFailed.length}`,
    '',
    renderStartHereMarkdown(guide.startHere),
    renderMarkdownSection('1. App Registration', guide.sections.appRegistration),
    renderMarkdownSection('2. OAuth Configuration', guide.sections.oauthConfiguration),
    renderMarkdownSection('3. Permissions & Scopes', guide.sections.permissions),
    renderMarkdownSection('4. Production Access (Separate from Marketplace & Admin Consent)', guide.sections.productionAccess),
    renderMarkdownSection('5. Approval Requirements (Marketplace Listing & Admin Consent)', guide.sections.approvalRequirements),
    renderMarkdownSection('6. Effort Estimates (Task-Based; Separate from Approval Wait Time)', guide.sections.effortEstimates),
    renderMarkdownSection('7. Blockers & Unknowns', guide.sections.blockers),
    '## Inspected Sources',
    ''
  ];

  if (guide.sources.length === 0) {
    lines.push('- None retrieved.');
  } else {
    for (const src of guide.sources) {
      const titlePart = src.pageTitle ? ` — ${src.pageTitle}` : '';
      lines.push(
        `- ${src.inspectedUrl}${titlePart} (HTTP ${src.httpStatus}, ${src.factsCount} extracted, ${src.attributedClaimsCount} attributed unique claim${src.attributedClaimsCount === 1 ? '' : 's'})`
      );
      if (src.contentUrl && src.contentUrl !== src.inspectedUrl) {
        lines.push(`  - Companion parsed: ${src.contentUrl}`);
      }
    }
  }
  lines.push('');

  if (guide.documentedNavigationLinks && guide.documentedNavigationLinks.length > 0) {
    lines.push('## Documented Navigation Links (Login / JS Console Pages)', '');
    for (const nav of guide.documentedNavigationLinks) {
      lines.push(`- **${nav.label}** [Documented Navigation Link]: ${nav.url} — ${nav.note} (found in ${nav.sourceUrl})`);
    }
    lines.push('');
  }

  if (guide.pagesFailed.length > 0) {
    lines.push('## Failed Page Retrievals', '');
    for (const failed of guide.pagesFailed) {
      lines.push(`- ${failed.url}: ${failed.error}`);
    }
    lines.push('');
  }

  if (guide.missingItems.length > 0) {
    lines.push('## Remaining Unknown / Unconfirmed Claims', '');
    for (const label of guide.missingItems) {
      lines.push(`- ${label}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}

export function formatLiveGuideMarkdown(
  guide: LiveGeneratedGuide,
  discovery?: DiscoveryResult | null,
  startHereOverride?: GuideStartHere | null
): string {
  const statusLabel = (s: EpistemicStatus) => epistemicStatusLabel(s);
  const startHere = startHereOverride ?? buildStartHereForLiveGuide(guide, discovery);

  const lines: string[] = [
    `# ${guide.appName} — Live Researched OAuth Onboarding Guide`,
    '',
    `- **Research Mode:** ${guide.researchMode ?? 'Live AI Agent'}`,
    `- **Generated:** ${guide.generatedAt}`,
    ...(guide.websiteUrl ? [`- **Website:** ${guide.websiteUrl}`] : []),
    '',
    renderStartHereMarkdown(startHere),
    '## Estimated Effort & Difficulty (Separate from Approval Wait Times)',
    '',
    `- **Difficulty:** ${guide.estimatedEffort.difficulty}`,
    ...(guide.estimatedEffort.reasoning
      ? [`- **Difficulty Reasoning:** ${guide.estimatedEffort.reasoning}`]
      : []),
    `- **Engineering Effort** [${statusLabel(guide.estimatedEffort.status)}]: ${guide.estimatedEffort.summary}`,
    `- **External Approval Waiting Time (Separate):** ${
      guide.estimatedEffort.approvalWaitTime || 'Unknown — not confirmed in retrieved documentation.'
    }`,
    '',
    '## OAuth Configuration Steps',
    ''
  ];

  for (const s of guide.oauthConfigurationSteps) {
    const src = s.sourceUrl ? ` *(Source: ${s.sourceUrl})*` : '';
    lines.push(`${s.step}. **${s.title}** [${statusLabel(s.status)}]: ${s.instruction}${src}`);
  }
  lines.push('');

  lines.push('## Required Scopes (Mandatory vs. Available)', '');
  if (guide.requiredScopes.length === 0) {
    lines.push('- Unknown — no specific scopes confirmed from retrieved documentation.');
  } else {
    for (const sc of guide.requiredScopes) {
      const catLabel =
        sc.scopeCategory === 'api_capability'
          ? 'API Capability'
          : sc.scopeCategory === 'example_identifier'
            ? 'Example Identifier'
            : 'OAuth Scope';
      const reqLabel =
        sc.requirementType === 'mandatory'
          ? 'Mandatory'
          : sc.requirementType === 'available'
            ? 'Available'
            : sc.requirementType === 'example'
              ? 'Example'
              : sc.requirementType === 'unverified'
                ? 'Unverified'
                : null;
      const src = sc.sourceUrl ? ` *(Source: ${sc.sourceUrl})*` : '';
      lines.push(
        `- \`${sc.scope}\` [${catLabel}${reqLabel ? `, ${reqLabel}` : ''}] [${statusLabel(sc.status)}]: ${sc.purpose}${src}`
      );
    }
  }
  lines.push('');

  lines.push('## Approval Requirements (App Registration, Production Access, Marketplace Listing & Admin Consent)', '');
  if (guide.approvalRequirements.length === 0) {
    lines.push('- Unknown — no specific approval gates confirmed from retrieved documentation.');
  } else {
    for (const a of guide.approvalRequirements) {
      const src = a.sourceUrl ? ` *(Source: ${a.sourceUrl})*` : '';
      lines.push(`- **${a.requirement}** [${statusLabel(a.status)}]: ${a.detail}${src}`);
    }
  }
  lines.push('');

  if (guide.blockers && guide.blockers.length > 0) {
    lines.push('## Major Requirements & Blockers', '');
    for (const b of guide.blockers) {
      lines.push(`- ${b}`);
    }
    lines.push('');
  }

  if (
    (guide.agentAccomplishments && guide.agentAccomplishments.length > 0) ||
    (guide.manualDeveloperActions && guide.manualDeveloperActions.length > 0)
  ) {
    lines.push('## Agent Accomplishments vs. Manual Developer Actions', '');
    lines.push('### What the Agent Investigated & Verified', '');
    if (guide.agentAccomplishments && guide.agentAccomplishments.length > 0) {
      for (const item of guide.agentAccomplishments) {
        lines.push(`- ${item}`);
      }
    } else {
      lines.push('- Performed live HTTP discovery and official documentation inspection.');
    }
    lines.push('');
    lines.push('### What You Must Complete Manually', '');
    if (guide.manualDeveloperActions && guide.manualDeveloperActions.length > 0) {
      for (const item of guide.manualDeveloperActions) {
        lines.push(`- ${item}`);
      }
    } else {
      lines.push('- Log in to the developer portal to create OAuth credentials and submit any required app review.');
    }
    lines.push('');
  }

  if (guide.agentTrace && guide.agentTrace.length > 0) {
    lines.push('### Agent Tool Execution Log', '');
    for (const entry of guide.agentTrace) {
      const targetPart = entry.target ? ` (${entry.target})` : '';
      lines.push(`- Step ${entry.step} [${entry.status}] \`${entry.tool}\`${targetPart}: ${entry.summary}`);
    }
    lines.push('');
  }

  lines.push('## Unresolved Blockers & Uncertainties', '');
  if (guide.uncertainties.length === 0) {
    lines.push('- None explicitly reported. Verify production access, scopes, and review rules in the official developer portal.');
  } else {
    for (const u of guide.uncertainties) {
      lines.push(`- ${u}`);
    }
  }
  lines.push('');

  lines.push('## Sources & Evidence Links', '');
  const seen = new Set<string>();
  for (const src of guide.sources) {
    seen.add(src.url);
    lines.push(`- [${src.title}](${src.url}) (${src.origin})`);
  }
  if (discovery?.checkedUrl && !seen.has(discovery.checkedUrl)) {
    lines.push(`- ${discovery.checkedUrl} (HTTP Discovery)`);
  }
  lines.push('');

  return lines.join('\n').trim() + '\n';
}

export function slugifyAppName(appName: string): string {
  const cleaned = appName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'integration';
}

function formatCuratedCitations(
  sourceIds: string[] | undefined,
  sourceMap: Map<string, OfficialLink>,
  sourceNote?: string
): string[] {
  const out: string[] = [];
  const resolved = resolveClaimSources(sourceIds, sourceMap);
  if (resolved.length > 0) {
    const formatted = resolved.map((link) => {
      const checked = link.lastChecked ? ` — checked ${link.lastChecked}` : '';
      return `[${link.title}](${link.url}) (${link.docType}${checked})`;
    });
    out.push(`  - Supporting sources: ${formatted.join('; ')}`);
  }
  if (sourceNote) {
    out.push(`  - Source note: ${sourceNote}`);
  }
  return out;
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function formatCuratedGuideMarkdown(guide: IntegrationGuide): string {
  const coverage = computeEvidenceCoverage(guide);
  const { sourceMap } = coverage;
  const lines: string[] = [
    `# ${guide.name} — OAuth Integration Guide`,
    '',
    '> **Curated Reference Guide (Built-in Library — Not Live AI Research)**  ',
    '> Exported directly from OAuth Compass’s curated local guide library (`data/guides.json`). No live AI research call was performed for this export.',
    '',
    `**Guide Source:** Curated Reference Guide (Built-in Library — Not Live AI Research)`,
    `**Category:** ${guide.category}`,
    `**Difficulty:** ${guide.difficulty}`,
    `**Confidence:** ${guide.confidence}`
  ];

  if (coverage.latestCheckedDate) {
    lines.push(`**Sources Checked (Latest):** ${coverage.latestCheckedDate}`);
  }

  lines.push(
    `**Source Coverage:** ${coverage.claimsWithSources} of ${coverage.totalClaims} claims linked to supporting sources (${coverage.coveragePercent}%)`,
    `**Evidence Quality:** ${coverage.evidenceQualityPercent}% (${coverage.directlySupportedCount} of ${coverage.factCount} documented claims directly supported; excludes estimates)`,
    `**Claim Breakdown:** ${coverage.factCount} documented facts · ${coverage.estimateCount} estimates · ${coverage.unverifiedCount} unverified`,
    '',
    guide.tagline,
    '',
    '## 01. Difficulty & Estimated Setup Effort',
    '',
    `- **Summary** [${epistemicStatusLabel(getEffectiveClaimStatus(guide.estimatedEffort, sourceMap))}]: ${guide.estimatedEffort.summary}`,
    `  - ${guide.estimatedEffort.breakdown}`,
    ...formatCuratedCitations(
      guide.estimatedEffort.sourceIds,
      sourceMap,
      guide.estimatedEffort.sourceNote
    ),
    '',
    `### OAuth Endpoints & Token Model [${epistemicStatusLabel(getEffectiveClaimStatus(guide.oauthModel, sourceMap))}]`,
    '',
    `- **Grant Type:** ${guide.oauthModel.grantType}`,
    `- **Authorize Endpoint:** \`${guide.oauthModel.authorizeEndpoint}\``,
    `- **Token Endpoint:** \`${guide.oauthModel.tokenEndpoint}\``,
    `- **PKCE Support:** ${guide.oauthModel.pkceSupport}`,
    `- **Token Lifecycle:** ${guide.oauthModel.tokenLifecycle}`,
    ...formatCuratedCitations(
      guide.oauthModel.sourceIds,
      sourceMap,
      guide.oauthModel.sourceNote
    ),
    '',
    '## 02. Prerequisites & Account Requirements',
    ''
  );

  for (const req of guide.prerequisites) {
    const label = epistemicStatusLabel(getEffectiveClaimStatus(req, sourceMap));
    lines.push(`- **${req.text}** [${label}]`);
    if (req.detail) lines.push(`  - ${req.detail}`);
    lines.push(...formatCuratedCitations(req.sourceIds, sourceMap, req.sourceNote));
  }
  lines.push('');

  lines.push('## 03. Step-by-Step OAuth Configuration', '');
  for (const step of guide.steps) {
    const label = epistemicStatusLabel(getEffectiveClaimStatus(step, sourceMap));
    lines.push(`${step.step}. **${step.title}** [${label}]`);
    for (const instructionLine of step.instruction.split('\n')) {
      const trimmed = instructionLine.trim();
      if (trimmed) lines.push(`   ${trimmed}`);
    }
    if (step.endpointOrSetting) {
      lines.push(`   - Setting / Endpoint: \`${step.endpointOrSetting}\``);
    }
    for (const citLine of formatCuratedCitations(step.sourceIds, sourceMap, step.sourceNote)) {
      lines.push(` ${citLine}`);
    }
  }
  lines.push('');

  lines.push('## 04. Redirect URI & Scope Requirements', '', '### Redirect URI Rules', '');
  for (const rule of guide.redirectUriRules) {
    const label = epistemicStatusLabel(getEffectiveClaimStatus(rule, sourceMap));
    lines.push(`- ${rule.text} [${label}]`);
    lines.push(...formatCuratedCitations(rule.sourceIds, sourceMap, rule.sourceNote));
  }
  lines.push('', '### Common Agent Scopes', '');

  if (guide.scopes.length > 0) {
    lines.push(
      '| Scope | Purpose | Classification | Evidence | Sources |',
      '| --- | --- | --- | --- | --- |'
    );
    const scopeNotes: string[] = [];
    for (const sc of guide.scopes) {
      const label = epistemicStatusLabel(getEffectiveClaimStatus(sc, sourceMap));
      const resolved = resolveClaimSources(sc.sourceIds, sourceMap);
      const sourceLinks =
        resolved.length > 0
          ? resolved.map((l) => `[${escapeMarkdownTableCell(l.title)}](${l.url})`).join(', ')
          : '—';
      lines.push(
        `| \`${escapeMarkdownTableCell(sc.scope)}\` | ${escapeMarkdownTableCell(sc.purpose)} | ${escapeMarkdownTableCell(sc.classification)} | ${label} | ${sourceLinks} |`
      );
      if (sc.sourceNote) {
        scopeNotes.push(`- \`${sc.scope}\`: ${sc.sourceNote}`);
      }
    }
    if (scopeNotes.length > 0) {
      lines.push('', '**Scope Source Notes:**', '', ...scopeNotes);
    }
  } else {
    lines.push('- No scopes listed.');
  }
  lines.push('');

  lines.push('## 05. Provider Verification & Approval Requirements', '');
  for (const v of guide.verificationRequirements) {
    const label = epistemicStatusLabel(getEffectiveClaimStatus(v, sourceMap));
    const processSuffix = v.processType ? ` (${v.processType})` : '';
    lines.push(`- **${v.requirement}${processSuffix}** [${label}]`);
    lines.push(`  - Applies when: ${v.appliesWhen}`);
    lines.push(`  - Timeline / cost: ${v.timelineOrCost}`);
    lines.push(...formatCuratedCitations(v.sourceIds, sourceMap, v.sourceNote));
  }
  lines.push('');

  lines.push('## 06. Potential Blockers', '');
  for (const b of guide.blockers) {
    const label = epistemicStatusLabel(getEffectiveClaimStatus(b, sourceMap));
    lines.push(`- **${b.title}** (${b.severity} impact) [${label}]`);
    lines.push(`  - Impact: ${b.impact}`);
    lines.push(`  - Mitigation: ${b.mitigation}`);
    lines.push(...formatCuratedCitations(b.sourceIds, sourceMap, b.sourceNote));
  }
  lines.push('');

  lines.push(
    '## 07. AI Agent vs. Human Action Split',
    '',
    '### What an AI Agent Can Prepare',
    ''
  );
  for (const item of guide.agentVsHuman.agentCanPrepare) {
    lines.push(`- ${item}`);
  }
  lines.push('', '### What Requires Human Action', '');
  for (const item of guide.agentVsHuman.humanMustExecute) {
    lines.push(`- ${item}`);
  }
  lines.push('');

  lines.push('## 08. Sources & Evidence Index', '');
  for (const link of guide.officialLinks) {
    const checked = link.lastChecked ? `Checked ${link.lastChecked}` : 'Check date not recorded';
    lines.push(`- **[${link.title}](${link.url})** — ${link.docType} (${checked})`);
    lines.push(`  - Why this source matters: ${link.whyItMatters}`);
  }
  lines.push('');

  lines.push(
    '## 09. Source Coverage, Evidence Quality & Verification Notes',
    '',
    `- **Directly supported:** ${coverage.directlySupportedCount}`,
    `- **Indirectly supported:** ${coverage.indirectlySupportedCount}`,
    `- **Unverified:** ${coverage.unverifiedEvidenceCount}`,
    `- **Engineering estimates (separate from facts):** ${coverage.estimateCount}`,
    ''
  );

  if (coverage.unverifiedClaims.length > 0) {
    lines.push('### Unverified Claims (Missing Evidence)', '');
    for (const item of coverage.unverifiedClaims) {
      lines.push(`- **${item.sectionLabel} · ${item.title}:** ${item.missingEvidence}`);
    }
    lines.push('');
  }

  if (guide.verificationNotes) {
    lines.push('### Verification Notes', '', guide.verificationNotes, '');
  }

  return lines.join('\n').trim() + '\n';
}
