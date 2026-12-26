import {
  CANONICAL_CLAIM_REGISTRY,
  evaluateCanonicalClaimsFromInspections,
  mergeInspectionsIntoResearchPending
} from '../shared/checklist.ts';
import {
  buildFallbackGuideFromInspections,
  DEFAULT_MAX_ADDITIONAL_PAGES
} from '../shared/fallbackGuide.ts';
import type {
  DiscoveryResult,
  DocumentedNavigationLink,
  FallbackGuideResponse,
  UrlInspectionResult
} from '../shared/types.ts';
import { normalizeInspectionsMap, tryNormalizeSourceUrl } from '../shared/url.ts';
import { runLiveDiscovery, validateSafePublicUrl } from './discovery.ts';
import { inspectDocumentationUrl } from './inspector.ts';

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'co.nz',
  'com.br',
  'co.in'
]);

const EXCLUDED_PATH_RE =
  /\/(?:~?login|signin|sign-in|logout|signout|sign-out|signup|sign-up|register|pricing|blog|careers|jobs|press|status|legal|privacy|terms|cookies?|contact|support\/tickets?|forum|community)(\/|$|\?)/i;

const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|tar|gz|css|js|mjs|map|woff2?|ttf|xml|rss|atom|csv|mp4|webm)$/i;

const OAUTH_RELEVANCE_TERMS: Array<{ re: RegExp; weight: number }> = [
  // Core OAuth setup & protocol
  { re: /\boauth[-_]?2?(?:[-_.]?0)?\b/i, weight: 30 },
  { re: /\boauth[-_]?ref(?:erence)?\b/i, weight: 22 },
  { re: /\bauthoriz(?:e|ation)\b/i, weight: 18 },
  { re: /\btoken(?:s|[-_]?exchange|[-_]?refresh|[-_]?lifecycle|[-_]?expiry)?\b/i, weight: 18 },
  { re: /\brefresh\b/i, weight: 15 },
  { re: /\bpkce\b/i, weight: 20 },
  { re: /\bscopes?\b|\bpermissions?\b/i, weight: 17 },
  { re: /\bredirect(?:[-_]?uri|s)?\b|\bcallback\b/i, weight: 16 },
  { re: /\brevok(?:e|ation)\b/i, weight: 14 },
  // App registration & credentials
  { re: /\b(?:apps?[-_\s/]?registration|register(?:ing)?[-_\s]?(?:an[-_\s]?)?app|create[-_\s]?(?:an[-_\s]?)?app|app[-_\s]?setup|developer[-_\s]?app|app[-_\s]?console|client[-_\s]?id|client[-_\s]?secret|credentials?)\b/i, weight: 28 },
  // Production access, public distribution & marketplace submission
  { re: /\b(?:production[-_\s]?access|go[-_\s]?live|public[-_\s]?distribution|public[-_\s]?app|distribution|launch[-_\s]?checklist|move[-_\s]?to[-_\s]?production)\b/i, weight: 26 },
  { re: /\b(?:marketplace|app[-_\s]?directory|directory[-_\s]?listing|app[-_\s]?listing|submit(?:ting)?[-_\s]?(?:your[-_\s]?)?app|submission|publish(?:ing)?[-_\s]?(?:an[-_\s]?)?app|list[-_\s]?your[-_\s]?app)\b/i, weight: 26 },
  // Security review & approval timelines
  { re: /\b(?:security[-_\s]?review|app[-_\s]?review|review[-_\s]?process|review[-_\s]?guidelines?|review[-_\s]?criteria|review[-_\s]?timeline|approval[-_\s]?timeline|verification|security[-_\s]?audit|compliance|admin[-_\s]?consent|admin[-_\s]?approval)\b/i, weight: 26 },
  { re: /\bauthentication\b|\bauth\b/i, weight: 10 },
  { re: /\bsecurity\b|\bapps?\b/i, weight: 6 }
];

const UNRELATED_PAGE_PENALTIES: Array<{ re: RegExp; penalty: number }> = [
  { re: /\/(?:api[-_]?reference\/overview|reference\/overview)\b/i, penalty: 28 },
  { re: /\/(?:get[-_]?started\/welcome|welcome|quickstart|tutorials?|samples?|examples?)\b/i, penalty: 24 },
  { re: /\/(?:pre[-_]?built|components?|widgets?|chooser|embedder|ui[-_]?kit|icons?)\b/i, penalty: 38 },
  { re: /\/(?:webhooks?|events?|graphql|sdks?|libraries|cli|changelog|release[-_]?notes?|migration|deprecat\w*|rate[-_]?limits?|error[-_]?codes?|billing|limits|quotas)\b/i, penalty: 28 },
  { re: /\/overview\/?$/i, penalty: 14 }
];

const MIN_ONBOARDING_SIGNAL_SCORE = 12;

export function getRegistrableRootDomain(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const parts = clean.split('.').filter(Boolean);
  if (parts.length <= 2) return clean;
  const tailTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_PUBLIC_SUFFIXES.has(tailTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${tailTwo}`;
  }
  return tailTwo;
}

function stripMarkdownExtKey(normalizedUrl: string): string {
  try {
    const u = new URL(normalizedUrl);
    if (u.pathname.toLowerCase().endsWith('.md')) {
      u.pathname = u.pathname.slice(0, -3) || '/';
      return tryNormalizeSourceUrl(u.toString()) ?? normalizedUrl;
    }
  } catch {
    // ignore
  }
  return normalizedUrl;
}

function isInteractiveConsolePortalTarget(url: URL, title: string): boolean {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  const isDocsPath = /\/(?:docs?|guides?|reference|api-reference|documentation|help|articles)\b/i.test(path);
  if (/^(?:console|dashboard|portal|account|accounts|auth|login)\./.test(host)) {
    return !isDocsPath;
  }
  if (
    /\/(?:~?login|signin|sign-in|settings\/api|settings\/applications?|oauth\/applications?(?:\/new)?|apps?\/new|create[-_]?app|register[-_]?app|developers\/apps?(?:\/new)?)(?:\/|$)/i.test(
      path
    ) &&
    !/\/(?:registration|guide|docs|reference|overview)\b/i.test(path)
  ) {
    return true;
  }
  if (
    /^(?:developer\s+console|app\s+console|oauth\s+applications)$/i.test(title.trim()) &&
    !isDocsPath
  ) {
    return true;
  }
  return false;
}

const UNRESOLVED_CLAIM_TOPIC_BOOSTS: Array<{
  claimKeys: string[];
  re: RegExp;
  boost: number;
}> = [
  {
    claimKeys: ['scope_identifiers', 'scope_delimiter', 'scope_least_privilege'],
    re: /\b(?:scopes?|permissions?)\b/i,
    boost: 32
  },
  {
    claimKeys: ['authorize_endpoint', 'token_endpoint', 'auth_code_grant'],
    re: /\b(?:authoriz(?:e|ation)[-_]?(?:url|endpoint|flow|code)|token[-_]?endpoint|oauth[-_]?(?:reference|setup|guide|2))\b/i,
    boost: 26
  },
  {
    claimKeys: ['revoke_endpoint'],
    re: /\brevok(?:e|ation)\b/i,
    boost: 26
  },
  {
    claimKeys: ['pkce_support', 'pkce_required', 'pkce_s256'],
    re: /\b(?:pkce|code[-_]?challenge|code[-_]?verifier)\b/i,
    boost: 26
  },
  {
    claimKeys: ['redirect_exact_match', 'redirect_https', 'redirect_localhost', 'redirect_trailing_slash'],
    re: /\b(?:redirect|callback)\b/i,
    boost: 24
  },
  {
    claimKeys: [
      'access_token_ttl',
      'refresh_token_ttl',
      'refresh_rotation',
      'refresh_old_tokens_invalid',
      'refresh_retry_grace_window',
      'refresh_stale_token_failure',
      'auth_code_ttl'
    ],
    re: /\b(?:refresh|expir|ttl|token[-_]?(?:lifetime|lifecycle)|revok)\b/i,
    boost: 26
  },
  {
    claimKeys: ['production_access'],
    re: /\b(?:production[-_]?access|go[-_]?live|public[-_]?distribution|public[-_]?app|launch[-_]?checklist|publishing)\b/i,
    boost: 34
  },
  {
    claimKeys: ['marketplace_review', 'review_timeline'],
    re: /\b(?:marketplace|directory|listing|submit|app[-_]?review|security[-_]?review|verif|approval)\b/i,
    boost: 34
  },
  {
    claimKeys: ['admin_consent'],
    re: /\b(?:admin[-_]?consent|admin[-_]?approval|enterprise|workspace|organization)\b/i,
    boost: 30
  }
];

function computeUnresolvedClaimKeys(
  primaryInspected: UrlInspectionResult | null | undefined
): Set<string> {
  if (!primaryInspected) {
    return new Set(CANONICAL_CLAIM_REGISTRY.map((c) => c.key));
  }
  const evalResult = evaluateCanonicalClaimsFromInspections([primaryInspected]);
  const unresolved = new Set<string>();
  for (const claim of CANONICAL_CLAIM_REGISTRY) {
    if (!evalResult.verifiedFactsByKey.has(claim.key)) {
      unresolved.add(claim.key);
    }
  }
  return unresolved;
}

function scoreOfficialCandidate(
  url: URL,
  title: string,
  kind?: string,
  unresolvedKeys?: Set<string>,
  needsAppRegistration?: boolean
): number {
  let signalScore = 0;
  if (kind === 'oauth_docs') signalScore += 55;
  else if (kind === 'oauth_overview') signalScore += 30;
  else if (kind === 'oauth_example_repo') signalScore -= 30;

  const haystack = `${url.pathname} ${url.search} ${title}`;
  for (const term of OAUTH_RELEVANCE_TERMS) {
    if (term.re.test(haystack)) {
      signalScore += term.weight;
    }
  }

  // Dynamic boost for unresolved canonical claims & missing app registration guide
  if (unresolvedKeys && unresolvedKeys.size > 0) {
    for (const rule of UNRESOLVED_CLAIM_TOPIC_BOOSTS) {
      if (rule.claimKeys.some((k) => unresolvedKeys.has(k)) && rule.re.test(haystack)) {
        signalScore += rule.boost;
      }
    }
  }
  if (
    needsAppRegistration &&
    /\b(?:apps?[-_\s/]?registration|register(?:ing)?[-_\s]?(?:an[-_\s]?)?app|create[-_\s]?(?:an[-_\s]?)?app|app[-_\s]?setup|developer[-_\s]?app|client[-_\s]?secret)\b/i.test(
      haystack
    )
  ) {
    signalScore += 32;
  }
  if (
    unresolvedKeys &&
    !unresolvedKeys.has('authorize_endpoint') &&
    /\bauthoriz(?:e|ation)[-_/\s]+(?:reference|endpoint|url)\b/i.test(haystack) &&
    !/\b(?:scope|pkce|redirect|refresh|production|marketplace|review|admin)\b/i.test(haystack)
  ) {
    signalScore -= 22;
  }

  for (const pen of UNRELATED_PAGE_PENALTIES) {
    if (pen.re.test(haystack)) {
      signalScore -= pen.penalty;
    }
  }

  // Only add subdomain/path bonuses if the page carries genuine onboarding/OAuth signal.
  if (signalScore <= 0) {
    return signalScore;
  }

  let score = signalScore;
  if (/^(?:developers?|docs|api|dev)\./i.test(url.hostname)) {
    score += 8;
  }
  const depth = url.pathname.split('/').filter(Boolean).length;
  if (depth >= 1 && depth <= 5) score += 3;

  return score;
}

export function selectAdditionalOfficialDocCandidates(params: {
  discovery: DiscoveryResult | null | undefined;
  primaryInspected: UrlInspectionResult | null | undefined;
  submittedUrl: string;
  maxAdditional?: number;
  unresolvedClaimKeys?: Set<string>;
  interactiveNavLinksOut?: DocumentedNavigationLink[];
}): string[] {
  const {
    discovery,
    primaryInspected,
    submittedUrl,
    maxAdditional = DEFAULT_MAX_ADDITIONAL_PAGES,
    unresolvedClaimKeys,
    interactiveNavLinksOut
  } = params;
  if (maxAdditional <= 0 || !discovery) return [];

  const effectiveUnresolved = unresolvedClaimKeys ?? computeUnresolvedClaimKeys(primaryInspected);
  const needsAppRegistration = !(primaryInspected?.documentedNavigationLinks || []).some(
    (n) => n.kind === 'app_registration'
  );

  const allowedRoots = new Set<string>();
  const existingKeys = new Set<string>();

  for (const raw of [
    submittedUrl,
    discovery.checkedUrl,
    primaryInspected?.requestedUrl,
    primaryInspected?.inspectedUrl,
    primaryInspected?.contentUrl
  ]) {
    const norm = tryNormalizeSourceUrl(raw);
    if (!norm) continue;
    existingKeys.add(norm);
    existingKeys.add(stripMarkdownExtKey(norm));
    try {
      allowedRoots.add(getRegistrableRootDomain(new URL(norm).hostname));
    } catch {
      // ignore malformed URL
    }
  }

  if (allowedRoots.size === 0) return [];

  const candidateMap = new Map<string, { url: string; score: number }>();

  const consider = (rawUrl: string, title: string, kind?: string) => {
    const norm = tryNormalizeSourceUrl(rawUrl);
    if (!norm) return;
    if (existingKeys.has(norm) || existingKeys.has(stripMarkdownExtKey(norm))) return;

    let parsed: URL;
    try {
      parsed = new URL(norm);
    } catch {
      return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
    if (parsed.username || parsed.password) return;
    if (EXCLUDED_PATH_RE.test(parsed.pathname)) return;
    if (BINARY_EXT_RE.test(parsed.pathname)) return;

    const root = getRegistrableRootDomain(parsed.hostname);
    if (!allowedRoots.has(root)) return;

    // Interactive consoles/portals should be classified as Documented Navigation Links rather than
    // consuming limited documentation scraping slots.
    if (isInteractiveConsolePortalTarget(parsed, title)) {
      if (interactiveNavLinksOut) {
        const isAppReg =
          /\b(?:create|register|new|manage)[-_ ]+(?:an?[-_ ]+)?(?:oauth2?|api)?[-_ ]*(?:app|application|integration|client)\b|\/(?:settings\/api|oauth\/applications?|developers\/apps?|apps?\/new|create[-_]?app|register[-_]?app)\b/i.test(
            `${parsed.pathname} ${title}`
          );
        interactiveNavLinksOut.push({
          label: title || (isAppReg ? 'App registration link' : 'Developer portal'),
          url: norm,
          kind: isAppReg ? 'app_registration' : 'developer_portal',
          status: 'documented_navigation_link',
          note: 'Documented navigation link — destination is an interactive console or login-gated portal; excluded from documentation scraping and preserved as a navigation link.',
          sourceUrl: primaryInspected?.inspectedUrl || discovery.checkedUrl || submittedUrl
        });
      }
      return;
    }

    const score = scoreOfficialCandidate(
      parsed,
      title,
      kind,
      effectiveUnresolved,
      needsAppRegistration
    );
    if (score < MIN_ONBOARDING_SIGNAL_SCORE) return;
    const prev = candidateMap.get(norm);
    if (!prev || score > prev.score) {
      candidateMap.set(norm, { url: norm, score });
    }
  };

  for (const doc of discovery.sourceRelevance?.suggestedOfficialDocs || []) {
    if (doc.kind === 'oauth_example_repo') continue;
    consider(doc.url, doc.title, doc.kind);
  }
  for (const link of discovery.discoveredLinks || []) {
    consider(link.url, link.title);
  }

  return Array.from(candidateMap.values())
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.url.localeCompare(b.url);
    })
    .slice(0, maxAdditional)
    .map((entry) => entry.url);
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runner = async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  };

  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => runner()));
  return results;
}

export interface FallbackGuideOptions {
  maxAdditionalPages?: number;
  concurrency?: number;
  validateUrlFn?: (rawUrl: string) => Promise<URL>;
  discoverFn?: (url: string) => Promise<DiscoveryResult>;
  inspectFn?: (appName: string, url: string, requestId?: string) => Promise<UrlInspectionResult>;
  now?: () => string;
}

export async function generateEvidenceBasedFallbackGuide(
  appName: string,
  documentationUrl: string,
  options: FallbackGuideOptions = {}
): Promise<FallbackGuideResponse> {
  const cleanName = appName.trim();
  const maxAdditionalPages = options.maxAdditionalPages ?? DEFAULT_MAX_ADDITIONAL_PAGES;
  const concurrency = options.concurrency ?? 2;
  const validateUrlFn = options.validateUrlFn ?? validateSafePublicUrl;
  const discoverFn = options.discoverFn ?? runLiveDiscovery;
  const inspectFn = options.inspectFn ?? inspectDocumentationUrl;
  const now = options.now ?? (() => new Date().toISOString());

  // Validate syntax & SSRF safety up front before making any network calls.
  const safePrimary = await validateUrlFn(documentationUrl);
  const canonicalSubmitted = tryNormalizeSourceUrl(safePrimary.toString()) ?? safePrimary.toString();

  const inspectionsByUrl: Record<string, UrlInspectionResult> = {};
  const inspectionErrorsByUrl: Record<string, string> = {};
  const pagesFailed: Array<{ url: string; error: string }> = [];
  const pagesAttempted: string[] = [canonicalSubmitted];

  // 1. Inspect the user-supplied official documentation page first.
  let primaryInspected: UrlInspectionResult | null = null;
  try {
    const reqId = `fb-0-${Date.now().toString(36)}`;
    const result = await inspectFn(cleanName, canonicalSubmitted, reqId);
    const key = tryNormalizeSourceUrl(result.inspectedUrl) ?? canonicalSubmitted;
    primaryInspected = {
      ...result,
      requestId: result.requestId ?? reqId,
      requestedUrl: tryNormalizeSourceUrl(result.requestedUrl) ?? canonicalSubmitted,
      inspectedUrl: key
    };
    inspectionsByUrl[key] = primaryInspected;
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Unable to retrieve or parse the supplied documentation URL.';
    inspectionErrorsByUrl[canonicalSubmitted] = message;
    pagesFailed.push({ url: canonicalSubmitted, error: message });
  }

  // 2. Discover additional official documentation links (using redirected final URL if available).
  const discoveryTarget = primaryInspected?.inspectedUrl || canonicalSubmitted;
  let discovery: DiscoveryResult | null = null;
  try {
    discovery = await discoverFn(discoveryTarget);
  } catch (err) {
    if (!primaryInspected) {
      discovery = {
        checkedUrl: discoveryTarget,
        pageRetrieved: false,
        discoveredLinks: [],
        notes: [
          `Official documentation discovery failed: ${err instanceof Error ? err.message : 'network error'}.`
        ]
      };
    }
  }

  const navLinksByUrl = new Map<string, DocumentedNavigationLink>();
  const registerNavLink = (entry: DocumentedNavigationLink) => {
    const norm = tryNormalizeSourceUrl(entry.url);
    if (!norm) return;
    const prev = navLinksByUrl.get(norm);
    if (!prev || (prev.kind === 'developer_portal' && entry.kind === 'app_registration')) {
      navLinksByUrl.set(norm, { ...entry, url: norm });
    }
  };
  for (const nav of primaryInspected?.documentedNavigationLinks || []) {
    registerNavLink(nav);
  }
  const titleByUrl = new Map<string, string>();
  for (const d of discovery?.discoveredLinks || []) {
    const norm = tryNormalizeSourceUrl(d.url);
    if (norm && d.title) titleByUrl.set(norm, d.title);
  }
  for (const s of discovery?.sourceRelevance?.suggestedOfficialDocs || []) {
    const norm = tryNormalizeSourceUrl(s.url);
    if (norm && s.title) titleByUrl.set(norm, s.title);
  }

  const isAuthOrJsError = (msg: string): boolean =>
    /\bHTTP\s*(?:401|403)\b|client-rendered JavaScript|very little readable text|requires?\s+login|sign[- ]?in|\/(?:login|signin|sign-in|sso)/i.test(
      msg
    );

  const inferNavKind = (urlStr: string, titleStr: string): DocumentedNavigationLink['kind'] | null => {
    const known = navLinksByUrl.get(urlStr);
    if (known) return known.kind;
    const hay = `${urlStr} ${titleStr}`;
    if (
      /\b(?:create|register|new|manage)[-_ ]+(?:an?[-_ ]+)?(?:oauth2?|api)?[-_ ]*(?:app|application|integration|client)\b|\/(?:settings\/api|oauth\/applications?|developers\/apps?|apps?\/new|create[-_]?app|register[-_]?app)\b/i.test(
        hay
      )
    ) {
      return 'app_registration';
    }
    if (
      /\b(?:developer[-_ ]*(?:portal|console|dashboard|hub|settings)|api[-_ ]*console|oauth[-_ ]*console|app[-_ ]*console)\b|^https?:\/\/(?:console|portal|dashboard)\./i.test(
        hay
      )
    ) {
      return 'developer_portal';
    }
    return null;
  };

  // 3. Select up to maxAdditionalPages (default 5) relevant official documentation pages on the same root domain,
  //    dynamically prioritized by unresolved canonical claims; interactive console portals go straight into nav links.
  const prefilteredConsoleLinks: DocumentedNavigationLink[] = [];
  const additionalUrls = selectAdditionalOfficialDocCandidates({
    discovery,
    primaryInspected,
    submittedUrl: canonicalSubmitted,
    maxAdditional: maxAdditionalPages,
    interactiveNavLinksOut: prefilteredConsoleLinks
  });
  for (const nav of prefilteredConsoleLinks) {
    registerNavLink(nav);
  }

  // 4. Inspect each selected additional page with bounded concurrency and per-page error isolation.
  await runWithConcurrency(additionalUrls, concurrency, async (candidateUrl, idx) => {
    pagesAttempted.push(candidateUrl);
    const reqId = `fb-${idx + 1}-${Date.now().toString(36)}`;
    try {
      const result = await inspectFn(cleanName, candidateUrl, reqId);
      const key = tryNormalizeSourceUrl(result.inspectedUrl) ?? candidateUrl;
      for (const nav of result.documentedNavigationLinks || []) {
        registerNavLink(nav);
      }

      const redirectedToLogin = (() => {
        try {
          return (
            key !== candidateUrl &&
            /\/(?:~?login|signin|sign-in|sso)(?:\/|$)/i.test(new URL(key).pathname) &&
            result.facts.length === 0
          );
        } catch {
          return false;
        }
      })();

      if (redirectedToLogin) {
        const title = titleByUrl.get(candidateUrl) || result.pageTitle || 'App registration link';
        const kind = inferNavKind(candidateUrl, title) ?? 'app_registration';
        registerNavLink({
          label: title,
          url: candidateUrl,
          kind,
          status: 'documented_navigation_link',
          note: 'Documented navigation link — destination redirected to a login page; labeled as a navigation link rather than a failed documentation source.',
          sourceUrl: canonicalSubmitted
        });
        return;
      }

      if (!inspectionsByUrl[key]) {
        inspectionsByUrl[key] = {
          ...result,
          requestId: result.requestId ?? reqId,
          requestedUrl: tryNormalizeSourceUrl(result.requestedUrl) ?? candidateUrl,
          inspectedUrl: key
        };
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to retrieve or parse this documentation page.';
      const candidateTitle = titleByUrl.get(candidateUrl) || '';
      const navKind = inferNavKind(candidateUrl, candidateTitle);
      if (isAuthOrJsError(message) && navKind) {
        registerNavLink({
          label:
            navLinksByUrl.get(candidateUrl)?.label ||
            candidateTitle ||
            (navKind === 'app_registration' ? 'App registration link' : 'Developer portal'),
          url: candidateUrl,
          kind: navKind,
          status: 'documented_navigation_link',
          note: 'Documented navigation link — destination requires login or client-side JavaScript rendering; labeled as a navigation link rather than a failed documentation source.',
          sourceUrl: navLinksByUrl.get(candidateUrl)?.sourceUrl || canonicalSubmitted,
          ...(navLinksByUrl.get(candidateUrl)?.evidenceSnippet
            ? { evidenceSnippet: navLinksByUrl.get(candidateUrl)!.evidenceSnippet }
            : {})
        });
        return;
      }
      inspectionErrorsByUrl[candidateUrl] = message;
      pagesFailed.push({ url: candidateUrl, error: message });
    }
  });

  const normalizedInspections = normalizeInspectionsMap(inspectionsByUrl);
  const effectivePrimaryKey =
    primaryInspected?.inspectedUrl || Object.keys(normalizedInspections)[0] || canonicalSubmitted;

  // 5. Build checklist state with accumulated deduplicated evidence.
  const researchPending = mergeInspectionsIntoResearchPending({
    appName: cleanName,
    existing: null,
    discovery,
    inspectionsByUrl: normalizedInspections,
    inspectedUrl: effectivePrimaryKey
  });

  // 6. Build deterministic evidence-based fallback onboarding guide (zero Gemini calls).
  const documentedNavigationLinks = Array.from(navLinksByUrl.values());
  const fallbackGuide = buildFallbackGuideFromInspections({
    appName: cleanName,
    submittedUrl: canonicalSubmitted,
    inspectionsByUrl: normalizedInspections,
    discovery,
    documentedNavigationLinks,
    pagesAttempted,
    pagesFailed,
    generatedAt: now(),
    maxAdditionalPages
  });

  const message =
    fallbackGuide.pagesInspectedCount === 0
      ? `Could not retrieve content from the supplied URL or discovered official pages. Generated an evidence-based fallback template marking all unconfirmed items as Unknown. No AI API calls were made.`
      : `Inspected ${fallbackGuide.pagesInspectedCount} official documentation page${fallbackGuide.pagesInspectedCount === 1 ? '' : 's'} (${fallbackGuide.additionalPagesInspectedCount} additional discovered page${fallbackGuide.additionalPagesInspectedCount === 1 ? '' : 's'}) without calling Gemini. Extracted ${fallbackGuide.uniqueClaimsVerified} unique verified claim${fallbackGuide.uniqueClaimsVerified === 1 ? '' : 's'} of ${fallbackGuide.totalChecklistClaims}; missing details are marked Unknown.`;

  return {
    status: 'research_pending',
    aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    message,
    discovery,
    guide: null,
    researchPending,
    fallbackGuide,
    inspectionsByUrl: normalizedInspections,
    inspectionErrorsByUrl
  };
}
