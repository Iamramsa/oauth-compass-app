import type {
  AgentTraceEntry,
  DiscoveryResult,
  UrlInspectionResult
} from '../shared/types.ts';
import { tryNormalizeSourceUrl } from '../shared/url.ts';
import {
  extractOAuthDocLinks,
  extractTagText,
  fetchSafeWithRedirects,
  readBoundedText,
  runLiveDiscovery,
  validateSafePublicUrl
} from './discovery.ts';
import { inspectDocumentationUrl } from './inspector.ts';

const PROBE_TIMEOUT_MS = 2800;
const REGISTRY_TIMEOUT_MS = 1600;
const MAX_CANDIDATES_TO_PROBE = 8;

export interface VerifiedCandidateSite {
  url: string;
  finalUrl: string;
  httpStatus: number;
  title: string;
  matchesAppName: boolean;
  hasOAuthWellKnown: boolean;
  discoveryNotes: string[];
  sampleDocLinks: Array<{ title: string; url: string }>;
}

export interface AgentToolContext {
  appName: string;
  discoverFn?: (url: string) => Promise<DiscoveryResult>;
  inspectFn?: (appName: string, url: string) => Promise<UrlInspectionResult>;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  discoveriesByUrl: Record<string, DiscoveryResult>;
  verifiedUrls: Map<string, { title: string; url: string; origin: 'HTTP Discovery' | 'Live Doc Inspection' | 'Web Discovery' }>;
  trace: AgentTraceEntry[];
  stepCounter: number;
}

export function createAgentToolContext(
  appName: string,
  options?: {
    discoverFn?: (url: string) => Promise<DiscoveryResult>;
    inspectFn?: (appName: string, url: string) => Promise<UrlInspectionResult>;
  }
): AgentToolContext {
  return {
    appName,
    discoverFn: options?.discoverFn,
    inspectFn: options?.inspectFn,
    inspectionsByUrl: {},
    discoveriesByUrl: {},
    verifiedUrls: new Map(),
    trace: [],
    stepCounter: 0
  };
}

function recordTrace(
  ctx: AgentToolContext,
  entry: Omit<AgentTraceEntry, 'step' | 'timestamp'>
) {
  ctx.stepCounter += 1;
  ctx.trace.push({
    step: ctx.stepCounter,
    timestamp: new Date().toISOString(),
    ...entry
  });
}

function normalizeCandidateOriginUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

async function queryWikidataOfficialUrls(appName: string): Promise<string[]> {
  const found: string[] = [];
  try {
    const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(
      appName
    )}&language=en&format=json&limit=4`;
    const res = await fetchSafeWithRedirects(searchUrl, 'application/json', REGISTRY_TIMEOUT_MS);
    if (!res.ok) return found;
    const text = await readBoundedText(res, 60_000);
    const data = JSON.parse(text) as { search?: Array<{ id?: string; description?: string }> };
    const entityIds = (data.search ?? [])
      .filter(
        (item) =>
          item.id &&
          /\b(software|application|app|web|platform|service|tool|company|startup|saas|collaboration|scheduling|api)\b/i.test(
            item.description || ''
          )
      )
      .map((item) => item.id!)
      .slice(0, 2);
    if (entityIds.length === 0) return found;

    const entUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(
      entityIds.join('|')
    )}&props=claims&format=json`;
    const entRes = await fetchSafeWithRedirects(entUrl, 'application/json', PROBE_TIMEOUT_MS);
    if (!entRes.ok) return found;
    const entText = await readBoundedText(entRes, 120_000);
    const entJson = JSON.parse(entText) as {
      entities?: Record<
        string,
        {
          claims?: {
            P856?: Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>;
          };
        }
      >;
    };

    for (const entity of Object.values(entJson.entities ?? {})) {
      for (const claim of entity.claims?.P856 ?? []) {
        const val = claim.mainsnak?.datavalue?.value;
        if (typeof val === 'string') {
          const norm = normalizeCandidateOriginUrl(val);
          if (norm) found.push(norm);
        }
      }
    }
  } catch {
    // Non-fatal public registry lookup failure
  }
  return found;
}

async function queryGitHubOfficialUrls(appName: string): Promise<string[]> {
  const found: string[] = [];
  try {
    const q = encodeURIComponent(`${appName} oauth`);
    const url = `https://api.github.com/search/repositories?q=${q}&sort=stars&per_page=4`;
    const res = await fetchSafeWithRedirects(url, 'application/vnd.github+json', PROBE_TIMEOUT_MS);
    if (!res.ok) return found;
    const text = await readBoundedText(res, 100_000);
    const json = JSON.parse(text) as {
      items?: Array<{ homepage?: string | null; html_url?: string; name?: string; full_name?: string }>;
    };
    const appSlug = appName.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const item of json.items ?? []) {
      const repoSlug = (item.full_name ?? item.name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (item.homepage && repoSlug.includes(appSlug)) {
        const norm = normalizeCandidateOriginUrl(item.homepage);
        if (norm) found.push(norm);
      }
    }
  } catch {
    // Non-fatal GitHub search failure
  }
  return found;
}

function buildGenericSlugCandidateUrls(appName: string): string[] {
  const rawLower = appName.trim().toLowerCase();
  // If the app name itself already looks like a domain (e.g. "cal.com"), probe it directly first.
  const candidates: string[] = [];
  if (/^[a-z0-9-]+(\.[a-z]{2,})+$/.test(rawLower)) {
    candidates.push(`https://${rawLower}`);
    candidates.push(`https://developers.${rawLower}`);
    candidates.push(`https://docs.${rawLower}`);
  }

  const slug = rawLower.replace(/[^a-z0-9]+/g, '');
  const hyphenSlug = rawLower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length >= 2) {
    for (const s of Array.from(new Set([slug, hyphenSlug].filter(Boolean)))) {
      candidates.push(
        `https://${s}.com`,
        `https://${s}.app`,
        `https://${s}.io`,
        `https://${s}.dev`,
        `https://developers.${s}.com`,
        `https://docs.${s}.com`,
        `https://developers.${s}.app`
      );
    }
  }
  return candidates;
}

/**
 * Tool 1: Finds and live-verifies official URLs for an application name without hardcoded provider tables.
 * Combines caller/agent hypotheses + Wikidata P856 + GitHub repo homepages + generic domain resolution,
 * and ONLY returns URLs that pass SSRF checks and actually respond over HTTP(S).
 */
export async function toolFindOfficialAppUrls(
  ctx: AgentToolContext,
  args: { appName?: string; candidateDomains?: string[] }
): Promise<{
  candidates: VerifiedCandidateSite[];
  notes: string[];
}> {
  const queryName = (args.appName || ctx.appName).trim();
  const agentProposed = Array.isArray(args.candidateDomains) ? args.candidateDomains : [];

  const withBudget = <T>(p: Promise<T>, fallback: T) =>
    Promise.race([
      p,
      new Promise<T>((resolve) => setTimeout(() => resolve(fallback), REGISTRY_TIMEOUT_MS))
    ]);

  const [wikidataUrls, githubUrls] = await Promise.all([
    withBudget(queryWikidataOfficialUrls(queryName), []),
    withBudget(queryGitHubOfficialUrls(queryName), [])
  ]);

  const rawPool = [
    ...agentProposed.map(normalizeCandidateOriginUrl),
    ...wikidataUrls,
    ...githubUrls,
    ...buildGenericSlugCandidateUrls(queryName).map(normalizeCandidateOriginUrl)
  ].filter((u): u is string => Boolean(u));

  const dedupedPool: string[] = [];
  const seenHosts = new Set<string>();
  for (const candidate of rawPool) {
    try {
      const parsed = new URL(candidate);
      const key = `${parsed.hostname.replace(/^www\./, '').toLowerCase()}${parsed.pathname}`;
      if (!seenHosts.has(key)) {
        seenHosts.add(key);
        dedupedPool.push(parsed.toString());
      }
    } catch {
      // Ignore malformed candidate
    }
  }

  const probeList = dedupedPool.slice(0, MAX_CANDIDATES_TO_PROBE);
  const nameTokens = queryName
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);

  const probeResults = await Promise.allSettled(
    probeList.map(async (candidateUrl): Promise<VerifiedCandidateSite | null> => {
      const safe = await validateSafePublicUrl(candidateUrl);
      const res = await fetchSafeWithRedirects(
        safe.toString(),
        'text/html,application/xhtml+xml,application/json',
        PROBE_TIMEOUT_MS
      );
      if (res.status >= 500) return null;

      const finalUrl = res.url || safe.toString();
      const ct = res.headers.get('content-type') || '';
      let title = '';
      let sampleDocLinks: Array<{ title: string; url: string }> = [];
      let matchesAppName = false;

      if (ct.includes('text/html') || ct.includes('text/plain')) {
        const body = await readBoundedText(res, 120_000);
        title = extractTagText(body, 'title') || extractTagText(body, 'h1');
        const lowerTitle = title.toLowerCase();
        matchesAppName =
          nameTokens.length > 0 && nameTokens.some((tok) => lowerTitle.includes(tok));
        if (ct.includes('text/html')) {
          try {
            sampleDocLinks = extractOAuthDocLinks(body, new URL(finalUrl))
              .slice(0, 6)
              .map((l) => ({ title: l.title, url: l.url }));
          } catch {
            // Ignore
          }
        }
      }

      // Check RFC 8414 quickly on final origin if page responded cleanly
      let hasOAuthWellKnown = false;
      try {
        const origin = new URL(finalUrl).origin;
        const wkRes = await fetchSafeWithRedirects(
          `${origin}/.well-known/oauth-authorization-server`,
          'application/json',
          2500
        );
        hasOAuthWellKnown = wkRes.ok;
      } catch {
        hasOAuthWellKnown = false;
      }

      if (res.status === 404 && !hasOAuthWellKnown && sampleDocLinks.length === 0) {
        return null;
      }

      return {
        url: safe.toString(),
        finalUrl,
        httpStatus: res.status,
        title: title || finalUrl,
        matchesAppName,
        hasOAuthWellKnown,
        discoveryNotes: hasOAuthWellKnown
          ? ['Exposes /.well-known/oauth-authorization-server metadata']
          : [],
        sampleDocLinks
      };
    })
  );

  const candidates: VerifiedCandidateSite[] = [];
  for (const r of probeResults) {
    if (r.status === 'fulfilled' && r.value) {
      candidates.push(r.value);
    }
  }

  candidates.sort((a, b) => {
    const score = (c: VerifiedCandidateSite) =>
      (c.httpStatus >= 200 && c.httpStatus < 300 ? 40 : 0) +
      (c.matchesAppName ? 30 : 0) +
      (c.hasOAuthWellKnown ? 25 : 0) +
      c.sampleDocLinks.length * 4;
    return score(b) - score(a);
  });

  const hasDocBearingCandidate = candidates.some(
    (c) => c.hasOAuthWellKnown || c.sampleDocLinks.length > 0
  );
  for (const c of candidates.slice(0, 3)) {
    if (hasDocBearingCandidate && !c.hasOAuthWellKnown && c.sampleDocLinks.length === 0) {
      continue;
    }
    if (!c.matchesAppName && !c.hasOAuthWellKnown && c.sampleDocLinks.length === 0) {
      continue;
    }
    const norm = tryNormalizeSourceUrl(c.finalUrl) ?? c.finalUrl;
    if (!ctx.verifiedUrls.has(norm)) {
      ctx.verifiedUrls.set(norm, {
        title: c.title,
        url: norm,
        origin: 'Web Discovery'
      });
    }
  }

  recordTrace(ctx, {
    tool: 'find_official_app_urls',
    target: queryName,
    status: candidates.length > 0 ? 'observed' : 'blocked',
    summary:
      candidates.length > 0
        ? `Probed ${probeList.length} candidate domain(s); ${candidates.length} responded live (top match: ${candidates[0].finalUrl}, HTTP ${candidates[0].httpStatus}).`
        : `Probed ${probeList.length} candidate domain(s) for "${queryName}", but none returned an active official homepage or OAuth metadata.`
  });

  return {
    candidates: candidates.slice(0, 6),
    notes: [
      `Live-probed ${probeList.length} candidate URL(s) from agent hypotheses, Wikidata P856, GitHub, and generic domain patterns.`,
      'Candidate domains are not OAuth facts—inspect discovered official OAuth docs before asserting endpoints or scopes.'
    ]
  };
}

/**
 * Tool 2: Discovers OAuth documentation, developer portals, sitemaps, and .well-known metadata from an official site or docs URL.
 */
export async function toolDiscoverOAuthDocs(
  ctx: AgentToolContext,
  args: { url: string }
): Promise<{
  checkedUrl: string;
  retrievedStatus?: number;
  wellKnownOAuthUrl?: string;
  wellKnownOidcUrl?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  scopesSupported?: string[];
  relevanceLevel?: string;
  pageCategory?: string;
  suggestedOfficialDocs: Array<{ title: string; url: string; kind?: string; reason: string }>;
  discoveredLinks: Array<{ title: string; url: string; relevanceReason?: string }>;
  notes: string[];
}> {
  const safe = ctx.discoverFn
    ? new URL(args.url)
    : await validateSafePublicUrl(args.url);
  const discoverFn = ctx.discoverFn ?? runLiveDiscovery;
  const discovery = await discoverFn(safe.toString());

  const normChecked = tryNormalizeSourceUrl(discovery.checkedUrl) ?? discovery.checkedUrl;
  ctx.discoveriesByUrl[normChecked] = discovery;

  if (discovery.wellKnownOAuthUrl) {
    ctx.verifiedUrls.set(discovery.wellKnownOAuthUrl, {
      title: 'RFC 8414 OAuth Authorization Server Metadata',
      url: discovery.wellKnownOAuthUrl,
      origin: 'HTTP Discovery'
    });
  }
  if (discovery.wellKnownOidcUrl) {
    ctx.verifiedUrls.set(discovery.wellKnownOidcUrl, {
      title: 'OpenID Connect Discovery Metadata',
      url: discovery.wellKnownOidcUrl,
      origin: 'HTTP Discovery'
    });
  }
  if (discovery.pageRetrieved) {
    ctx.verifiedUrls.set(normChecked, {
      title: discovery.sourceRelevance?.pageTitle || normChecked,
      url: normChecked,
      origin: 'HTTP Discovery'
    });
  }

  // If homepage discovery returned fewer than 2 OAuth-specific links, probe common developer subdomains/paths on the same root domain
  const extraLinks: Array<{ title: string; url: string; relevanceReason?: string }> = [];
  const existingUrlSet = new Set([
    ...discovery.discoveredLinks.map((l) => l.url),
    ...(discovery.sourceRelevance?.suggestedOfficialDocs.map((d) => d.url) ?? [])
  ]);

  if ((discovery.sourceRelevance?.suggestedOfficialDocs?.length ?? 0) < 2) {
    const originUrl = new URL(normChecked);
    const rootDomain = originUrl.hostname.replace(/^(www|developers|docs|developer)\./i, '');
    const docEntryCandidates = [
      `https://${rootDomain}/developers`,
      `https://${rootDomain}/docs`,
      `https://${rootDomain}/docs/oauth`,
      `https://developers.${rootDomain}`,
      `https://docs.${rootDomain}`,
      `https://developer.${rootDomain}`
    ].filter((u) => !existingUrlSet.has(u) && u !== normChecked);

    const extraChecks = await Promise.allSettled(
      docEntryCandidates.slice(0, 5).map(async (u) => {
        const s = await validateSafePublicUrl(u);
        const res = await fetchSafeWithRedirects(s.toString(), 'text/html', 3200);
        if (!res.ok) return null;
        const finalUrl = res.url || s.toString();
        const html = await readBoundedText(res, 100_000);
        const title = extractTagText(html, 'title') || finalUrl;
        const links = extractOAuthDocLinks(html, new URL(finalUrl)).slice(0, 6);
        return { finalUrl, title, links };
      })
    );

    for (const check of extraChecks) {
      if (check.status === 'fulfilled' && check.value) {
        if (!existingUrlSet.has(check.value.finalUrl)) {
          existingUrlSet.add(check.value.finalUrl);
          extraLinks.push({
            title: check.value.title,
            url: check.value.finalUrl,
            relevanceReason: 'Active developer documentation entrypoint discovered via live HTTP probe.'
          });
        }
        for (const l of check.value.links) {
          if (!existingUrlSet.has(l.url)) {
            existingUrlSet.add(l.url);
            extraLinks.push(l);
          }
        }
      }
    }
  }

  const combinedLinks = [...discovery.discoveredLinks, ...extraLinks].slice(0, 15);
  const combinedSuggested = (discovery.sourceRelevance?.suggestedOfficialDocs ?? []).map((d) => ({
    title: d.title,
    url: d.url,
    kind: d.kind,
    reason: d.reason
  }));

  const hasMetadata = Boolean(discovery.authorizationEndpoint || discovery.tokenEndpoint);
  recordTrace(ctx, {
    tool: 'discover_oauth_documentation',
    target: normChecked,
    status: hasMetadata || combinedSuggested.length > 0 ? 'verified' : discovery.pageRetrieved ? 'observed' : 'blocked',
    summary: `Checked ${normChecked} (HTTP ${discovery.retrievedStatus ?? 'N/A'}); ${
      hasMetadata
        ? `found .well-known endpoints (authorize=${discovery.authorizationEndpoint ?? 'none'}, token=${discovery.tokenEndpoint ?? 'none'}); `
        : ''
    }extracted ${combinedLinks.length} candidate link(s) and ${combinedSuggested.length} ranked official doc resource(s).`
  });

  return {
    checkedUrl: normChecked,
    retrievedStatus: discovery.retrievedStatus,
    wellKnownOAuthUrl: discovery.wellKnownOAuthUrl,
    wellKnownOidcUrl: discovery.wellKnownOidcUrl,
    authorizationEndpoint: discovery.authorizationEndpoint,
    tokenEndpoint: discovery.tokenEndpoint,
    scopesSupported: discovery.scopesSupported,
    relevanceLevel: discovery.sourceRelevance?.level,
    pageCategory: discovery.sourceRelevance?.pageCategory,
    suggestedOfficialDocs: combinedSuggested.slice(0, 8),
    discoveredLinks: combinedLinks,
    notes: discovery.notes
  };
}

/**
 * Tool 3: Retrieves & parses a specific official documentation URL (HTML or Markdown companion)
 * to extract verbatim quoted OAuth facts, per-scope evidence, documented app registration links,
 * and outbound doc links for follow-up inspection.
 */
export async function toolInspectDocPage(
  ctx: AgentToolContext,
  args: { url: string; skipOutboundFetch?: boolean }
): Promise<{
  inspectedUrl: string;
  contentUrl?: string;
  pageTitle?: string;
  httpStatus: number;
  sourceFormat: string;
  factsCount: number;
  facts: Array<{
    claimKey: string;
    category: string;
    label: string;
    value: string;
    evidenceKind?: string;
    evidenceSnippet: string;
    sourceUrl: string;
    scopesVerified?: string[];
  }>;
  documentedNavigationLinks: Array<{
    label: string;
    url: string;
    kind: string;
    note: string;
  }>;
  missingCategories: string[];
  outboundDocLinks: Array<{ title: string; url: string }>;
  summary: string;
}> {
  const safe = ctx.inspectFn
    ? new URL(args.url)
    : await validateSafePublicUrl(args.url);
  const inspectFn = ctx.inspectFn ?? inspectDocumentationUrl;
  const inspection = await inspectFn(ctx.appName, safe.toString());

  const canonical = tryNormalizeSourceUrl(inspection.inspectedUrl) ?? inspection.inspectedUrl;
  ctx.inspectionsByUrl[canonical] = inspection;

  ctx.verifiedUrls.set(canonical, {
    title: inspection.pageTitle || canonical,
    url: canonical,
    origin: 'Live Doc Inspection'
  });

  // Collect outbound links from the page only when requested (skipped in Stage 2 parallel retrieval)
  let outboundDocLinks: Array<{ title: string; url: string }> = [];
  if (!args.skipOutboundFetch) {
    try {
      const res = await fetchSafeWithRedirects(
        inspection.contentUrl || canonical,
        'text/html,text/markdown,text/plain',
        2800
      );
    if (res.ok) {
      const body = await readBoundedText(res, 160_000);
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('text/html')) {
        outboundDocLinks = extractOAuthDocLinks(body, new URL(canonical))
          .slice(0, 10)
          .map((l) => ({ title: l.title, url: l.url }));
      } else {
        // Markdown links [Title](https://... or /path)
        const seen = new Set<string>();
        const mdRegex = /\[([^\]]{2,90})\]\(([^)\s]+)\)/g;
        let m: RegExpExecArray | null;
        while ((m = mdRegex.exec(body)) !== null && outboundDocLinks.length < 10) {
          const label = m[1].trim();
          const href = m[2].trim();
          if (
            !/oauth|auth|scope|permission|token|register|app|review|marketplace|admin|consent|redirect|pkce/i.test(
              `${label} ${href}`
            )
          ) {
            continue;
          }
          try {
            const resolved = new URL(href, canonical);
            if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') continue;
            const norm = tryNormalizeSourceUrl(resolved.toString()) ?? resolved.toString();
            if (!seen.has(norm) && norm !== canonical) {
              seen.add(norm);
              outboundDocLinks.push({ title: label, url: norm });
            }
          } catch {
            // Ignore malformed markdown link
          }
        }
      }
    }
  } catch {
    // Non-fatal outbound link fetch failure
  }
  }

  recordTrace(ctx, {
    tool: 'inspect_documentation_page',
    target: canonical,
    status: inspection.facts.length > 0 ? 'verified' : 'observed',
    summary: `Inspected ${canonical} (${inspection.sourceFormat}, HTTP ${inspection.httpStatus}); extracted ${inspection.facts.length} evidence-backed claim(s) and ${inspection.documentedNavigationLinks?.length ?? 0} registration/portal navigation link(s).`
  });

  return {
    inspectedUrl: canonical,
    contentUrl: inspection.contentUrl,
    pageTitle: inspection.pageTitle,
    httpStatus: inspection.httpStatus,
    sourceFormat: inspection.sourceFormat,
    factsCount: inspection.facts.length,
    facts: inspection.facts.map((f) => ({
      claimKey: f.claimKey,
      category: f.category,
      label: f.label,
      value: f.value,
      evidenceKind: f.evidenceKind,
      evidenceSnippet: f.evidenceSnippet,
      sourceUrl: f.sourceUrl,
      ...(f.scopeEvidence?.length
        ? { scopesVerified: f.scopeEvidence.map((s) => s.scope) }
        : {})
    })),
    documentedNavigationLinks: (inspection.documentedNavigationLinks ?? []).map((n) => ({
      label: n.label,
      url: n.url,
      kind: n.kind,
      note: n.note
    })),
    missingCategories: inspection.missingCategories,
    outboundDocLinks,
    summary: inspection.summary
  };
}

/**
 * Tool 4: Attempts safe, read-only practical OAuth setup & endpoint capability verification
 * using available HTTP/protocol probes (RFC 8414 / OIDC discovery, RFC 7591 dynamic client
 * registration availability, developer portal login/JS gate detection, endpoint reachability).
 * Never sends credentials or fabricates client registration.
 */
export async function toolProbeOAuthSetupCapabilities(
  ctx: AgentToolContext,
  args: {
    origin?: string;
    wellKnownUrl?: string;
    authorizeEndpoint?: string;
    tokenEndpoint?: string;
    appRegistrationUrl?: string;
  }
): Promise<{
  dynamicClientRegistrationSupported: boolean | 'unknown';
  registrationEndpoint?: string;
  wellKnownMetadata?: {
    url: string;
    grantTypesSupported?: string[];
    codeChallengeMethodsSupported?: string[];
    tokenEndpointAuthMethodsSupported?: string[];
    scopesSupported?: string[];
  };
  appRegistrationCheck?: {
    url: string;
    httpStatus?: number;
    requiresHumanLoginOrBrowser: boolean;
    observation: string;
  };
  endpointReachability: Array<{
    role: 'authorize' | 'token';
    url: string;
    reachable: boolean;
    httpStatus?: number;
    observation: string;
  }>;
}> {
  const result: {
    dynamicClientRegistrationSupported: boolean | 'unknown';
    registrationEndpoint?: string;
    wellKnownMetadata?: {
      url: string;
      grantTypesSupported?: string[];
      codeChallengeMethodsSupported?: string[];
      tokenEndpointAuthMethodsSupported?: string[];
      scopesSupported?: string[];
    };
    appRegistrationCheck?: {
      url: string;
      httpStatus?: number;
      requiresHumanLoginOrBrowser: boolean;
      observation: string;
    };
    endpointReachability: Array<{
      role: 'authorize' | 'token';
      url: string;
      reachable: boolean;
      httpStatus?: number;
      observation: string;
    }>;
  } = {
    dynamicClientRegistrationSupported: 'unknown',
    endpointReachability: []
  };

  // 1. Check .well-known metadata & RFC 7591 registration_endpoint
  const wkCandidates: string[] = [];
  if (args.wellKnownUrl) wkCandidates.push(args.wellKnownUrl);
  if (args.origin) {
    try {
      const origin = new URL(
        /^https?:\/\//i.test(args.origin) ? args.origin : `https://${args.origin}`
      ).origin;
      wkCandidates.push(
        `${origin}/.well-known/oauth-authorization-server`,
        `${origin}/.well-known/openid-configuration`
      );
    } catch {
      // Ignore invalid origin
    }
  }

  for (const wkUrl of Array.from(new Set(wkCandidates))) {
    try {
      const safe = await validateSafePublicUrl(wkUrl);
      const res = await fetchSafeWithRedirects(safe.toString(), 'application/json', 3500);
      if (!res.ok) continue;
      const body = await readBoundedText(res, 100_000);
      const json = JSON.parse(body) as Record<string, unknown>;
      result.wellKnownMetadata = {
        url: safe.toString(),
        grantTypesSupported: Array.isArray(json.grant_types_supported)
          ? json.grant_types_supported.filter((x): x is string => typeof x === 'string').slice(0, 12)
          : undefined,
        codeChallengeMethodsSupported: Array.isArray(json.code_challenge_methods_supported)
          ? json.code_challenge_methods_supported
              .filter((x): x is string => typeof x === 'string')
              .slice(0, 8)
          : undefined,
        tokenEndpointAuthMethodsSupported: Array.isArray(json.token_endpoint_auth_methods_supported)
          ? json.token_endpoint_auth_methods_supported
              .filter((x): x is string => typeof x === 'string')
              .slice(0, 8)
          : undefined,
        scopesSupported: Array.isArray(json.scopes_supported)
          ? json.scopes_supported.filter((x): x is string => typeof x === 'string').slice(0, 20)
          : undefined
      };
      if (typeof json.registration_endpoint === 'string' && /^https?:\/\//i.test(json.registration_endpoint)) {
        result.dynamicClientRegistrationSupported = true;
        result.registrationEndpoint = json.registration_endpoint;
      } else {
        result.dynamicClientRegistrationSupported = 'unknown';
      }
      recordTrace(ctx, {
        tool: 'probe_oauth_setup_capabilities',
        target: safe.toString(),
        status: 'verified',
        summary: `Verified .well-known metadata at ${safe.toString()}: PKCE=${
          result.wellKnownMetadata.codeChallengeMethodsSupported?.join(', ') || 'not advertised'
        }, RFC 7591 dynamic registration=${
          result.dynamicClientRegistrationSupported === true
            ? result.registrationEndpoint
            : 'not advertised in .well-known metadata (check docs or register manually in portal)'
        }.`
      });
      break;
    } catch {
      // Try next .well-known URL
    }
  }

  if (!result.wellKnownMetadata && wkCandidates.length > 0) {
    result.dynamicClientRegistrationSupported = 'unknown';
    recordTrace(ctx, {
      tool: 'probe_oauth_setup_capabilities',
      target: wkCandidates[0],
      status: 'observed',
      summary: `Checked .well-known OAuth/OIDC metadata on origin; metadata was not returned, so RFC 7591 dynamic client registration support remains unknown (do not infer unsupported from missing metadata alone).`
    });
  }

  // 2. Check appRegistrationUrl / developer portal accessibility (detect auth wall / SPA shell)
  if (args.appRegistrationUrl) {
    try {
      const safe = await validateSafePublicUrl(args.appRegistrationUrl);
      const res = await fetchSafeWithRedirects(safe.toString(), 'text/html', 4000);
      const finalUrl = res.url || safe.toString();
      const body = await readBoundedText(res, 80_000);
      const lower = body.toLowerCase();
      const isAuthStatus = res.status === 401 || res.status === 403;
      const redirectedToLogin = /login|signin|sign-in|auth\/login|sso/i.test(finalUrl);
      const hasLoginMarkers =
        /type=["']password["']|sign in|log in|create an account|continue with google|authenticate/i.test(
          lower
        );
      const isSpaShell =
        body.length < 15_000 &&
        (/<div id=["'](root|app|__next)["']/.test(lower) || /enable javascript/i.test(lower));
      const requiresHumanLoginOrBrowser =
        isAuthStatus || redirectedToLogin || hasLoginMarkers || isSpaShell;

      const observation = isAuthStatus
        ? `Returned HTTP ${res.status} (authenticated developer session required).`
        : redirectedToLogin || hasLoginMarkers
          ? `HTTP ${res.status} redirected/prompted for user login (${finalUrl}); an automated agent without user credentials cannot register an OAuth client here.`
          : isSpaShell
            ? `HTTP ${res.status} returned a client-side JavaScript app shell; interactive browser login is required to create or inspect OAuth client credentials.`
            : `HTTP ${res.status} page loaded (${finalUrl}); review documented registration steps and sign in manually to generate Client ID/Secret.`;

      result.appRegistrationCheck = {
        url: safe.toString(),
        httpStatus: res.status,
        requiresHumanLoginOrBrowser,
        observation
      };

      recordTrace(ctx, {
        tool: 'probe_oauth_setup_capabilities',
        target: safe.toString(),
        status: requiresHumanLoginOrBrowser ? 'blocked' : 'observed',
        summary: `Probed app registration URL ${safe.toString()}: ${observation}`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to probe registration URL.';
      result.appRegistrationCheck = {
        url: args.appRegistrationUrl,
        requiresHumanLoginOrBrowser: true,
        observation: `Probe failed safely: ${msg}`
      };
      recordTrace(ctx, {
        tool: 'probe_oauth_setup_capabilities',
        target: args.appRegistrationUrl,
        status: 'blocked',
        summary: `Could not complete registration URL probe (${args.appRegistrationUrl}): ${msg}`
      });
    }
  }

  // 3. Safe read-only reachability check on authorize & token endpoints (no credentials sent)
  const endpointsToProbe: Array<{ role: 'authorize' | 'token'; url: string }> = [];
  if (args.authorizeEndpoint) endpointsToProbe.push({ role: 'authorize', url: args.authorizeEndpoint });
  if (args.tokenEndpoint) endpointsToProbe.push({ role: 'token', url: args.tokenEndpoint });

  for (const ep of endpointsToProbe) {
    try {
      const safe = await validateSafePublicUrl(ep.url);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      let res: Response;
      try {
        res = await fetch(safe.toString(), {
          method: 'HEAD',
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'User-Agent': 'OAuthCompass/1.0' }
        });
      } finally {
        clearTimeout(timer);
      }
      const reachable = res.status < 500;
      const obs = `HTTP ${res.status} network reachability check only (verifies endpoint is reachable over the network; does not execute an authenticated OAuth transaction; ${ep.role === 'authorize' ? 'interactive authorization page responded' : 'token endpoint responded to unauthenticated HEAD probe'}).`;
      result.endpointReachability.push({
        role: ep.role,
        url: safe.toString(),
        reachable,
        httpStatus: res.status,
        observation: obs
      });
      recordTrace(ctx, {
        tool: 'probe_oauth_setup_capabilities',
        target: safe.toString(),
        status: reachable ? 'observed' : 'blocked',
        summary: `Network reachability check for ${ep.role} endpoint ${safe.toString()} (HEAD): HTTP ${res.status} (network reachability verified; not a completed OAuth transaction).`
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Host unreachable';
      result.endpointReachability.push({
        role: ep.role,
        url: ep.url,
        reachable: false,
        observation: `Endpoint network reachability probe failed: ${msg} (network unreachable, not an OAuth protocol error).`
      });
      recordTrace(ctx, {
        tool: 'probe_oauth_setup_capabilities',
        target: ep.url,
        status: 'blocked',
        summary: `Failed ${ep.role} endpoint network reachability probe (${ep.url}): ${msg}`
      });
    }
  }

  return result;
}
