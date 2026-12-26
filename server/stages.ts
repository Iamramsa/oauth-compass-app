import { GoogleGenAI } from '@google/genai';
import type {
  AgentTraceEntry,
  DiscoveryResult,
  LiveGenerationResponse,
  UrlInspectionResult
} from '../shared/types.ts';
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
  buildGroundedLiveGuide,
  extractJsonObject,
  extractResponseText,
  runWithTimeoutAndAbort,
  type InteractionResponseShape
} from './generator.ts';
import {
  discoverVendorOAuthSitemapAndLlmsDocs,
  validateSafePublicUrl
} from './discovery.ts';

export const STAGE_MODEL = 'gemini-3.5-flash-lite';
export const STAGE_DISCOVER_TIMEOUT_MS = 20_000;
export const STAGE_RETRIEVE_TIMEOUT_MS = 22_000;
export const STAGE_SYNTHESIZE_TIMEOUT_MS = 25_000;

export interface StageDiscoverResult {
  status: 'ok' | 'local_match' | 'unavailable';
  appName: string;
  websiteUrl?: string;
  aiConfigured: boolean;
  errorReason?: LiveGenerationResponse['errorReason'];
  message?: string;
  discovery: DiscoveryResult | null;
  docUrlsToInspect: string[];
  verifiedUrls: Array<{
    title: string;
    url: string;
    origin: 'HTTP Discovery' | 'Live Doc Inspection' | 'Web Discovery';
  }>;
  trace: AgentTraceEntry[];
}

export interface StageRetrieveResult {
  status: 'ok';
  appName: string;
  websiteUrl?: string;
  discovery: DiscoveryResult | null;
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  setupProbe: Awaited<ReturnType<typeof toolProbeOAuthSetupCapabilities>> | null;
  verifiedUrls: Array<{
    title: string;
    url: string;
    origin: 'HTTP Discovery' | 'Live Doc Inspection' | 'Web Discovery';
  }>;
  trace: AgentTraceEntry[];
}

export interface StageOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  discoverFn?: (url: string) => Promise<DiscoveryResult>;
  inspectFn?: (appName: string, url: string) => Promise<UrlInspectionResult>;
}

function rankDocCandidateUrl(url: string, title = '', kind?: string): number {
  const hay = `${url} ${title}`.toLowerCase();
  let score = kind === 'oauth_docs' ? 45 : 0;
  if (/\/oauth[-_0-9.]*($|\/|-auth|-guide|-ref|-integrations)/i.test(hay)) score += 45;
  if (/public[-_]?integrations?|public[-_]?apps?|public[-_]?connections?|preparing[-_]?for[-_]?users/i.test(hay)) score += 35;
  if (/oauth|authorize|authorization\/overview|create[-_]?a[-_]?token|token[-_]?rotation|refresh[-_]?a[-_]?token|pkce/i.test(hay)) score += 30;
  if (/scope|permission|capabilit/i.test(hay)) score += 18;
  if (/register|create[-_]?app|app[-_]?setup|manifest|credential/i.test(hay)) score += 18;
  if (/marketplace|production|distribution|review|approval|consent|security/i.test(hay)) score += 18;
  if (/\btoken\b|refresh/i.test(hay) && !/personal[-_]?access|list[-_]?personal|revoke[-_]?personal|internal[-_]?connection|\/developers\/tokens\b/i.test(hay)) {
    score += 12;
  }
  if (/personal[-_]?access[-_]?token|internal[-_]?connection|internal[-_]?integration|\/developers\/tokens\b|\/admin\/(list|revoke)/i.test(hay) && !/\boauth\b/i.test(hay)) {
    score -= 65;
  }
  if (/(?:^|\/|-)mcp(?:\/|-|$)|model[-_]?context[-_]?protocol/i.test(hay) && !/\boauth\b/i.test(hay)) {
    score -= 65;
  }
  if (/quick[-_]?start|getting[-_]?started|custom[-_]?blocks|\/cli\/|\/workers\/|agent[-_]?apis|link[-_]?previews/i.test(hay) && !/\boauth\b/i.test(hay)) {
    score -= 45;
  }
  if (/sso|sign[-_]?in|sign[-_]?up|pricing|blog|changelog|status/i.test(hay)) score -= 40;
  if (/github\.com|gitlab\.com|claude\.ai|chatgpt\.com|grok\.com|perplexity\.ai/i.test(hay)) score -= 60;
  return score;
}

function selectTopDocUrls(
  appName: string,
  discovery: DiscoveryResult | null,
  extraLinks: Array<{ title: string; url: string }> = [],
  submittedWebsiteUrl?: string,
  maxUrls = 5
): string[] {
  const pool: Array<{ url: string; score: number }> = [];
  const seen = new Set<string>();

  const pushCandidate = (rawUrl: string | undefined, title = '', kind?: string, boost = 0) => {
    if (!rawUrl) return;
    const norm = tryNormalizeSourceUrl(rawUrl);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    pool.push({
      url: norm,
      score: rankDocCandidateUrl(norm, title, kind) + boost
    });
  };

  for (const doc of discovery?.sourceRelevance?.suggestedOfficialDocs ?? []) {
    pushCandidate(doc.url, doc.title, doc.kind, 15);
  }
  for (const link of discovery?.discoveredLinks ?? []) {
    pushCandidate(link.url, link.title);
  }
  for (const link of extraLinks) {
    pushCandidate(link.url, link.title);
  }
  // Include submitted URL only if it scores positively (or no better dedicated OAuth pages exist)
  if (submittedWebsiteUrl) {
    pushCandidate(submittedWebsiteUrl, appName, undefined, 2);
  }

  return pool
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxUrls)
    .map((item) => item.url);
}

/**
 * Stage 1: Documentation Discovery.
 * - Accepts app name only OR homepage/docs URL.
 * - If no URL is given, uses one fast Gemini call (NO search tools) for candidate domain hypotheses,
 *   then verifies real live domains over HTTP and discovers official OAuth documentation links.
 */
export async function runStageDiscoverDocs(
  appName: string,
  websiteUrl?: string,
  options: StageOptions = {}
): Promise<StageDiscoverResult> {
  const cleanName = appName.trim();
  const cleanWebsite = websiteUrl?.trim() || undefined;
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const timeoutMs = options.timeoutMs ?? STAGE_DISCOVER_TIMEOUT_MS;
  const ctx = createAgentToolContext(cleanName, {
    discoverFn: options.discoverFn,
    inspectFn: options.inspectFn
  });

  if (!apiKey) {
    let fallbackDiscovery: DiscoveryResult | null = null;
    if (cleanWebsite) {
      try {
        const res = await toolDiscoverOAuthDocs(ctx, { url: cleanWebsite });
        fallbackDiscovery = ctx.discoveriesByUrl[res.checkedUrl] ?? null;
      } catch {
        // Ignore discovery failure when creds missing
      }
    }
    return {
      status: 'unavailable',
      appName: cleanName,
      websiteUrl: cleanWebsite,
      aiConfigured: false,
      errorReason: 'credentials_missing',
      message:
        'Live research is temporarily unavailable because automated research credentials are not configured right now. You can continue with an official documentation URL below to build a deterministic evidence-based fallback guide.',
      discovery: fallbackDiscovery,
      docUrlsToInspect: [],
      verifiedUrls: Array.from(ctx.verifiedUrls.values()),
      trace: ctx.trace
    };
  }

  const work = async (): Promise<StageDiscoverResult> => {
    let targetUrl = cleanWebsite;
    let extraSampleLinks: Array<{ title: string; url: string }> = [];

    if (!targetUrl) {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      });

      const candidatePrompt = `For the software application "${cleanName}", return JSON with up to 4 likely official website or developer documentation domains/URLs (strictly as hypotheses to test live over HTTP).
Respond ONLY with JSON: {"candidateDomains":["example.com","developers.example.com"]}`;

      let candidateDomains: string[] = [];
      try {
        const res = (await ai.interactions.create({
          model: STAGE_MODEL,
          input: candidatePrompt,
          store: false
        } as Parameters<GoogleGenAI['interactions']['create']>[0])) as InteractionResponseShape;

        const parsed = extractJsonObject(extractResponseText(res));
        if (Array.isArray(parsed.candidateDomains)) {
          candidateDomains = parsed.candidateDomains
            .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
            .slice(0, 4);
        }
      } catch (err) {
        const classified = classifyLiveResearchError(err);
        return {
          status: 'unavailable',
          appName: cleanName,
          aiConfigured: true,
          errorReason: classified.reason,
          message: classified.message,
          discovery: null,
          docUrlsToInspect: [],
          verifiedUrls: [],
          trace: ctx.trace
        };
      }

      const candidateResult = await toolFindOfficialAppUrls(ctx, {
        appName: cleanName,
        candidateDomains
      });

      const rankedCandidates = [...candidateResult.candidates].sort((a, b) => {
        const score = (c: typeof a) =>
          (c.httpStatus >= 200 && c.httpStatus < 300 ? 50 : 0) +
          (/developer|docs/i.test(c.finalUrl) ? 25 : 0) +
          (c.matchesAppName ? 25 : 0) +
          (c.hasOAuthWellKnown ? 20 : 0) +
          Math.min(c.sampleDocLinks.length, 6) * 5;
        return score(b) - score(a);
      });

      const best = rankedCandidates[0];
      if (best) {
        targetUrl = best.finalUrl;
        extraSampleLinks = rankedCandidates.flatMap((c) => c.sampleDocLinks);
      }
    }

    let discovery: DiscoveryResult | null = null;
    if (targetUrl) {
      try {
        const safeTarget = options.discoverFn
          ? targetUrl
          : (await validateSafePublicUrl(targetUrl)).toString();
        const discSummary = await toolDiscoverOAuthDocs(ctx, { url: safeTarget });
        discovery = ctx.discoveriesByUrl[discSummary.checkedUrl] ?? null;
        extraSampleLinks = [...extraSampleLinks, ...discSummary.discoveredLinks];
      } catch (err) {
        ctx.trace.push({
          step: ctx.trace.length + 1,
          tool: 'discover_oauth_documentation',
          target: targetUrl,
          status: 'blocked',
          summary: err instanceof Error ? err.message : 'Discovery failed.',
          timestamp: new Date().toISOString()
        });
      }
    }

    let docUrlsToInspect = selectTopDocUrls(
      cleanName,
      discovery,
      extraSampleLinks,
      targetUrl,
      5
    );

    const strongOAuthHits = docUrlsToInspect.filter((u) => rankDocCandidateUrl(u) >= 45).length;
    if (targetUrl && !options.discoverFn && strongOAuthHits < 2) {
      try {
        const indexDocs = await Promise.race([
          discoverVendorOAuthSitemapAndLlmsDocs(discovery?.checkedUrl ?? targetUrl),
          new Promise<Awaited<ReturnType<typeof discoverVendorOAuthSitemapAndLlmsDocs>>>((resolve) =>
            setTimeout(() => resolve([]), 3500)
          )
        ]);
        if (indexDocs.length > 0) {
          extraSampleLinks = [
            ...indexDocs.map((d) => ({ title: d.title, url: d.url })),
            ...extraSampleLinks
          ];
          docUrlsToInspect = selectTopDocUrls(
            cleanName,
            discovery,
            extraSampleLinks,
            targetUrl,
            5
          );
          ctx.trace.push({
            step: ctx.trace.length + 1,
            tool: 'discover_oauth_documentation',
            target: discovery?.checkedUrl ?? targetUrl,
            status: 'observed',
            summary: `Searched documentation index/sitemap and added ${indexDocs.length} candidate OAuth/integration/approval link(s).`,
            timestamp: new Date().toISOString()
          });
        }
      } catch {
        // Non-fatal follow-up index lookup failure
      }
    }

    return {
      status: 'ok',
      appName: cleanName,
      websiteUrl: discovery?.checkedUrl ?? targetUrl,
      aiConfigured: true,
      discovery,
      docUrlsToInspect,
      verifiedUrls: Array.from(ctx.verifiedUrls.values()),
      trace: ctx.trace
    };
  };

  return runWithTimeoutAndAbort(work(), timeoutMs, options.signal);
}

/**
 * Stage 2: Evidence Retrieval & Practical Setup Probing.
 * - Pure parallel HTTP inspection across top discovered doc URLs (zero LLM latency).
 * - Probes .well-known metadata, RFC 7591 dynamic registration, registration portal auth gates,
 *   and documented OAuth endpoint reachability.
 */
export async function runStageRetrieveEvidence(
  input: {
    appName: string;
    websiteUrl?: string;
    discovery?: DiscoveryResult | null;
    docUrlsToInspect?: string[];
    verifiedUrls?: StageDiscoverResult['verifiedUrls'];
    trace?: AgentTraceEntry[];
  },
  options: StageOptions = {}
): Promise<StageRetrieveResult> {
  const cleanName = input.appName.trim();
  const timeoutMs = options.timeoutMs ?? STAGE_RETRIEVE_TIMEOUT_MS;
  const ctx: AgentToolContext = createAgentToolContext(cleanName, {
    discoverFn: options.discoverFn,
    inspectFn: options.inspectFn
  });
  ctx.trace = [...(input.trace ?? [])];
  ctx.stepCounter = ctx.trace.length;
  for (const v of input.verifiedUrls ?? []) {
    ctx.verifiedUrls.set(v.url, v);
  }
  if (input.discovery?.checkedUrl) {
    ctx.discoveriesByUrl[input.discovery.checkedUrl] = input.discovery;
  }

  const work = async (): Promise<StageRetrieveResult> => {
    const urlsToInspect = (
      input.docUrlsToInspect && input.docUrlsToInspect.length > 0
        ? input.docUrlsToInspect
        : selectTopDocUrls(cleanName, input.discovery ?? null, [], input.websiteUrl, 5)
    ).slice(0, 5);

    const outboundFromInitial: Array<{ title: string; url: string }> = [];

    if (urlsToInspect.length > 0) {
      const firstBatch = await Promise.allSettled(
        urlsToInspect.map((url) =>
          toolInspectDocPage(ctx, { url, skipOutboundFetch: true }).catch((err) => {
            ctx.stepCounter += 1;
            ctx.trace.push({
              step: ctx.stepCounter,
              tool: 'inspect_documentation_page',
              target: url,
              status: 'blocked',
              summary: err instanceof Error ? err.message : `Failed to inspect ${url}.`,
              timestamp: new Date().toISOString()
            });
            return null;
          })
        )
      );
      for (const r of firstBatch) {
        if (r.status === 'fulfilled' && r.value?.outboundDocLinks?.length) {
          outboundFromInitial.push(...r.value.outboundDocLinks);
        }
      }
    }

    // Targeted bounded follow-up discovery when initial pages yield insufficient OAuth evidence
    const initialInspections = Object.values(ctx.inspectionsByUrl);
    const initialFacts = initialInspections.flatMap((i) => i.facts);
    const hasAuthEp = Boolean(
      initialFacts.some((f) => f.claimKey === 'authorize_endpoint' && f.status === 'fact') ||
        input.discovery?.authorizationEndpoint
    );
    const hasTokenEp = Boolean(
      initialFacts.some((f) => f.claimKey === 'token_endpoint' && f.status === 'fact') ||
        input.discovery?.tokenEndpoint
    );
    const hasApprovalFact = initialFacts.some(
      (f) => f.category === 'verification_review' && f.status === 'fact'
    );
    const distinctClaimKeys = new Set(initialFacts.map((f) => f.claimKey));
    const insufficientEvidence =
      !hasAuthEp || !hasTokenEp || !hasApprovalFact || distinctClaimKeys.size < 3;

    if (insufficientEvidence && !options.inspectFn) {
      const inspectedNorms = new Set(
        [...urlsToInspect, ...Object.keys(ctx.inspectionsByUrl)]
          .map((u) => tryNormalizeSourceUrl(u) ?? u)
      );
      const originBase =
        input.discovery?.checkedUrl || input.websiteUrl || urlsToInspect[0];
      let indexCandidates: Array<{ title: string; url: string }> = [];
      if (originBase) {
        try {
          const found = await Promise.race([
            discoverVendorOAuthSitemapAndLlmsDocs(originBase),
            new Promise<Awaited<ReturnType<typeof discoverVendorOAuthSitemapAndLlmsDocs>>>((resolve) =>
              setTimeout(() => resolve([]), 3200)
            )
          ]);
          indexCandidates = found.map((d) => ({ title: d.title, url: d.url }));
        } catch {
          // Non-fatal follow-up index failure
        }
      }

      const followUpUrls = selectTopDocUrls(
        cleanName,
        input.discovery ?? null,
        [...indexCandidates, ...outboundFromInitial],
        undefined,
        12
      )
        .filter((u) => !inspectedNorms.has(u) && rankDocCandidateUrl(u) >= 20)
        .slice(0, 4);

      if (followUpUrls.length > 0) {
        ctx.stepCounter += 1;
        ctx.trace.push({
          step: ctx.stepCounter,
          tool: 'discover_oauth_documentation',
          target: originBase,
          status: 'observed',
          summary: `Initial inspection lacked complete OAuth endpoints/approvals; ran targeted follow-up search and selected ${followUpUrls.length} additional doc page(s).`,
          timestamp: new Date().toISOString()
        });

        await Promise.allSettled(
          followUpUrls.map((url) =>
            toolInspectDocPage(ctx, { url, skipOutboundFetch: true }).catch((err) => {
              ctx.stepCounter += 1;
              ctx.trace.push({
                step: ctx.stepCounter,
                tool: 'inspect_documentation_page',
                target: url,
                status: 'blocked',
                summary: err instanceof Error ? err.message : `Failed to inspect ${url}.`,
                timestamp: new Date().toISOString()
              });
            })
          )
        );
      }
    }

    // Collect discovered endpoints & documented registration link for safe capability probing
    const inspectedList = Object.values(ctx.inspectionsByUrl);
    const allFacts = inspectedList.flatMap((i) => i.facts);
    const allNavLinks = inspectedList.flatMap((i) => i.documentedNavigationLinks ?? []);

    const authorizeEndpoint =
      allFacts.find((f) => f.claimKey === 'authorize_endpoint' && f.status === 'fact')?.value ??
      input.discovery?.authorizationEndpoint;
    const tokenEndpoint =
      allFacts.find((f) => f.claimKey === 'token_endpoint' && f.status === 'fact')?.value ??
      input.discovery?.tokenEndpoint;
    const appRegistrationUrl =
      allNavLinks.find((n) => n.kind === 'app_registration')?.url ??
      allNavLinks.find((n) => n.kind === 'developer_portal')?.url;

    const originCandidate = input.websiteUrl || input.discovery?.checkedUrl || urlsToInspect[0];
    let origin: string | undefined;
    if (originCandidate) {
      try {
        origin = new URL(originCandidate).origin;
      } catch {
        origin = undefined;
      }
    }

    let setupProbe: Awaited<ReturnType<typeof toolProbeOAuthSetupCapabilities>> | null = null;
    if (origin || input.discovery?.wellKnownOAuthUrl || authorizeEndpoint || tokenEndpoint || appRegistrationUrl) {
      setupProbe = await toolProbeOAuthSetupCapabilities(ctx, {
        origin,
        wellKnownUrl: input.discovery?.wellKnownOAuthUrl,
        authorizeEndpoint,
        tokenEndpoint,
        appRegistrationUrl
      });
    }

    return {
      status: 'ok',
      appName: cleanName,
      websiteUrl: input.websiteUrl ?? input.discovery?.checkedUrl,
      discovery: input.discovery ?? null,
      inspectionsByUrl: normalizeInspectionsMap(ctx.inspectionsByUrl),
      setupProbe,
      verifiedUrls: Array.from(ctx.verifiedUrls.values()),
      trace: ctx.trace
    };
  };

  return runWithTimeoutAndAbort(work(), timeoutMs, options.signal);
}

/**
 * Stage 3: Single-Shot Grounded Guide Synthesis.
 * - Makes ONE fast Gemini JSON synthesis call (NO search tools, NO multi-turn loop)
 *   strictly grounded on the verified discovery, inspected quotes, and setup probe outputs.
 */
export async function runStageSynthesizeGuide(
  input: {
    appName: string;
    websiteUrl?: string;
    discovery?: DiscoveryResult | null;
    inspectionsByUrl?: Record<string, UrlInspectionResult>;
    setupProbe?: Awaited<ReturnType<typeof toolProbeOAuthSetupCapabilities>> | null;
    verifiedUrls?: StageDiscoverResult['verifiedUrls'];
    trace?: AgentTraceEntry[];
  },
  options: StageOptions = {}
): Promise<LiveGenerationResponse> {
  const cleanName = input.appName.trim();
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const timeoutMs = options.timeoutMs ?? STAGE_SYNTHESIZE_TIMEOUT_MS;
  const discovery = input.discovery ?? null;
  const inspectionsByUrl = normalizeInspectionsMap(input.inspectionsByUrl ?? {});
  const trace = [...(input.trace ?? [])];

  if (!apiKey) {
    return {
      status: discovery ? 'discovery_only' : 'unavailable',
      aiConfigured: false,
      errorReason: 'credentials_missing',
      message:
        'Live AI research credentials are not configured right now. Use the discovered documentation URL below to build a deterministic evidence-based fallback guide.',
      discovery,
      guide: null,
      ...(Object.keys(inspectionsByUrl).length > 0 ? { inspectionsByUrl } : {})
    };
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
  });

  const inspectedBrief = Object.values(inspectionsByUrl).map((insp) => ({
    url: insp.inspectedUrl,
    pageTitle: insp.pageTitle,
    httpStatus: insp.httpStatus,
    sourceFormat: insp.sourceFormat,
    facts: insp.facts.map((f) => ({
      claimKey: f.claimKey,
      label: f.label,
      value: f.value,
      evidenceKind: f.evidenceKind,
      snippet: f.evidenceSnippet,
      scopesVerified: f.scopeEvidence?.map((s) => s.scope)
    })),
    documentedNavigationLinks: insp.documentedNavigationLinks?.map((n) => ({
      label: n.label,
      url: n.url,
      kind: n.kind,
      note: n.note
    })),
    missingCategories: insp.missingCategories
  }));

  const verifiedUrlList = (input.verifiedUrls ?? []).map((v) => v.url);

  const systemInstruction = `You are OAuth Compass, a strictly factual developer integrations analyst.
Synthesize an actionable OAuth onboarding guide using ONLY the verified discovery metadata, inspected official documentation facts, navigation links, and setup probe checks provided in the input.

Strict honesty & structural rules:
1. NEVER invent URLs, endpoints, scopes, quotes, review timelines, or setup checks. Only cite URLs explicitly present in verifiedUrls or inspectedPages.
2. Mark items directly evidenced in inspectedPages or .well-known metadata as status "fact".
3. Mark developer effort estimates as "estimate", instructional setup order as "recommendation", login/console URLs as "navigation_link", example-only values as "example_value", and missing/unconfirmed items as "unverified".
4. Distinguish AVAILABLE scopes vs MANDATORY scopes using requirementType ("mandatory" | "available" | "example" | "unverified"). Distinguish OAuth permission scopes from API capabilities (e.g. fine-grained resource actions) and example identifiers.
5. In approvalRequirements, ALWAYS separate the four distinct lifecycle gates using gate ("app_registration" | "production_access" | "marketplace_approval" | "admin_consent"):
   - App Registration (creating client credentials in the developer portal)
   - Production Access / Public Distribution (moving from dev/selected workspaces to public/multi-tenant OAuth)
   - Marketplace / Directory Listing Approval (whether public marketplace review is required or optional to use OAuth)
   - Customer Administrator Consent (whether workspace/org admin approval is required when end users authorize)
6. Clearly distinguish mandatory approval waiting times from optional marketplace listing review times in estimatedEffort.approvalWaitTime. If marketplace listing is optional, state "Mandatory OAuth Approval: None (immediate). Optional Marketplace Listing Review: [timeline] (if submitted)".
7. Never infer that RFC 7591 dynamic client registration is unsupported merely because .well-known metadata discovery failed—describe it as unknown/unconfirmed unless explicitly stated.
8. Describe HTTP endpoint probes as network reachability checks only, never as successful or completed OAuth transactions.
9. Clearly distinguish what the agent accomplished (from agentTrace/inspectedPages/setupProbe) vs manual developer actions required.
10. Output strictly valid JSON (no markdown commentary outside JSON):
{
  "immediateNextAction": "string",
  "estimatedEffort": {
    "difficulty": "Easy" | "Moderate" | "Hard" | "Unknown",
    "reasoning": "string",
    "summary": "string (engineering days only, excluding provider approval wait time)",
    "approvalWaitTime": "string (separate external review wait time, or Unknown if not confirmed)",
    "status": "estimate" | "unverified"
  },
  "oauthConfigurationSteps": [
    { "step": 1, "title": "string", "instruction": "string", "status": "fact" | "recommendation" | "navigation_link" | "estimate" | "unverified" }
  ],
  "requiredScopes": [
    { "scope": "string", "purpose": "string", "requirementType": "mandatory" | "available" | "example" | "unverified", "status": "fact" | "example_value" | "unverified" }
  ],
  "approvalRequirements": [
    { "gate": "app_registration" | "production_access" | "marketplace_approval" | "admin_consent", "requirement": "string", "detail": "string", "status": "fact" | "navigation_link" | "estimate" | "unverified" }
  ],
  "blockers": ["string"],
  "agentAccomplishments": ["string"],
  "manualDeveloperActions": ["string"],
  "uncertainties": ["string"]
}`;

  const promptPayload = {
    appName: cleanName,
    websiteUrl: input.websiteUrl ?? discovery?.checkedUrl,
    discovery: discovery
      ? {
          checkedUrl: discovery.checkedUrl,
          wellKnownOAuthUrl: discovery.wellKnownOAuthUrl,
          wellKnownOidcUrl: discovery.wellKnownOidcUrl,
          authorizationEndpoint: discovery.authorizationEndpoint,
          tokenEndpoint: discovery.tokenEndpoint,
          scopesSupported: discovery.scopesSupported
        }
      : null,
    inspectedPages: inspectedBrief,
    setupProbe: input.setupProbe ?? null,
    verifiedUrls: verifiedUrlList,
    agentTraceSummary: trace.map((t) => `#${t.step} [${t.status}] ${t.tool}: ${t.summary}`)
  };

  try {
    const interaction = await runWithTimeoutAndAbort(
      ai.interactions.create({
        model: STAGE_MODEL,
        system_instruction: systemInstruction,
        input: `Synthesize the OAuth onboarding guide JSON for "${cleanName}" from this verified evidence:\n${JSON.stringify(
          promptPayload
        )}`,
        store: false
      } as Parameters<GoogleGenAI['interactions']['create']>[0]) as Promise<InteractionResponseShape>,
      timeoutMs,
      options.signal
    );

    const parsed = extractJsonObject(extractResponseText(interaction));
    return buildGroundedLiveGuide({
      appName: cleanName,
      cleanWebsite: input.websiteUrl,
      discovery,
      inspectionsByUrl,
      verifiedUrls: input.verifiedUrls ?? [],
      trace,
      parsed
    });
  } catch (err) {
    const classified = classifyLiveResearchError(err);
    return {
      status: discovery ? 'discovery_only' : 'unavailable',
      aiConfigured: true,
      errorReason: classified.reason,
      message: classified.message,
      discovery,
      guide: null,
      ...(Object.keys(inspectionsByUrl).length > 0 ? { inspectionsByUrl } : {})
    };
  }
}
