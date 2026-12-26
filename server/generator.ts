import { GoogleGenAI } from '@google/genai';
import type {
  DiscoveryResult,
  DocumentedNavigationLink,
  EpistemicStatus,
  ExtractedOAuthFact,
  LiveGeneratedGuide,
  LiveGenerationResponse,
  ResearchPendingGuide,
  UrlInspectionResult
} from '../shared/types.ts';
import { createInitialClaimsForTopic } from '../shared/checklist.ts';
import { classifyLiveResearchError } from '../shared/errors.ts';
import { normalizeInspectionsMap, tryNormalizeSourceUrl } from '../shared/url.ts';
import {
  createAgentToolContext,
  toolDiscoverOAuthDocs,
  toolFindOfficialAppUrls,
  toolInspectDocPage,
  toolProbeOAuthSetupCapabilities,
  type AgentToolContext
} from './agentTools.ts';
import {
  runStageDiscoverDocs,
  runStageRetrieveEvidence,
  runStageSynthesizeGuide
} from './stages.ts';
import { runLiveDiscovery, validateSafePublicUrl } from './discovery.ts';

const DEFAULT_AI_TIMEOUT_MS = 60_000;
const AGENT_MODEL = 'gemini-3.5-flash-lite';
const MAX_AGENT_TURNS = 6;

export interface AgentFunctionTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface InteractionResponseShape {
  status?: string;
  output_text?: string;
  steps?: Array<{
    type?: string;
    id?: string;
    name?: string;
    arguments?: Record<string, unknown>;
    signature?: string;
    content?: Array<{
      type?: string;
      text?: string;
      annotations?: Array<{ type?: string; url?: string; title?: string }>;
    }>;
  }>;
}

export interface GenerateLiveGuideOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional injection strictly for automated testing of quota, timeout, network, and agentic paths. */
  createInteraction?: (params: {
    model: string;
    system_instruction: string;
    input: unknown;
    tools: unknown[];
    store: false;
  }) => Promise<InteractionResponseShape>;
  discoverFn?: (url: string) => Promise<DiscoveryResult>;
  inspectFn?: (appName: string, url: string) => Promise<UrlInspectionResult>;
}

const AGENT_TOOLS: AgentFunctionTool[] = [
  {
    type: 'function',
    name: 'find_official_app_urls',
    description:
      'Finds and live-verifies official homepage and developer documentation URLs for an application name using Wikidata, GitHub, generic domain probes, and any candidateDomains you suggest. Only returns URLs verified live over HTTP(S).',
    parameters: {
      type: 'object',
      properties: {
        appName: { type: 'string', description: 'Target application name.' },
        candidateDomains: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional plausible official domain names or URLs (e.g. ["linear.app", "developers.linear.app"]) to test live over HTTP.'
        }
      },
      required: ['appName']
    }
  },
  {
    type: 'function',
    name: 'discover_oauth_documentation',
    description:
      'Checks an official homepage or documentation URL, probes RFC 8414 /.well-known/oauth-authorization-server and OIDC metadata, reads sitemaps, and extracts ranked official OAuth/developer/app-registration documentation links.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http(s) URL to discover OAuth docs from.' }
      },
      required: ['url']
    }
  },
  {
    type: 'function',
    name: 'inspect_documentation_page',
    description:
      'Retrieves and parses an official documentation page (HTML or Markdown companion) to extract verbatim quoted OAuth facts (grant types, endpoints, PKCE, redirect rules, individually evidenced scopes, production access, marketplace review, admin consent, token TTLs), documented app-registration navigation links, and outbound doc links.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Specific documentation page URL to inspect.' }
      },
      required: ['url']
    }
  },
  {
    type: 'function',
    name: 'probe_oauth_setup_capabilities',
    description:
      'Attempts safe, read-only OAuth setup verification checks: inspects .well-known metadata and RFC 7591 dynamic client registration support, checks if the documented app registration URL is blocked behind an interactive login/SPA wall, and checks endpoint reachability.',
    parameters: {
      type: 'object',
      properties: {
        origin: { type: 'string', description: 'Base origin URL (e.g. https://linear.app).' },
        wellKnownUrl: { type: 'string', description: 'Discovered .well-known URL if known.' },
        authorizeEndpoint: { type: 'string', description: 'Documented authorization endpoint URL.' },
        tokenEndpoint: { type: 'string', description: 'Documented token endpoint URL.' },
        appRegistrationUrl: {
          type: 'string',
          description: 'Documented developer portal or app registration URL to probe.'
        }
      }
    }
  }
];

function createAbortError(name: 'TimeoutError' | 'AbortError', message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

export async function runWithTimeoutAndAbort<T>(
  work: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError('AbortError', 'Request cancelled by caller.');
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError('AbortError', 'Request cancelled by caller.'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError('TimeoutError', `Live research timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

export function extractResponseText(interaction: InteractionResponseShape): string {
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text;
  }
  const chunks: string[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type === 'model_output' || step.type === 'text') {
      for (const block of step.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') {
          chunks.push(block.text);
        }
      }
    }
  }
  return chunks.join('\n').trim();
}

export function extractJsonObject(text: string): Record<string, unknown> {
  const stripped = text
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Model response did not contain a valid JSON object.');
  }
  return JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
}

function normalizeStatus(val: unknown): EpistemicStatus {
  if (
    val === 'fact' ||
    val === 'navigation_link' ||
    val === 'example_value' ||
    val === 'estimate' ||
    val === 'recommendation' ||
    val === 'conflicting' ||
    val === 'unverified'
  ) {
    return val;
  }
  return 'unverified';
}

function normalizeDifficulty(
  val: unknown
): LiveGeneratedGuide['estimatedEffort']['difficulty'] {
  if (
    val === 'Easy' ||
    val === 'Moderate' ||
    val === 'Hard' ||
    val === 'Low' ||
    val === 'High' ||
    val === 'Unknown'
  ) {
    return val;
  }
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'easy' || lower === 'low') return 'Easy';
    if (lower === 'moderate' || lower === 'medium') return 'Moderate';
    if (lower === 'hard' || lower === 'high') return 'Hard';
  }
  return 'Unknown';
}

function isSafeHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function executeAgentToolCall(
  ctx: AgentToolContext,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  try {
    switch (name) {
      case 'find_official_app_urls': {
        const appName = typeof args.appName === 'string' && args.appName.trim() ? args.appName.trim() : ctx.appName;
        const candidateDomains = Array.isArray(args.candidateDomains)
          ? args.candidateDomains.filter((d): d is string => typeof d === 'string')
          : undefined;
        return await toolFindOfficialAppUrls(ctx, { appName, candidateDomains });
      }
      case 'discover_oauth_documentation': {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) return { error: 'Missing required "url" parameter.' };
        return await toolDiscoverOAuthDocs(ctx, { url });
      }
      case 'inspect_documentation_page': {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) return { error: 'Missing required "url" parameter.' };
        return await toolInspectDocPage(ctx, { url });
      }
      case 'probe_oauth_setup_capabilities': {
        return await toolProbeOAuthSetupCapabilities(ctx, {
          origin: typeof args.origin === 'string' ? args.origin : undefined,
          wellKnownUrl: typeof args.wellKnownUrl === 'string' ? args.wellKnownUrl : undefined,
          authorizeEndpoint: typeof args.authorizeEndpoint === 'string' ? args.authorizeEndpoint : undefined,
          tokenEndpoint: typeof args.tokenEndpoint === 'string' ? args.tokenEndpoint : undefined,
          appRegistrationUrl:
            typeof args.appRegistrationUrl === 'string' ? args.appRegistrationUrl : undefined
        });
      }
      default:
        return { error: `Unknown tool "${name}".` };
    }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : `Tool "${name}" failed.`
    };
  }
}

export async function createResearchPendingGuide(
  appName: string,
  documentationUrl: string
): Promise<LiveGenerationResponse> {
  const cleanName = appName.trim();
  const safeUrl = await validateSafePublicUrl(documentationUrl);
  const normalizedUrl = safeUrl.toString();

  let discovery: DiscoveryResult | null = null;
  try {
    discovery = await runLiveDiscovery(normalizedUrl);
  } catch {
    discovery = {
      checkedUrl: normalizedUrl,
      discoveredLinks: [],
      notes: [
        'We saved your official documentation link, though automated metadata discovery could not reach the target host.'
      ]
    };
  }

  const hasDiscoveredEndpoints = Boolean(
    discovery?.authorizationEndpoint || discovery?.tokenEndpoint
  );
  const relevance = discovery?.sourceRelevance;
  const isLowRelevance = relevance?.level === 'low';
  const hasDedicatedOAuthDoc = Boolean(
    relevance?.suggestedOfficialDocs?.some((d) => d.kind === 'oauth_docs')
  );
  const isSupportWithOAuthLink =
    relevance?.pageCategory === 'support_page' && hasDedicatedOAuthDoc;
  const isGenericDevOverviewWithOAuthDoc =
    relevance?.level === 'medium' &&
    relevance?.pageCategory === 'developer_docs' &&
    (relevance?.strongSignalCount ?? 0) === 0 &&
    hasDedicatedOAuthDoc;
  const shouldRedirectChecklist =
    isLowRelevance || isSupportWithOAuthLink || isGenericDevOverviewWithOAuthDoc;
  const suggestedDoc =
    shouldRedirectChecklist && relevance?.suggestedOfficialDocs?.length
      ? relevance.suggestedOfficialDocs.find((d) => d.kind === 'oauth_docs') ??
        relevance.suggestedOfficialDocs[0]
      : undefined;
  const targetDocsUrl = suggestedDoc?.url ?? normalizedUrl;
  const targetDocsLabel = suggestedDoc
    ? (() => {
        try {
          const u = new URL(suggestedDoc.url);
          return `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
        } catch {
          return suggestedDoc.url;
        }
      })()
    : safeUrl.hostname;

  const researchPending: ResearchPendingGuide = {
    appName: cleanName,
    documentationUrl: normalizedUrl,
    suggestedDocumentationUrl: suggestedDoc?.url,
    suggestedDocumentationTitle: suggestedDoc?.title,
    createdAt: new Date().toISOString(),
    statusLabel: 'Research Pending',
    notice: suggestedDoc
      ? isLowRelevance
        ? `Low source relevance: the submitted URL (${safeUrl.hostname}) was classified as a ${relevance!.categoryLabel.toLowerCase()} rather than official OAuth/developer documentation. The checklist below points to the suggested documentation (${targetDocsUrl}) instead—finding that live URL does not verify any OAuth requirements.`
        : isGenericDevOverviewWithOAuthDoc
          ? `The submitted developer overview URL (${safeUrl.hostname}${safeUrl.pathname === '/' ? '' : safeUrl.pathname}) contained no OAuth protocol specifics on this page. The checklist below directs you to the discovered OAuth-specific documentation (${targetDocsUrl}) instead—URL reachability does not verify any OAuth facts.`
          : `This support page contains OAuth-related sections, and links to dedicated developer documentation (${targetDocsUrl}). The checklist below directs you to confirm all requirements in that developer reference—HTTP 200 reachability does not verify any OAuth facts.`
      : isLowRelevance
        ? `Low source relevance: the submitted URL was classified as a ${relevance!.categoryLabel.toLowerCase()} rather than official OAuth/developer documentation. No OAuth requirements were verified or fabricated. Locate official developer documentation and confirm each item directly.`
        : 'This guide has not been automatically researched or verified yet. No OAuth endpoints, scopes, setup steps, or review timelines have been fabricated. Use the official documentation link below to confirm each requirement directly.',
    discoveredMetadataAvailable: hasDiscoveredEndpoints,
    itemsToVerify: [
      {
        topic: 'OAuth 2.0 support & grant type',
        question: suggestedDoc
          ? `Using ${targetDocsLabel}, confirm whether ${cleanName} supports Authorization Code flow, requires PKCE, or uses API keys instead of OAuth 2.0.`
          : `Confirm whether ${cleanName} supports Authorization Code flow, requires PKCE, or uses API keys instead of OAuth 2.0.`,
        status: 'unverified',
        claims: createInitialClaimsForTopic('OAuth 2.0 support & grant type')
      },
      {
        topic: 'Authorization & token endpoints',
        question: hasDiscoveredEndpoints
          ? `Compare the discovered .well-known endpoints above with ${suggestedDoc ? targetDocsLabel : 'official developer documentation'} to confirm they are current.`
          : suggestedDoc
            ? `Locate the official authorize and token URLs inside ${targetDocsLabel} rather than relying on the submitted ${isGenericDevOverviewWithOAuthDoc ? 'overview' : 'support'} page.`
            : isLowRelevance
              ? `Locate the official ${cleanName} developer documentation to find authorize and token URLs rather than relying on the submitted support page.`
              : `Locate the official authorize and token URLs inside ${safeUrl.hostname} documentation.`,
        status: 'unverified',
        claims: createInitialClaimsForTopic('Authorization & token endpoints')
      },
      {
        topic: 'Redirect URI rules',
        question: suggestedDoc
          ? `In ${targetDocsLabel}, check HTTPS requirements, localhost exceptions, and exact trailing-slash matching.`
          : 'Check HTTPS requirements, localhost exceptions, and exact trailing-slash matching.',
        status: 'unverified',
        claims: createInitialClaimsForTopic('Redirect URI rules')
      },
      {
        topic: 'Scopes & least-privilege tiers',
        question: suggestedDoc
          ? `In ${targetDocsLabel}, identify the narrowest scopes required and whether any scopes trigger elevated review.`
          : 'Identify the narrowest scopes required and whether any scopes trigger elevated review.',
        status: 'unverified',
        claims: createInitialClaimsForTopic('Scopes & least-privilege tiers')
      },
      {
        topic: 'Verification, review & admin consent',
        question: suggestedDoc
          ? `Using ${targetDocsLabel}, check whether public distribution requires marketplace review, security audits, or customer admin approval.`
          : 'Check whether public distribution requires marketplace review, security audits, or customer admin approval.',
        status: 'unverified',
        claims: createInitialClaimsForTopic('Verification, review & admin consent')
      },
      {
        topic: 'Token lifetime & refresh behavior',
        question: suggestedDoc
          ? `In ${targetDocsLabel}, verify access token expiration, refresh token rotation, and storage length requirements.`
          : 'Verify access token expiration, refresh token rotation, and storage length requirements.',
        status: 'unverified',
        claims: createInitialClaimsForTopic('Token lifetime & refresh behavior')
      }
    ]
  };

  return {
    status: 'research_pending',
    aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    message: isLowRelevance
      ? `Research-pending reference created, but the submitted URL was flagged as "Low source relevance" (${relevance.categoryLabel}). No AI API calls were made and no unverified instructions were fabricated.`
      : 'Research-pending reference created from the documentation URL you provided. No AI API calls were made and no unverified instructions were fabricated.',
    discovery,
    guide: null,
    researchPending
  };
}

export function buildGroundedLiveGuide(params: {
  appName: string;
  cleanWebsite?: string;
  discovery: DiscoveryResult | null;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  verifiedUrls: Array<{
    title: string;
    url: string;
    origin: LiveGeneratedGuide['sources'][number]['origin'];
  }>;
  trace: NonNullable<LiveGeneratedGuide['agentTrace']>;
  parsed: Record<string, unknown>;
  extraCitations?: Array<{ title?: string; url?: string }>;
}): LiveGenerationResponse {
  const {
    appName: cleanName,
    cleanWebsite,
    discovery,
    inspectionsByUrl,
    verifiedUrls,
    trace,
    parsed,
    extraCitations = []
  } = params;

  const sourceMap = new Map<string, LiveGeneratedGuide['sources'][number]>();
  const inspectedOrigins = new Set<string>();
  for (const inspUrl of Object.keys(inspectionsByUrl)) {
    try {
      const parts = new URL(inspUrl).hostname.toLowerCase().replace(/^www\./, '').split('.');
      if (parts.length >= 2) inspectedOrigins.add(parts.slice(-2).join('.'));
    } catch {
      // Ignore
    }
  }
  for (const src of verifiedUrls) {
    if (!isSafeHttpUrl(src.url)) continue;
    if (src.origin === 'Web Discovery' && inspectedOrigins.size > 0) {
      try {
        const parts = new URL(src.url).hostname.toLowerCase().replace(/^www\./, '').split('.');
        const root = parts.length >= 2 ? parts.slice(-2).join('.') : parts.join('.');
        if (!inspectedOrigins.has(root)) continue;
      } catch {
        continue;
      }
    }
    sourceMap.set(src.url, src);
  }
  const targetHosts = new Set<string>();
  for (const candidate of [cleanWebsite, discovery?.checkedUrl, ...verifiedUrls.map((v) => v.url)]) {
    if (!candidate) continue;
    try {
      const parts = new URL(candidate).hostname.toLowerCase().replace(/^www\./, '').split('.');
      if (parts.length >= 2) targetHosts.add(parts.slice(-2).join('.'));
    } catch {
      // Ignore
    }
  }
  for (const doc of discovery?.sourceRelevance?.suggestedOfficialDocs ?? []) {
    if (isSafeHttpUrl(doc.url) && !sourceMap.has(doc.url)) {
      sourceMap.set(doc.url, {
        title: doc.title,
        url: doc.url,
        origin: 'HTTP Discovery'
      });
    }
  }
  for (const link of discovery?.discoveredLinks ?? []) {
    if (!isSafeHttpUrl(link.url) || sourceMap.has(link.url) || !discovery?.pageRetrieved) continue;
    try {
      const host = new URL(link.url).hostname.toLowerCase().replace(/^www\./, '');
      const root = host.split('.').slice(-2).join('.');
      const isFirstParty = targetHosts.size === 0 || targetHosts.has(root);
      const isAuthNoise = /\/auth\/sso\/|\bsign[- ]?up with\b/i.test(`${link.url} ${link.title}`);
      if (isFirstParty && !isAuthNoise) {
        sourceMap.set(link.url, {
          title: link.title,
          url: link.url,
          origin: 'HTTP Discovery'
        });
      }
    } catch {
      // Ignore
    }
  }
  for (const ann of extraCitations) {
    if (isSafeHttpUrl(ann.url) && !sourceMap.has(ann.url)) {
      sourceMap.set(ann.url, {
        title: ann.title || ann.url,
        url: ann.url,
        origin: 'Search Grounding'
      });
    }
  }

  const inspectedList = Object.values(inspectionsByUrl);
  const allExtractedFacts = inspectedList.flatMap((i) => i.facts);
  const allNavLinks = inspectedList.flatMap((i) => i.documentedNavigationLinks ?? []);
  const hasVerifiedSources =
    sourceMap.size > 0 || allExtractedFacts.length > 0;

  // Build canonical ground-truth indices for cross-checking before publishing
  const verifiedEndpointUrlList: string[] = [];
  if (discovery?.authorizationEndpoint) verifiedEndpointUrlList.push(discovery.authorizationEndpoint);
  if (discovery?.tokenEndpoint) verifiedEndpointUrlList.push(discovery.tokenEndpoint);
  for (const f of allExtractedFacts) {
    if (
      (f.claimKey === 'authorize_endpoint' ||
        f.claimKey === 'token_endpoint' ||
        f.claimKey === 'revoke_endpoint') &&
      f.status === 'fact'
    ) {
      for (const part of f.value.split('·')) {
        const trimmed = part.trim();
        if (/^https?:\/\//i.test(trimmed)) verifiedEndpointUrlList.push(trimmed);
      }
    }
  }
  const verifiedEndpointNorms = new Set(
    verifiedEndpointUrlList.map((u) => tryNormalizeSourceUrl(u) ?? u.toLowerCase())
  );
  const verifiedUrlSet = new Set<string>([
    ...verifiedEndpointNorms,
    ...Array.from(sourceMap.keys()).map((u) => tryNormalizeSourceUrl(u) ?? u.toLowerCase()),
    ...allNavLinks.map((n) => tryNormalizeSourceUrl(n.url) ?? n.url.toLowerCase())
  ]);
  const evidencedCorpus = [
    ...allExtractedFacts.map((f) => `${f.value} ${f.evidenceSnippet} ${f.evidenceExplanation}`),
    ...allNavLinks.map((n) => `${n.label} ${n.url} ${n.evidenceSnippet ?? ''}`),
    discovery?.authorizationEndpoint ?? '',
    discovery?.tokenEndpoint ?? '',
    ...(discovery?.notes ?? [])
  ]
    .join('\n')
    .toLowerCase();

  const verifiedScopeMap = new Map<
    string,
    {
      scope: string;
      snippet: string;
      evidenceKind: 'requirement' | 'example_value';
      scopeCategory: 'oauth_scope' | 'api_capability' | 'example_identifier';
      sourceUrl: string;
    }
  >();
  for (const f of allExtractedFacts) {
    if (f.claimKey === 'scope_identifiers' && f.scopeEvidence?.length) {
      for (const se of f.scopeEvidence) {
        const key = se.scope.trim().toLowerCase();
        const kind = se.evidenceKind === 'example_value' ? 'example_value' : 'requirement';
        const cat =
          se.scopeCategory ||
          (kind === 'example_value'
            ? 'example_identifier'
            : /^[a-z][a-z0-9_-]+\.[a-z][a-z0-9_-]+\.[a-z][a-z0-9_-]+$/i.test(se.scope)
              ? 'api_capability'
              : 'oauth_scope');
        const prev = verifiedScopeMap.get(key);
        if (!prev || (prev.evidenceKind === 'example_value' && kind === 'requirement')) {
          verifiedScopeMap.set(key, {
            scope: se.scope.trim(),
            snippet: se.evidenceSnippet,
            evidenceKind: kind,
            scopeCategory: cat,
            sourceUrl: se.sourceUrl || f.sourceUrl
          });
        }
      }
    }
  }
  for (const wkScope of discovery?.scopesSupported ?? []) {
    const key = wkScope.trim().toLowerCase();
    if (key && !verifiedScopeMap.has(key)) {
      verifiedScopeMap.set(key, {
        scope: wkScope.trim(),
        snippet: `Advertised in .well-known scopes_supported`,
        evidenceKind: 'requirement',
        scopeCategory: 'oauth_scope',
        sourceUrl: discovery?.wellKnownOAuthUrl || discovery?.wellKnownOidcUrl || discovery?.checkedUrl || ''
      });
    }
  }

  const evidencedClaimKeys = new Set(allExtractedFacts.map((f) => f.claimKey));
  if (discovery?.authorizationEndpoint) evidencedClaimKeys.add('authorize_endpoint');
  if (discovery?.tokenEndpoint) evidencedClaimKeys.add('token_endpoint');

  const effortRaw = (parsed.estimatedEffort as Record<string, unknown>) || {};
  const difficulty = normalizeDifficulty(effortRaw.difficulty);
  const stepsRaw = Array.isArray(parsed.oauthConfigurationSteps)
    ? parsed.oauthConfigurationSteps
    : [];
  const scopesRaw = Array.isArray(parsed.requiredScopes) ? parsed.requiredScopes : [];
  const approvalsRaw = Array.isArray(parsed.approvalRequirements)
    ? parsed.approvalRequirements
    : [];
  const uncertaintiesRaw = Array.isArray(parsed.uncertainties)
    ? parsed.uncertainties.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    : [];

  const wellKnownWasVerified = trace.some(
    (t) => t.status === 'verified' && /Verified \.well-known metadata/i.test(t.summary)
  );
  const sanitizeDynRegText = (text: string): string => {
    if (
      !wellKnownWasVerified &&
      /\bdynamic\b.{0,30}\b(registration|client registration)\b.{0,30}\b(not supported|unsupported)\b/i.test(
        text
      )
    ) {
      return 'RFC 8414 .well-known metadata was not returned on the checked origin; RFC 7591 dynamic client registration support remains unknown/unconfirmed via metadata discovery.';
    }
    return text;
  };

  const sanitizeProbeText = (text: string): string => {
    return text
      .replace(
        /\b(?:completed|executed|performed|verified|tested)\s+(?:an?\s+)?(?:successful\s+)?oauth\s+(?:transaction|exchange|handshake|flow)\b/gi,
        'performed network reachability check on endpoint'
      )
      .replace(/\bsuccessful\s+oauth\s+transaction\b/gi, 'network reachability check');
  };

  const sanitizeAllGuidanceText = (text: string): string => sanitizeProbeText(sanitizeDynRegText(text));

  const blockersRaw = Array.isArray(parsed.blockers)
    ? parsed.blockers
        .filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
        .map(sanitizeAllGuidanceText)
    : [];
  if (blockersRaw.length === 0) {
    for (const t of trace) {
      if (t.status === 'blocked') {
        blockersRaw.push(sanitizeAllGuidanceText(t.summary));
      }
    }
    if (blockersRaw.length === 0 && trace.some((t) => t.tool === 'probe_oauth_setup_capabilities')) {
      blockersRaw.push(
        'OAuth client registration requires authenticated human interaction in the developer portal (no automated RFC 7591 registration endpoint was verified via metadata discovery).'
      );
    }
  }
  const accomplishmentsRaw = Array.isArray(parsed.agentAccomplishments)
    ? parsed.agentAccomplishments
        .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        .map(sanitizeAllGuidanceText)
    : [];
  const manualActionsRaw = Array.isArray(parsed.manualDeveloperActions)
    ? parsed.manualDeveloperActions
        .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
        .map(sanitizeAllGuidanceText)
    : [];

  const sources = Array.from(sourceMap.values());
  if (!hasVerifiedSources) {
    uncertaintiesRaw.unshift(
      'No verifiable external source URLs or inspected pages were attached during live research. Treat generated claims as unverified until checked against official vendor docs.'
    );
  }

  // Cross-check configuration steps & any cited URLs/endpoints against retrieved evidence
  const oauthConfigurationSteps = stepsRaw.map((item, idx) => {
    const row = (item as Record<string, unknown>) || {};
    let status = normalizeStatus(row.status);
    const stepNum = typeof row.step === 'number' ? row.step : idx + 1;
    const title = typeof row.title === 'string' ? row.title : `Step ${idx + 1}`;
    const instruction = typeof row.instruction === 'string' ? row.instruction : '';

    let matchedSourceUrl: string | undefined;
    let matchedSnippet: string | undefined;

    if (status === 'fact') {
      if (!hasVerifiedSources) {
        status = 'unverified';
      } else {
        const mentionedUrls = instruction.match(/https?:\/\/[^\s"'<>`)\],;]+/gi) ?? [];
        const unconfirmedUrl = mentionedUrls.find((raw) => {
          const cleaned = raw.replace(/[.,:;]+$/, '');
          const norm = tryNormalizeSourceUrl(cleaned) ?? cleaned.toLowerCase();
          if (/example\.com|localhost|127\.0\.0\.1|your[-_]/i.test(cleaned)) return false;
          if (verifiedUrlSet.has(norm) || evidencedCorpus.includes(cleaned.toLowerCase())) {
            return false;
          }
          try {
            const pathPart = new URL(cleaned).pathname.toLowerCase();
            if (pathPart.length > 2 && evidencedCorpus.includes(pathPart)) return false;
          } catch {
            // Ignore URL parse issues
          }
          return true;
        });

        const mentionedOAuthPaths = instruction.match(/(?:^|\s)(\/(?:v\d+\/)?oauth2?\/[a-z0-9/_-]+)/gi) ?? [];
        const unconfirmedPath = mentionedOAuthPaths.find((rawPath) => {
          const epPath = rawPath.trim().toLowerCase();
          return !evidencedCorpus.includes(epPath);
        });

        if (unconfirmedUrl || unconfirmedPath) {
          status = 'unverified';
          uncertaintiesRaw.push(
            `Cross-check note: Step ${stepNum} ("${title}") referenced "${(unconfirmedUrl || unconfirmedPath || '').trim()}" without direct retrieved evidence and was marked Unverified.`
          );
        }
      }
    }

    if (status === 'fact' || status === 'navigation_link') {
      const lowerInst = instruction.toLowerCase();
      const matchedFact = allExtractedFacts.find((f) => {
        if (f.status !== 'fact') return false;
        if (f.value && lowerInst.includes(f.value.toLowerCase())) return true;
        for (const part of f.value.split('·')) {
          const trimmed = part.trim().toLowerCase();
          if (trimmed.length > 8 && lowerInst.includes(trimmed)) return true;
        }
        return false;
      });
      const matchedNav = allNavLinks.find((n) => lowerInst.includes(n.url.toLowerCase()));

      if (matchedFact) {
        matchedSourceUrl = matchedFact.sourceUrl;
        matchedSnippet = matchedFact.evidenceSnippet;
      } else if (matchedNav) {
        matchedSourceUrl = matchedNav.sourceUrl || matchedNav.url;
        matchedSnippet = matchedNav.evidenceSnippet || matchedNav.note;
      } else {
        const matchedEndpoint = verifiedEndpointUrlList.find((ep) => lowerInst.includes(ep.toLowerCase()));
        if (matchedEndpoint) {
          const parentFact = allExtractedFacts.find((f) => f.value.includes(matchedEndpoint));
          if (parentFact) {
            matchedSourceUrl = parentFact.sourceUrl;
            matchedSnippet = parentFact.evidenceSnippet;
          } else if (
            discovery?.authorizationEndpoint?.toLowerCase() === matchedEndpoint.toLowerCase() ||
            discovery?.tokenEndpoint?.toLowerCase() === matchedEndpoint.toLowerCase()
          ) {
            matchedSourceUrl =
              discovery.wellKnownOAuthUrl || discovery.wellKnownOidcUrl || discovery.checkedUrl;
            matchedSnippet = `Discovered endpoint in provider metadata: ${matchedEndpoint}`;
          }
        }
      }

      if (status === 'fact' && !matchedSourceUrl) {
        status = 'unverified';
        uncertaintiesRaw.push(
          `Cross-check note: Step ${stepNum} ("${title}") had no directly linked source URL or verbatim quote in retrieved docs and was marked Unverified.`
        );
      }
    }

    return {
      step: stepNum,
      title,
      instruction,
      status,
      ...(matchedSourceUrl ? { sourceUrl: matchedSourceUrl } : {}),
      ...(matchedSnippet ? { evidenceSnippet: matchedSnippet } : {})
    };
  });

  // Cross-check scopes against retrieved evidence, distinguish OAuth scopes vs capabilities vs examples
  const seenScopeKeys = new Set<string>();
  const requiredScopes: LiveGeneratedGuide['requiredScopes'] = [];
  for (const item of scopesRaw) {
    const row = (item as Record<string, unknown>) || {};
    const scopeName = typeof row.scope === 'string' ? row.scope.trim() : 'unknown';
    const purpose = typeof row.purpose === 'string' ? row.purpose.trim() : '';
    const key = scopeName.toLowerCase();
    if (!scopeName || seenScopeKeys.has(key)) continue;
    seenScopeKeys.add(key);

    let status = normalizeStatus(row.status);
    const matched = verifiedScopeMap.get(key);
    let requirementType: NonNullable<LiveGeneratedGuide['requiredScopes'][number]['requirementType']> =
      row.requirementType === 'mandatory' ||
      row.requirementType === 'available' ||
      row.requirementType === 'example' ||
      row.requirementType === 'unverified'
        ? row.requirementType
        : 'available';

    if (matched) {
      if (matched.evidenceKind === 'example_value') {
        status = 'example_value';
        requirementType = 'example';
      } else {
        if (requirementType === 'mandatory') {
          const explicitlyMandatory =
            /\b(mandatory|required\s+scope|must\s+(?:be\s+)?request(?:ed)?|always\s+required)\b/i.test(
              matched.snippet
            );
          if (!explicitlyMandatory) {
            requirementType = 'available';
          }
        }
        if (status === 'unverified') status = 'fact';
      }
    } else if (status === 'fact') {
      status = 'unverified';
      requirementType = 'unverified';
      uncertaintiesRaw.push(
        `Cross-check note: Scope "${scopeName}" was not verified in inspected documentation or .well-known metadata and was downgraded to Unverified.`
      );
    } else if (status === 'unverified') {
      requirementType = 'unverified';
    } else if (status === 'example_value') {
      requirementType = 'example';
    }

    let scopeCategory: 'oauth_scope' | 'api_capability' | 'example_identifier' =
      matched?.scopeCategory ??
      (requirementType === 'example'
        ? 'example_identifier'
        : /^[a-z][a-z0-9_-]+\.[a-z][a-z0-9_-]+\.[a-z][a-z0-9_-]+$/i.test(scopeName)
          ? 'api_capability'
          : 'oauth_scope');

    requiredScopes.push({
      scope: scopeName,
      purpose,
      requirementType,
      scopeCategory,
      status,
      ...(matched?.sourceUrl ? { sourceUrl: matched.sourceUrl } : {}),
      ...(matched?.snippet ? { evidenceSnippet: matched.snippet } : {})
    });
  }

  for (const [key, entry] of verifiedScopeMap.entries()) {
    if (seenScopeKeys.has(key)) continue;
    seenScopeKeys.add(key);
    const isMandatory =
      entry.evidenceKind === 'requirement' &&
      /\b(mandatory|required\s+scope|must\s+(?:be\s+)?request(?:ed)?|always\s+required)\b/i.test(
        entry.snippet
      );
    requiredScopes.push({
      scope: entry.scope,
      purpose: entry.snippet,
      requirementType:
        entry.evidenceKind === 'example_value'
          ? 'example'
          : isMandatory
            ? 'mandatory'
            : 'available',
      scopeCategory: entry.scopeCategory,
      status: entry.evidenceKind === 'example_value' ? 'example_value' : 'fact',
      ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
      evidenceSnippet: entry.snippet
    });
  }

  // Cross-check and explicitly separate App Registration, Production Access, Marketplace Approval & Customer Admin Consent
  type ApprovalGate = NonNullable<LiveGeneratedGuide['approvalRequirements'][number]['gate']>;
  const inferGate = (rawGate: unknown, requirement: string, detail: string): ApprovalGate | undefined => {
    if (
      rawGate === 'app_registration' ||
      rawGate === 'production_access' ||
      rawGate === 'marketplace_approval' ||
      rawGate === 'admin_consent'
    ) {
      return rawGate;
    }
    const text = `${requirement} ${detail}`.toLowerCase();
    if (/marketplace|listing|directory|gallery|submit\s+(?:for|to)\s+(?:review|marketplace)/.test(text)) {
      return 'marketplace_approval';
    }
    if (/admin(?:istrator)?\s+(?:consent|approval)|workspace\s+(?:admin|owner)|organization\s+admin/.test(text)) {
      return 'admin_consent';
    }
    if (/production\s+access|public\s+(?:distribution|integration|connection|oauth)|installable\s+in\s+any\s+workspace/.test(text)) {
      return 'production_access';
    }
    if (/app\s+registration|developer\s+portal|client\s+credentials?|create\s+(?:an?\s+)?(?:app|integration|connection)/.test(text)) {
      return 'app_registration';
    }
    return undefined;
  };

  const gateHasEvidence = (gate?: ApprovalGate): boolean => {
    if (!hasVerifiedSources) return false;
    if (!gate) return allExtractedFacts.length > 0;
    if (gate === 'app_registration') {
      return allNavLinks.length > 0 || evidencedCorpus.includes('client_id') || evidencedCorpus.includes('developer portal');
    }
    if (gate === 'production_access') {
      return evidencedClaimKeys.has('production_access');
    }
    if (gate === 'marketplace_approval') {
      return evidencedClaimKeys.has('marketplace_review') || evidencedClaimKeys.has('review_timeline');
    }
    if (gate === 'admin_consent') {
      return evidencedClaimKeys.has('admin_consent');
    }
    return false;
  };

  const prodFact = allExtractedFacts.find((f) => f.claimKey === 'production_access');
  const mktFact = allExtractedFacts.find((f) => f.claimKey === 'marketplace_review');
  const timelineFact = allExtractedFacts.find((f) => f.claimKey === 'review_timeline');
  const adminFact = allExtractedFacts.find((f) => f.claimKey === 'admin_consent');
  const regNav = allNavLinks.find((n) => n.kind === 'app_registration');
  const devPortalNav = allNavLinks.find((n) => n.kind === 'developer_portal');
  const primaryRegNav = regNav ?? devPortalNav;

  const approvalRequirements: LiveGeneratedGuide['approvalRequirements'] = [];
  const presentGates = new Set<ApprovalGate>();
  for (const item of approvalsRaw) {
    const row = (item as Record<string, unknown>) || {};
    const requirement = typeof row.requirement === 'string' ? row.requirement : 'Unspecified';
    const detail = typeof row.detail === 'string' ? row.detail : '';
    const gate = inferGate(row.gate, requirement, detail);
    let status = normalizeStatus(row.status);
    if (status === 'fact' && !gateHasEvidence(gate)) {
      status = 'unverified';
      uncertaintiesRaw.push(
        `Cross-check note: Approval item "${requirement}" lacked direct supporting evidence in retrieved docs and was marked Unverified.`
      );
    }
    if (gate) presentGates.add(gate);

    let matchedGateFact: ExtractedOAuthFact | undefined;
    let matchedGateNav: DocumentedNavigationLink | undefined;
    if (gate === 'app_registration') {
      matchedGateNav = primaryRegNav;
    } else if (gate === 'production_access') {
      matchedGateFact = prodFact;
    } else if (gate === 'marketplace_approval') {
      matchedGateFact = mktFact || timelineFact;
    } else if (gate === 'admin_consent') {
      matchedGateFact = adminFact;
    }

    const sourceUrl =
      status === 'fact' && matchedGateFact
        ? matchedGateFact.sourceUrl
        : (status === 'fact' || status === 'navigation_link') && matchedGateNav
          ? matchedGateNav.sourceUrl || matchedGateNav.url
          : undefined;
    const evidenceSnippet =
      status === 'fact' && matchedGateFact
        ? matchedGateFact.evidenceSnippet
        : (status === 'fact' || status === 'navigation_link') && matchedGateNav
          ? matchedGateNav.evidenceSnippet || matchedGateNav.note
          : undefined;

    if (status === 'fact' && !sourceUrl) {
      status = 'unverified';
      uncertaintiesRaw.push(
        `Cross-check note: Approval item "${requirement}" lacked a directly linked source URL in retrieved docs and was marked Unverified.`
      );
    }

    approvalRequirements.push({
      ...(gate ? { gate } : {}),
      requirement,
      detail,
      status,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(evidenceSnippet ? { evidenceSnippet } : {})
    });
  }

  if (!presentGates.has('app_registration')) {
    approvalRequirements.push({
      gate: 'app_registration',
      requirement: 'App Registration (Client Credentials)',
      detail: regNav
        ? `Create your OAuth integration in the developer portal (${regNav.url}) to generate Client ID and Client Secret.`
        : devPortalNav
          ? `Direct registration URL was unavailable; access the documented developer portal (${devPortalNav.url}) to register your OAuth integration and obtain client credentials.`
          : 'Unknown — no direct app registration or developer portal URL was confirmed in inspected pages.',
      status: primaryRegNav ? 'navigation_link' : 'unverified',
      ...(primaryRegNav
        ? {
            sourceUrl: primaryRegNav.sourceUrl || primaryRegNav.url,
            evidenceSnippet: primaryRegNav.evidenceSnippet || primaryRegNav.note
          }
        : {})
    });
  }
  if (!presentGates.has('production_access')) {
    approvalRequirements.push({
      gate: 'production_access',
      requirement: 'OAuth Production Access & Public Distribution',
      detail: prodFact
        ? `${prodFact.value}: "${prodFact.evidenceSnippet}"`
        : 'Unknown — whether separate production approval is required before public multi-tenant OAuth distribution was not confirmed in retrieved pages.',
      status: prodFact ? 'fact' : 'unverified',
      ...(prodFact
        ? { sourceUrl: prodFact.sourceUrl, evidenceSnippet: prodFact.evidenceSnippet }
        : {})
    });
  }
  if (!presentGates.has('marketplace_approval')) {
    approvalRequirements.push({
      gate: 'marketplace_approval',
      requirement: 'Marketplace / Directory Listing Approval',
      detail: mktFact || timelineFact
        ? [mktFact?.evidenceSnippet, timelineFact?.evidenceSnippet].filter(Boolean).join(' ')
        : 'Unknown — marketplace submission or security review requirements were not confirmed in retrieved pages.',
      status: mktFact || timelineFact ? 'fact' : 'unverified',
      ...((mktFact || timelineFact)
        ? {
            sourceUrl: (mktFact || timelineFact)!.sourceUrl,
            evidenceSnippet: (mktFact || timelineFact)!.evidenceSnippet
          }
        : {})
    });
  }
  if (!presentGates.has('admin_consent')) {
    approvalRequirements.push({
      gate: 'admin_consent',
      requirement: 'Customer Administrator Consent',
      detail: adminFact
        ? `${adminFact.value}: "${adminFact.evidenceSnippet}"`
        : 'Unknown — whether workspace or organization administrators must pre-approve OAuth installation was not confirmed in retrieved pages.',
      status: adminFact ? 'fact' : 'unverified',
      ...(adminFact
        ? { sourceUrl: adminFact.sourceUrl, evidenceSnippet: adminFact.evidenceSnippet }
        : {})
    });
  }

  const dedupedUncertainties = Array.from(new Set(uncertaintiesRaw.map(sanitizeAllGuidanceText)));

  const agentAccomplishments =
    accomplishmentsRaw.length > 0
      ? accomplishmentsRaw
      : trace.map((t) => sanitizeAllGuidanceText(`${t.tool}: ${t.summary}`));

  const manualDeveloperActions =
    manualActionsRaw.length > 0
      ? manualActionsRaw
      : [
          'Sign in to the provider developer portal and register an OAuth application manually to obtain client_id and client_secret.',
          'Configure production redirect URI(s) and confirm minimum required scopes in the console.',
          'Verify production access, marketplace listing review (if applicable), and customer admin consent requirements before public launch.'
        ];

  const primaryWebsite =
    cleanWebsite ||
    discovery?.checkedUrl ||
    inspectedList[0]?.inspectedUrl ||
    sources[0]?.url;

  const isMarketplaceOptional =
    evidencedCorpus.includes('listing on the marketplace is optional') ||
    evidencedCorpus.includes('without being listed') ||
    evidencedCorpus.includes('marketplace listing is optional') ||
    evidencedCorpus.includes('can be used via its oauth flow without being listed') ||
    (evidencedCorpus.includes('any workspace') && evidencedCorpus.includes('optional'));

  const approvalWaitTime = (() => {
    const rawTime = typeof effortRaw.approvalWaitTime === 'string' ? effortRaw.approvalWaitTime.trim() : '';
    if (timelineFact) {
      if (isMarketplaceOptional) {
        return `Mandatory OAuth Approval: None (standard OAuth flow works immediately without marketplace submission). Optional Marketplace Listing Review: ${timelineFact.evidenceSnippet} (only if submitting for public gallery/marketplace listing).`;
      }
      return `Mandatory Marketplace Review: ${timelineFact.evidenceSnippet} before public launch.`;
    }
    if (rawTime) {
      if (isMarketplaceOptional && !/mandatory/i.test(rawTime)) {
        return `Mandatory OAuth Approval: None (standard OAuth flow works immediately without marketplace submission). Optional Marketplace Listing Review: ${rawTime}`;
      }
      return rawTime;
    }
    return 'Unknown — no published mandatory provider approval wait time confirmed.';
  })();

  const guide: LiveGeneratedGuide = {
    appName: cleanName,
    websiteUrl: primaryWebsite,
    generatedAt: new Date().toISOString(),
    researchMode: 'Live AI Agent',
    immediateNextAction:
      typeof parsed.immediateNextAction === 'string' && parsed.immediateNextAction.trim()
        ? parsed.immediateNextAction.trim()
        : undefined,
    estimatedEffort: {
      difficulty,
      reasoning:
        typeof effortRaw.reasoning === 'string' && effortRaw.reasoning.trim()
          ? effortRaw.reasoning.trim()
          : undefined,
      summary:
        typeof effortRaw.summary === 'string' && effortRaw.summary.trim()
          ? effortRaw.summary.trim()
          : 'Unable to estimate setup effort from available docs.',
      approvalWaitTime,
      status: normalizeStatus(effortRaw.status)
    },
    oauthConfigurationSteps,
    requiredScopes,
    approvalRequirements,
    blockers: blockersRaw,
    agentAccomplishments,
    manualDeveloperActions,
    agentTrace: trace,
    sources,
    uncertainties: dedupedUncertainties
  };

  const normalizedInspections = normalizeInspectionsMap(inspectionsByUrl);

  return {
    status: 'success',
    aiConfigured: true,
    message:
      inspectedList.length > 0
        ? `Live AI agent completed research across ${inspectedList.length} inspected official documentation page(s) and ${trace.length} verified tool check(s).`
        : 'Live AI agent research completed with grounded source links.',
    discovery,
    guide,
    ...(Object.keys(normalizedInspections).length > 0
      ? { inspectionsByUrl: normalizedInspections }
      : {})
  };
}

export async function generateLiveGuide(
  appName: string,
  websiteUrl?: string,
  options: GenerateLiveGuideOptions = {}
): Promise<LiveGenerationResponse> {
  const cleanName = appName.trim();
  const cleanWebsite = websiteUrl?.trim() || undefined;
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  const discoverFn = options.discoverFn ?? runLiveDiscovery;

  // Production path: run the fast 3-stage pipeline (Discovery -> Parallel Evidence Retrieval -> Guide Synthesis)
  // so no long multi-turn Gemini tool loop can bottleneck or time out.
  if (!options.createInteraction) {
    try {
      const stage1 = await runStageDiscoverDocs(cleanName, cleanWebsite, {
        timeoutMs: Math.min(timeoutMs, 20_000),
        signal: options.signal,
        discoverFn: options.discoverFn,
        inspectFn: options.inspectFn
      });
      if (stage1.status !== 'ok') {
        const hasUsefulDiscovery = Boolean(
          stage1.discovery &&
            (stage1.discovery.authorizationEndpoint ||
              stage1.discovery.tokenEndpoint ||
              stage1.discovery.discoveredLinks.length > 0)
        );
        return {
          status: hasUsefulDiscovery ? 'discovery_only' : 'unavailable',
          aiConfigured: stage1.aiConfigured,
          errorReason: stage1.errorReason ?? 'provider_error',
          message:
            stage1.message ??
            'Live research is temporarily unavailable right now. Continue with an official documentation URL below.',
          discovery: stage1.discovery,
          guide: null
        };
      }

      const stage2 = await runStageRetrieveEvidence(
        {
          appName: cleanName,
          websiteUrl: stage1.websiteUrl ?? cleanWebsite,
          discovery: stage1.discovery,
          docUrlsToInspect: stage1.docUrlsToInspect,
          verifiedUrls: stage1.verifiedUrls,
          trace: stage1.trace
        },
        {
          timeoutMs: Math.min(timeoutMs, 18_000),
          signal: options.signal,
          discoverFn: options.discoverFn,
          inspectFn: options.inspectFn
        }
      );

      return await runStageSynthesizeGuide(
        {
          appName: cleanName,
          websiteUrl: stage2.websiteUrl ?? cleanWebsite,
          discovery: stage2.discovery,
          inspectionsByUrl: stage2.inspectionsByUrl,
          setupProbe: stage2.setupProbe,
          verifiedUrls: stage2.verifiedUrls,
          trace: stage2.trace
        },
        {
          timeoutMs: Math.min(timeoutMs, 25_000),
          signal: options.signal
        }
      );
    } catch (err) {
      const classified = classifyLiveResearchError(err);
      return {
        status: 'unavailable',
        aiConfigured: Boolean(apiKey),
        errorReason: classified.reason,
        message: classified.message,
        discovery: null,
        guide: null
      };
    }
  }

  const toolCtx = createAgentToolContext(cleanName, {
    discoverFn,
    inspectFn: options.inspectFn
  });

  let discovery: DiscoveryResult | null = null;
  if (cleanWebsite) {
    try {
      discovery = await runWithTimeoutAndAbort(
        discoverFn(cleanWebsite),
        Math.min(timeoutMs, 15_000),
        options.signal
      );
      const normChecked = tryNormalizeSourceUrl(discovery.checkedUrl) ?? discovery.checkedUrl;
      toolCtx.discoveriesByUrl[normChecked] = discovery;
      if (discovery.wellKnownOAuthUrl && isSafeHttpUrl(discovery.wellKnownOAuthUrl)) {
        toolCtx.verifiedUrls.set(discovery.wellKnownOAuthUrl, {
          title: 'RFC 8414 OAuth Authorization Server Metadata',
          url: discovery.wellKnownOAuthUrl,
          origin: 'HTTP Discovery'
        });
      }
      if (discovery.wellKnownOidcUrl && isSafeHttpUrl(discovery.wellKnownOidcUrl)) {
        toolCtx.verifiedUrls.set(discovery.wellKnownOidcUrl, {
          title: 'OpenID Connect Discovery Metadata',
          url: discovery.wellKnownOidcUrl,
          origin: 'HTTP Discovery'
        });
      }
      if (discovery.pageRetrieved) {
        toolCtx.verifiedUrls.set(normChecked, {
          title: discovery.sourceRelevance?.pageTitle || normChecked,
          url: normChecked,
          origin: 'HTTP Discovery'
        });
      }
    } catch (err) {
      if (options.signal?.aborted) {
        return {
          status: 'unavailable',
          aiConfigured: Boolean(apiKey),
          errorReason: 'cancelled',
          message: 'Live research was cancelled. You can retry anytime or continue with an official documentation URL.',
          discovery: null,
          guide: null
        };
      }
      discovery = {
        checkedUrl: cleanWebsite,
        discoveredLinks: [],
        notes: [err instanceof Error ? err.message : 'Live URL discovery failed.']
      };
    }
  }

  // Honest fallback: never fabricate AI research if GEMINI_API_KEY is absent (unless test interaction injected).
  if (!apiKey && !options.createInteraction) {
    const hasUsefulDiscovery = Boolean(
      discovery &&
        (discovery.authorizationEndpoint ||
          discovery.tokenEndpoint ||
          discovery.discoveredLinks.length > 0)
    );

    return {
      status: hasUsefulDiscovery ? 'discovery_only' : 'unavailable',
      aiConfigured: false,
      errorReason: 'credentials_missing',
      message: hasUsefulDiscovery
        ? 'Live AI research is currently unavailable, so we checked the website directly and shared the real OAuth metadata and links we found below. You can also build a deterministic evidence-based fallback guide from the official docs URL.'
        : 'Live research is temporarily unavailable because automated research credentials are not configured right now. Built-in guides (Slack, Google Drive, HubSpot) work completely offline, and you can supply an official documentation URL below to build a deterministic evidence-based fallback guide.',
      discovery,
      guide: null
    };
  }

  const createFn = options.createInteraction;

  const systemInstruction = `You are OAuth Compass, an agentic developer integrations researcher.
Your job is to discover official OAuth 2.0 documentation for any application (including unfamiliar apps) using your tools, investigate app registration, OAuth configuration, scopes, production access, marketplace review, and administrator consent, attempt safe practical setup probes, and produce a strictly factual onboarding guide.

Mandatory workflow:
1. If no website/documentation URL was supplied (or initial discovery had few OAuth links), call "find_official_app_urls" with the appName and up to 4 plausible candidateDomains to verify live HTTP domains.
2. Call "discover_oauth_documentation" on the verified official website or docs URL to discover .well-known metadata and ranked developer/OAuth docs links.
3. Call "inspect_documentation_page" on the best OAuth documentation page(s) (2-4 pages max when available: OAuth setup/endpoints, scopes, registration, production/marketplace/admin consent) to collect real verbatim evidence and documented portal/registration links.
4. Call "probe_oauth_setup_capabilities" with the discovered origin, authorizeEndpoint, tokenEndpoint, and documented appRegistrationUrl to attempt practical verification (RFC 8414/7591 dynamic registration check, login/SPA gate check, endpoint reachability).

Strict honesty rules:
1. NEVER fabricate URLs, endpoints, scopes, quotes, review timelines, or setup attempts. Only include URLs in your JSON (including immediateNextAction, steps, and approvals) that explicitly appeared in your tool results. Never guess portal URLs from memory.
2. Only mark items as status "fact" when directly evidenced in inspected pages or .well-known metadata returned by your tools.
3. Mark developer effort estimates and timelines as status "estimate". Mark instructional workflow guidance as "recommendation", login/console URLs as "navigation_link", and missing/unconfirmed items as "unverified".
4. Distinguish OAuth production access, marketplace listing approval, and customer administrator consent explicitly.
5. Keep engineering effort (days of implementation work) strictly separate from external provider approval waiting time.
6. Clearly distinguish what you (the agent) actually attempted, observed, verified, or were blocked on vs what the human developer must manually execute (e.g., logging into the developer console, registering the OAuth client, storing client_secret, submitting marketplace review).
7. Always include concrete blockers or unresolved gaps in "blockers" (for example: manual login required for client registration, missing RFC 7591 dynamic registration, or unconfirmed marketplace review/admin consent rules).
7. When you finish calling tools, respond strictly with valid JSON (no markdown commentary outside JSON) matching this structure:
{
  "immediateNextAction": "string",
  "estimatedEffort": {
    "difficulty": "Easy" | "Moderate" | "Hard" | "Unknown",
    "reasoning": "string explaining why this difficulty rating applies based on inspected docs",
    "summary": "string giving engineering implementation effort in days, explicitly excluding provider review wait times",
    "approvalWaitTime": "string stating external review/approval wait time or Unknown if not published",
    "status": "estimate" | "unverified"
  },
  "oauthConfigurationSteps": [
    { "step": 1, "title": "string", "instruction": "string", "status": "fact" | "recommendation" | "navigation_link" | "estimate" | "unverified" }
  ],
  "requiredScopes": [
    { "scope": "string", "purpose": "string", "status": "fact" | "example_value" | "unverified" }
  ],
  "approvalRequirements": [
    { "requirement": "string", "detail": "string", "status": "fact" | "estimate" | "unverified" }
  ],
  "blockers": ["string"],
  "agentAccomplishments": ["string summarizing real completed/verified tool actions"],
  "manualDeveloperActions": ["string describing manual steps the developer must perform"],
  "uncertainties": ["string"]
}`;

  const userPrompt = `Investigate OAuth 2.0 integration onboarding for the application "${cleanName}"${
    cleanWebsite ? ` (starting URL: ${cleanWebsite})` : ' (no starting URL provided — discover the official site and OAuth documentation first)'
  }.

${
  discovery
    ? `Initial HTTP discovery output from ${discovery.checkedUrl} (discovery links are starting points; inspect documentation pages before asserting OAuth facts):\n${JSON.stringify(
        {
          checkedUrl: discovery.checkedUrl,
          retrievedStatus: discovery.retrievedStatus,
          wellKnownOAuthUrl: discovery.wellKnownOAuthUrl,
          wellKnownOidcUrl: discovery.wellKnownOidcUrl,
          authorizationEndpoint: discovery.authorizationEndpoint,
          tokenEndpoint: discovery.tokenEndpoint,
          scopesSupported: discovery.scopesSupported,
          suggestedOfficialDocs: discovery.sourceRelevance?.suggestedOfficialDocs?.slice(0, 6),
          discoveredLinks: discovery.discoveredLinks.slice(0, 8),
          notes: discovery.notes
        },
        null,
        2
      )}\n`
    : ''
}
Use your tools now to investigate official documentation and attempt practical setup verification probes, then return only the final JSON object.`;

  try {
    const runAgentLoop = async (): Promise<InteractionResponseShape> => {
      const historySteps: Array<Record<string, unknown>> = [];
      let currentInput: unknown = userPrompt;

      let lastInteraction: InteractionResponseShape = {};

      for (let turn = 0; turn < MAX_AGENT_TURNS; turn++) {
        if (options.signal?.aborted) {
          throw createAbortError('AbortError', 'Request cancelled by caller.');
        }

        const allowToolsThisTurn = turn < MAX_AGENT_TURNS - 1;
        const interaction = await createFn({
          model: AGENT_MODEL,
          system_instruction: systemInstruction,
          input: currentInput,
          tools: allowToolsThisTurn ? AGENT_TOOLS : [],
          store: false
        });
        lastInteraction = interaction;

        const steps = Array.isArray(interaction.steps) ? interaction.steps : [];
        const functionCalls = steps.filter(
          (s) => s.type === 'function_call' && typeof s.name === 'string' && typeof s.id === 'string'
        );

        if (functionCalls.length > 0 && allowToolsThisTurn) {
          for (const step of steps) {
            historySteps.push(step as unknown as Record<string, unknown>);
          }
          // Execute tool calls requested on this turn (bounded to 4 calls per turn)
          for (const call of functionCalls.slice(0, 4)) {
            const output = await executeAgentToolCall(
              toolCtx,
              call.name!,
              (call.arguments as Record<string, unknown>) || {}
            );
            historySteps.push({
              type: 'function_result',
              name: call.name,
              call_id: call.id,
              result: JSON.stringify(output)
            });
          }
          currentInput = [
            { type: 'user_input', content: [{ type: 'text', text: userPrompt }] },
            ...historySteps,
            ...(turn === MAX_AGENT_TURNS - 2
              ? [
                  {
                    type: 'user_input',
                    content: [
                      {
                        type: 'text',
                        text: 'You now have enough tool results. Output ONLY the final JSON object summarizing all verified facts, gaps, effort estimate, approval wait time, and agent vs manual developer handoff.'
                      }
                    ]
                  }
                ]
              : [])
          ];
          continue;
        }

        // If the real LLM tried to skip calling any tools on turn 0, nudge it once to verify live URLs first
        if (
          turn === 0 &&
          toolCtx.trace.length === 0 &&
          !options.createInteraction &&
          functionCalls.length === 0
        ) {
          historySteps.push({
            type: 'user_input',
            content: [
              {
                type: 'text',
                text: cleanWebsite
                  ? `You must verify official documentation live using inspect_documentation_page or discover_oauth_documentation on ${cleanWebsite} before producing the final JSON.`
                  : `You must first call find_official_app_urls for "${cleanName}", discover OAuth docs, and inspect at least one official documentation page before producing the final JSON.`
              }
            ]
          });
          currentInput = [
            { type: 'user_input', content: [{ type: 'text', text: userPrompt }] },
            ...historySteps
          ];
          continue;
        }

        return interaction;
      }

      return lastInteraction;
    };

    const finalInteraction = await runWithTimeoutAndAbort(
      runAgentLoop(),
      timeoutMs,
      options.signal
    );

    const parsed = extractJsonObject(extractResponseText(finalInteraction));

    // Merge grounded sources strictly from verified HTTP/tool interactions (plus any mock citations)
    const sourceMap = new Map<string, LiveGeneratedGuide['sources'][number]>();
    const inspectedOrigins = new Set<string>();
    for (const inspUrl of Object.keys(toolCtx.inspectionsByUrl)) {
      try {
        const parts = new URL(inspUrl).hostname.toLowerCase().replace(/^www\./, '').split('.');
        if (parts.length >= 2) inspectedOrigins.add(parts.slice(-2).join('.'));
      } catch {
        // Ignore
      }
    }
    for (const src of toolCtx.verifiedUrls.values()) {
      if (!isSafeHttpUrl(src.url)) continue;
      if (src.origin === 'Web Discovery' && inspectedOrigins.size > 0) {
        try {
          const parts = new URL(src.url).hostname.toLowerCase().replace(/^www\./, '').split('.');
          const root = parts.length >= 2 ? parts.slice(-2).join('.') : parts.join('.');
          if (!inspectedOrigins.has(root)) continue;
        } catch {
          continue;
        }
      }
      sourceMap.set(src.url, src);
    }
    const targetHosts = new Set<string>();
    for (const candidate of [cleanWebsite, discovery?.checkedUrl, ...Array.from(toolCtx.verifiedUrls.keys())]) {
      if (!candidate) continue;
      try {
        const parts = new URL(candidate).hostname.toLowerCase().replace(/^www\./, '').split('.');
        if (parts.length >= 2) targetHosts.add(parts.slice(-2).join('.'));
      } catch {
        // Ignore
      }
    }
    for (const doc of discovery?.sourceRelevance?.suggestedOfficialDocs ?? []) {
      if (isSafeHttpUrl(doc.url) && !sourceMap.has(doc.url)) {
        sourceMap.set(doc.url, {
          title: doc.title,
          url: doc.url,
          origin: 'HTTP Discovery'
        });
      }
    }
    for (const link of discovery?.discoveredLinks ?? []) {
      if (!isSafeHttpUrl(link.url) || sourceMap.has(link.url) || !discovery?.pageRetrieved) continue;
      try {
        const host = new URL(link.url).hostname.toLowerCase().replace(/^www\./, '');
        const root = host.split('.').slice(-2).join('.');
        const isFirstParty = targetHosts.size === 0 || targetHosts.has(root);
        const isAuthNoise = /\/auth\/sso\/|\bsign[- ]?up with\b/i.test(`${link.url} ${link.title}`);
        if (isFirstParty && !isAuthNoise) {
          sourceMap.set(link.url, {
            title: link.title,
            url: link.url,
            origin: 'HTTP Discovery'
          });
        }
      } catch {
        // Ignore
      }
    }
    const extraCitations: Array<{ title?: string; url?: string }> = [];
    for (const step of finalInteraction.steps ?? []) {
      if (step.type === 'model_output') {
        for (const block of step.content ?? []) {
          if (block.type === 'text') {
            for (const ann of (block as { annotations?: Array<{ type?: string; url?: string; title?: string }> }).annotations ?? []) {
              if (ann.type === 'url_citation' && isSafeHttpUrl(ann.url)) {
                extraCitations.push({ title: ann.title || ann.url, url: ann.url });
              }
            }
          }
        }
      }
    }

    // Use the richest DiscoveryResult captured during the run
    const allDiscoveries = Object.values(toolCtx.discoveriesByUrl);
    if (!discovery && allDiscoveries.length > 0) {
      discovery =
        allDiscoveries.find((d) => d.authorizationEndpoint || d.tokenEndpoint) ??
        allDiscoveries.find((d) => (d.sourceRelevance?.suggestedOfficialDocs?.length ?? 0) > 0) ??
        allDiscoveries[0];
    }

    return buildGroundedLiveGuide({
      appName: cleanName,
      cleanWebsite,
      discovery,
      inspectionsByUrl: toolCtx.inspectionsByUrl,
      verifiedUrls: Array.from(toolCtx.verifiedUrls.values()),
      trace: toolCtx.trace,
      parsed,
      extraCitations
    });
  } catch (err) {
    const classified = classifyLiveResearchError(err);
    return {
      status: 'unavailable',
      aiConfigured: Boolean(apiKey || options.createInteraction),
      errorReason: classified.reason,
      message: classified.message,
      discovery,
      guide: null
    };
  }
}
