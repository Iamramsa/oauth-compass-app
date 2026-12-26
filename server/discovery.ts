import dns from 'node:dns/promises';
import net from 'node:net';
import type {
  DiscoveryResult,
  SourcePageCategory,
  SourceRelevanceAssessment,
  SourceRelevanceLevel,
  SuggestedDocKind,
  SuggestedOfficialDoc
} from '../shared/types.ts';

const REQUEST_TIMEOUT_MS = 4500;
const PROBE_TIMEOUT_MS = 3500;
const MAX_HTML_BYTES = 180_000;
const MAX_SITEMAP_BYTES = 900_000;
const MAX_REDIRECTS = 3;
const MAX_DEPTH1_CRAWLS = 3;
const MAX_INSPECT_PAGES = 7;

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    const mappedMatch = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedMatch?.[1]) {
      return isPrivateIp(mappedMatch[1]);
    }
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex?.[1] && mappedHex[2]) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isPrivateIp(v4);
    }
    return (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff')
    );
  }

  return true;
}

function isSafeHttpUrlString(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export async function validateSafePublicUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(normalized);

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http and https URLs are supported.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials in URLs are not permitted.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost')
  ) {
    throw new Error('Local or internal hostnames are not permitted.');
  }

  if (net.isIP(hostname) && isPrivateIp(hostname)) {
    throw new Error('Private or reserved IP addresses are not permitted.');
  }

  const records = await dns.lookup(hostname, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error('Resolved host points to a private or unreachable network.');
  }

  return parsed;
}

export async function fetchSafeWithRedirects(
  startUrl: string,
  accept: string,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<Response> {
  let currentUrl = await validateSafePublicUrl(startUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'OAuthCompass/1.0',
          Accept: accept,
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache'
        }
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) {
        return res;
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await validateSafePublicUrl(nextUrl.toString());
      continue;
    }

    return res;
  }

  throw new Error('Too many redirects while fetching target URL.');
}

export async function readBoundedText(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (total < limit) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks).toString('utf8').slice(0, limit);
}

function getRootDomain(hostname: string): string {
  const parts = hostname.toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  if (/^(co|com|org|net|gov|edu)\.[a-z]{2}$/.test(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

/**
 * Canonical deduplication key for near-identical URLs:
 * ignores protocol difference, leading www., path case, trailing slash,
 * hash fragment, tracking query params, and trailing .md companion suffix.
 */
function canonicalUrlKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let path = u.pathname.toLowerCase().replace(/\/+$/, '');
    if (path.endsWith('.md')) {
      path = path.slice(0, -3).replace(/\/+$/, '');
    }
    const params = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      const lk = k.toLowerCase();
      if (lk.startsWith('utm_') || lk === 'ref' || lk === 'source' || lk === 'fbclid' || lk === 'gclid') {
        continue;
      }
      params.append(lk, v);
    }
    params.sort();
    const qs = params.toString();
    return `${host}${path || '/'}${qs ? `?${qs}` : ''}`;
  } catch {
    return rawUrl.trim().toLowerCase().replace(/\/+$/, '');
  }
}

function decodeBasicHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ');
}

export function extractTagText(html: string, tag: 'title' | 'h1'): string {
  const match = html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  const raw = match?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
  return decodeBasicHtmlEntities(raw);
}

export function stripPageNoise(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<script[\s\S]*$/i, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<style[\s\S]*$/i, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function inferLinkRelevance(rawHref: string, rawLabel: string): string {
  const haystack = `${rawHref} ${rawLabel}`.toLowerCase();
  if (haystack.includes('github.com') || haystack.includes('gitlab.com')) {
    return 'Links to a code repository mentioning OAuth or examples — may contain reference integration code (not yet inspected).';
  }
  if (haystack.includes('oauth')) {
    return 'Mentions OAuth in the link text or path — may describe authorization flows, endpoints, or scopes (not yet inspected).';
  }
  if (haystack.includes('auth')) {
    return 'Mentions auth in the link text or path — may cover authentication setup; confirm whether it documents OAuth 2.0.';
  }
  if (haystack.includes('api')) {
    return 'Mentions API — may lead to API reference docs, credential setup, or permission scopes.';
  }
  if (haystack.includes('developer')) {
    return 'Mentions developer resources — may lead to a developer portal, app registration, or integration guides.';
  }
  return 'Mentions docs — may contain general integration or setup documentation worth inspecting.';
}

function scoreExtractedLink(href: string, label: string): number {
  const hay = `${href} ${label}`.toLowerCase();
  let score = 0;
  if (/\b(?:oauth|oauth2|oauth-ref|oauth[-_]?integrations?|authorize|authorization\/overview|create[-_]?a[-_]?token|pkce|redirect[-_]?uri|callback|refresh[-_]?(?:a[-_]?)?token|token[-_]?rotation)\b/.test(hay)) score += 38;
  if (/\b(?:public[-_]?integrations?|public[-_]?connections?|public[-_]?apps?|preparing[-_]?for[-_]?users)\b/.test(hay)) score += 36;
  if (/\b(?:app[-_]?registration|register[-_]?app|create[-_]?app|app[-_]?setup|client[-_]?id|credentials?)\b/.test(hay)) score += 30;
  if (/\b(?:production[-_]?access|public[-_]?distribution|go[-_]?live|distribution|launch)\b/.test(hay)) score += 30;
  if (/\b(?:marketplace|app[-_]?directory|directory[-_]?listing|app[-_]?listing|marketplace[-_]?listing|submit|submission|publish|listing)\b/.test(hay)) score += 30;
  if (/\b(?:security[-_]?review|app[-_]?review|review[-_]?process|review[-_]?timeline|approval|verification|audit|admin[-_]?consent)\b/.test(hay)) score += 30;
  if (/\b(?:scopes?|permissions?|capabilities|revok)\b/.test(hay)) score += 20;
  if (/\b(?:tokens?)\b/.test(hay)) score += 10;
  if (/\bauth\b/.test(hay)) score += 12;
  if (/\bdeveloper\b/.test(hay)) score += 6;
  if (/\b(?:api|docs)\b/.test(hay)) score += 2;
  if (/\b(?:personal[-_]?access[-_]?token|internal[-_]?connection|internal[-_]?integration)\b/.test(hay) && !/\boauth\b/.test(hay)) score -= 45;
  if (/(?:^|\/|-)mcp(?:\/|-|$)|model[-_]?context[-_]?protocol/.test(hay) && !/\boauth\b/.test(hay)) score -= 45;
  if (/\b(?:quick[-_]?start|getting[-_]?started|pre[-_]?built|chooser|embedder|widget|component|webhook|changelog|welcome|sample|tutorial)\b/.test(hay) && !/\boauth\b/.test(hay)) score -= 30;
  return score;
}

export function extractOAuthDocLinks(
  html: string,
  baseUrl: URL
): Array<{ title: string; url: string; relevanceReason: string }> {
  const seen = new Set<string>();
  const candidates: Array<{ title: string; url: string; relevanceReason: string; score: number }> = [];
  const anchorRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = anchorRegex.exec(html)) !== null && candidates.length < 40) {
    const rawHref = match[1]?.trim();
    const rawLabel = match[2]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('mailto:') || rawHref.startsWith('javascript:')) {
      continue;
    }

    const haystack = `${rawHref} ${rawLabel}`.toLowerCase();
    if (
      !haystack.includes('oauth') &&
      !haystack.includes('developer') &&
      !haystack.includes('api') &&
      !haystack.includes('auth') &&
      !haystack.includes('docs') &&
      !haystack.includes('scope') &&
      !haystack.includes('permission') &&
      !haystack.includes('token') &&
      !haystack.includes('redirect') &&
      !haystack.includes('pkce') &&
      !haystack.includes('marketplace') &&
      !haystack.includes('production') &&
      !haystack.includes('distribution') &&
      !haystack.includes('public-integration') &&
      !haystack.includes('public integration') &&
      !haystack.includes('review') &&
      !haystack.includes('verif') &&
      !haystack.includes('submission') &&
      !haystack.includes('approval') &&
      !haystack.includes('registration') &&
      !haystack.includes('security')
    ) {
      continue;
    }

    try {
      const resolved = new URL(rawHref, baseUrl);
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') continue;
      const lowerPath = resolved.pathname.toLowerCase();
      if (/\/(?:~?login|~?logout|sign[-_]?in|sign[-_]?up|register)(?:\/|$)/.test(lowerPath)) {
        continue;
      }
      const key = canonicalUrlKey(resolved.toString());
      if (seen.has(key)) continue;
      seen.add(key);
      const decodedLabel = decodeBasicHtmlEntities(rawLabel);
      candidates.push({
        title: (decodedLabel || resolved.pathname || resolved.toString()).slice(0, 120),
        url: resolved.toString(),
        relevanceReason: inferLinkRelevance(rawHref, decodedLabel),
        score: scoreExtractedLink(rawHref, decodedLabel)
      });
    } catch {
      // Ignore malformed relative hrefs
    }
  }

  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map(({ title, url, relevanceReason }) => ({ title, url, relevanceReason }));
}

const STRONG_OAUTH_SIGNALS: Array<{ label: string; regex: RegExp }> = [
  { label: 'redirect_uri / callback URL', regex: /\b(redirect[_ ]?uri|callback url)\b/i },
  { label: 'client_id', regex: /\bclient[_ ]id\b/i },
  { label: 'client_secret', regex: /\bclient[_ ]secret\b/i },
  { label: 'authorization code flow', regex: /\bauthorization[_ ]code\b/i },
  { label: 'access_token', regex: /\baccess[_ ]token\b/i },
  { label: 'refresh_token', regex: /\brefresh[_ ]token\b/i },
  { label: 'token endpoint', regex: /\btoken[_ ](endpoint|url)\b/i },
  { label: 'grant_type', regex: /\bgrant[_ ]type\b/i },
  { label: 'PKCE / code_verifier', regex: /\b(pkce|code[_ ]verifier|code[_ ]challenge)\b/i },
  { label: 'Bearer token', regex: /\b(bearer token|authorization:\s*bearer)\b/i },
  { label: 'expires_in', regex: /\bexpires[_ ]in\b/i }
];

const OAUTH_TOPIC_DETECTORS: Array<{ topic: string; regex: RegExp }> = [
  { topic: 'Authorization Code flow', regex: /\bauthorization[_ ]code\b/i },
  { topic: 'PKCE', regex: /\b(pkce|code[_ ]verifier|code[_ ]challenge)\b/i },
  { topic: 'Redirect URI rules', regex: /\b(redirect[_ ]?uri|callback url)\b/i },
  { topic: 'Client credentials', regex: /\b(client[_ ]id|client[_ ]secret)\b/i },
  { topic: 'Token exchange endpoint', regex: /\b(\/oauth\S*\/token|token[_ ](endpoint|url)|access[_ ]token)\b/i },
  { topic: 'Refresh tokens & expiry', regex: /\b(refresh[_ ]token|expires[_ ]in|token expiration)\b/i },
  { topic: 'Scopes & permissions', regex: /\b(scopes?|user_scope|permissions)\b/i },
  { topic: 'CSRF state parameter', regex: /\bstate\s+parameter\b|\bcsrf\b/i },
  { topic: 'Bearer authorization', regex: /\b(bearer token|authorization:\s*bearer)\b/i },
  { topic: 'App / integration registration', regex: /\b(register\w*\s+(an?\s+)?oauth|create\s+(an?\s+)?oauth|app registration)\b/i },
  { topic: 'Example implementation', regex: /\b(example\s+(setup|repo|app|implementation)|quickstart|sample code)\b/i }
];

const DOC_KIND_LABEL: Record<SuggestedDocKind, string> = {
  oauth_docs: 'OAuth-Specific Documentation',
  oauth_example_repo: 'Official Example Repository',
  oauth_overview: 'OAuth Overview (Support Guide)',
  general_api_docs: 'General API Documentation'
};

function extractRelevantHeadings(html: string): string[] {
  const withoutNoise = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
  const seen = new Set<string>();
  const headings: string[] = [];
  const regex = /<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(withoutNoise)) !== null && headings.length < 6) {
    const text = m[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 4 || text.length > 100) continue;
    if (!/\b(oauth|authorization scope|api auth|authentication|openid|oidc|pkce)\b/i.test(text)) {
      continue;
    }
    const key = text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      headings.push(text);
    }
  }
  return headings;
}

function classifyPageCategory(
  url: URL,
  pageTitle: string,
  h1Text: string
): { category: SourcePageCategory; label: string } {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  const heading = `${pageTitle} ${h1Text}`.toLowerCase();

  const isSupportHost =
    /^(support|help|kb|community|forum|answers|status|academy|university)\./.test(host);
  const isSupportPath =
    /\/(articles|hc|help-center|helpcenter|knowledge-base|support|faq|forum|community)(\/|$)/.test(path);
  const isSupportHeading =
    /\b(help center|support center|knowledge base|community forum|getting started guide)\b/.test(heading);

  if (isSupportHost || isSupportPath || isSupportHeading) {
    return { category: 'support_page', label: 'General Product Support Page' };
  }

  const isDevHost = /^(developers?|docs|dev|api|apidocs)\./.test(host);
  const isDevPath =
    /\/(developers?|docs\/api|docs\/apps|docs\/oauth|api|reference|oauth|authentication|authorization|integrations?)(\/|$)/.test(path);

  if (isDevHost || isDevPath) {
    return { category: 'developer_docs', label: 'Official Developer Documentation' };
  }

  if (path === '/' || path === '' || /\/(pricing|features|about|blog|solutions|customers|product)(\/|$)/.test(path)) {
    return { category: 'marketing_or_home', label: 'Product / Marketing Page' };
  }

  return { category: 'unknown', label: 'Unclassified Page' };
}

function isExcludedUrl(candidate: URL): boolean {
  const host = candidate.hostname.toLowerCase();
  const path = candidate.pathname.toLowerCase();
  if (/^(status|blog|www\.youtube|twitter|x|linkedin|facebook|instagram|community|forum|answers|academy|university)\./.test(host)) {
    return true;
  }
  if (/\/(login|signup|signin|create\/secrets|create\/oauth|settings|pricing|blog|terms|privacy|careers|press|events|universe|use-cases)(\/|$)/.test(path)) {
    return true;
  }
  // Skip raw interactive OAuth protocol endpoints rather than documentation pages
  if (/\/oauth2?\/(authorize|token|revoke|introspect|userinfo)(\/|$)/.test(path)) {
    return true;
  }
  // Skip heavily parameterized interactive action URLs (e.g. pre-filled app creation forms)
  if (candidate.search.length > 80) {
    return true;
  }
  if (/\.(png|jpg|jpeg|svg|gif|webp|pdf|zip|css|js|json|xml)$/i.test(path)) {
    return true;
  }
  if (path.endsWith('.md')) {
    return true;
  }
  // Skip troubleshooting articles when looking for canonical OAuth reference specs
  if (path.includes('two-factor') || path.includes('2fa') || path.includes('sso-')) {
    return true;
  }
  return false;
}

function isOAuthExampleRepo(candidate: URL, label: string, rootDomain: string): boolean {
  const host = candidate.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'gitlab.com') return false;
  const parts = candidate.pathname.split('/').filter(Boolean);
  if (parts.length !== 2) return false;
  const [org, repo] = parts;
  const brand = rootDomain.split('.')[0]?.toLowerCase() ?? '';
  const orgMatchesBrand = Boolean(brand && org.toLowerCase().includes(brand));
  const combined = `${repo} ${label}`.toLowerCase();
  return orgMatchesBrand && (combined.includes('oauth') || /(example|quickstart|sample)/.test(combined));
}

function classifyCandidateKind(
  candidate: URL,
  label: string,
  rootDomain: string
): SuggestedDocKind | null {
  if (isExcludedUrl(candidate)) return null;
  if (isOAuthExampleRepo(candidate, label, rootDomain)) {
    return 'oauth_example_repo';
  }

  const host = candidate.hostname.toLowerCase();
  if (host !== rootDomain && !host.endsWith(`.${rootDomain}`)) return null;

  const path = candidate.pathname.toLowerCase();
  const combined = `${host}${path} ${label}`.toLowerCase();
  const isSupportHost = /^(support|help|kb)\./.test(host) || /\/(articles|hc)\//.test(path);

  if (isSupportHost) {
    if (
      /oauth/.test(path) &&
      !path.includes('troubleshoot') &&
      !path.includes('disconnect') &&
      !path.includes('two-factor')
    ) {
      return 'oauth_overview';
    }
    return null;
  }

  const devHost = /^(developers?|docs|api|dev)\./.test(host);
  const devPath = /\/(developers?|docs|api|oauth|authentication|authorization|reference|guides)(\/|$)/.test(path);
  if (!devHost && !devPath) return null;

  if (/oauth|oidc|openid|pkce|authorization-code|create[-_]?a[-_]?token|token[-_]?rotation|refresh[-_]?a[-_]?token|authorization\/overview|\/reference\/authentication|scopes|permissions|production[-_]?access|public[-_]?integrations?|public[-_]?apps?|marketplace|security[-_]?review|app[-_]?review|admin[-_]?consent|app[-_]?registration|register[-_]?app/.test(combined)) {
    return 'oauth_docs';
  }
  return 'general_api_docs';
}

function baseScoreCandidate(urlStr: string, label: string, kind: SuggestedDocKind): number {
  const lower = `${urlStr} ${label}`.toLowerCase();
  let score =
    kind === 'oauth_docs'
      ? 120
      : kind === 'oauth_example_repo'
        ? 85
        : kind === 'oauth_overview'
          ? 70
          : 20;

  if (lower.includes('oauth-reference') || lower.includes('oauth reference')) score += 28;
  if (lower.includes('oauth-integrations') || lower.includes('oauth-2-0') || lower.includes('oauth2')) score += 24;
  if (lower.includes('public-integrations') || lower.includes('public integrations')) score += 22;
  if (lower.includes('authorization/overview') || lower.includes('create-a-token')) score += 22;
  if (lower.includes('marketplace-listing') || lower.includes('app-review') || lower.includes('production-access')) score += 20;
  if (lower.includes('oauth-actor') || lower.includes('oauth-app')) score += 12;
  if (lower.includes('oauth')) score += 10;
  if (lower.includes('/authentication') || lower.includes('token-rotation') || lower.includes('refresh-a-token')) score += 10;
  if (lower.includes('/scopes') || lower.includes('/capabilities')) score += 8;
  if (lower.includes('/developers/')) score += 6;
  if (lower.includes('//developers.') || lower.includes('//developer.')) score += 5;
  if (lower.includes('reference')) score += 4;
  if (lower.includes('overview')) score += 3;
  if ((lower.includes('example') || lower.includes('quickstart')) && kind !== 'general_api_docs') score += 4;
  if (/(?:personal-access-token|internal-connection|internal-integration)/.test(lower) && !lower.includes('oauth')) score -= 50;
  if (/(?:\/mcp\/|mcp-security)/.test(lower) && !lower.includes('oauth')) score -= 50;
  if (/\/(?:cli|admin\/list-|admin\/revoke-|custom-blocks|workers|extensions|blocks|plugins|widgets|sdk)\//.test(lower) && !lower.includes('oauth')) score -= 35;
  if (lower.endsWith('/introduction') || lower.endsWith('/api') || lower.includes('quick-start')) score -= 18;
  if (lower.includes('troubleshoot')) score -= 25;
  return score;
}

interface CandidateEntry {
  url: string;
  key: string;
  title: string;
  kind: SuggestedDocKind;
  discoveredVia: string;
  depth: number;
}

function extractCandidatesFromHtml(
  html: string,
  baseUrl: URL,
  rootDomain: string,
  discoveredVia: string,
  depth: number
): CandidateEntry[] {
  const found: CandidateEntry[] = [];
  const seen = new Set<string>();

  const pushIfValid = (raw: string, label: string) => {
    try {
      const resolved = new URL(raw, baseUrl);
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return;
      const key = canonicalUrlKey(resolved.toString());
      if (seen.has(key)) return;
      const kind = classifyCandidateKind(resolved, label, rootDomain);
      if (!kind) return;
      seen.add(key);
      found.push({
        url: resolved.toString(),
        key,
        title: label && label.length > 2 ? label.slice(0, 90) : `${resolved.hostname}${resolved.pathname}`,
        kind,
        discoveredVia,
        depth
      });
    } catch {
      // Ignore malformed URLs
    }
  };

  const anchorRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRegex.exec(html)) !== null) {
    const rawHref = m[1]?.trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('mailto:') || rawHref.startsWith('javascript:')) {
      continue;
    }
    const cleanLabel = m[2]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
    pushIfValid(rawHref, cleanLabel);
  }

  const embeddedRegex = /https:\/\/[a-z0-9.-]+\/[a-z0-9/_-]{0,120}/gi;
  let emb: RegExpExecArray | null;
  while ((emb = embeddedRegex.exec(html)) !== null) {
    const raw = emb[0].replace(/["'\\),.;]+$/, '');
    pushIfValid(raw, '');
  }

  return found;
}

async function fetchSitemapCandidates(
  sourceUrl: URL,
  rootDomain: string
): Promise<CandidateEntry[]> {
  const sitemapUrls = new Set<string>([
    `${sourceUrl.origin}/sitemap.xml`,
    `https://${rootDomain}/sitemap.xml`,
    `https://developers.${rootDomain}/sitemap.xml`,
    `https://docs.${rootDomain}/sitemap.xml`,
    `https://support.${rootDomain}/sitemap.xml`,
    `https://help.${rootDomain}/sitemap.xml`
  ]);

  const found: CandidateEntry[] = [];
  const seen = new Set<string>();

  const parseLocs = (xml: string): string[] =>
    Array.from(xml.matchAll(/<loc>\s*(https?:\/\/[^<\s]+)\s*<\/loc>/gi))
      .map((m) => m[1]?.trim() || '')
      .filter(Boolean);

  const results = await Promise.allSettled(
    Array.from(sitemapUrls).map(async (smUrl) => {
      const res = await fetchSafeWithRedirects(smUrl, 'application/xml,text/xml,*/*', PROBE_TIMEOUT_MS);
      if (!res.ok) return { smUrl, locs: [] as string[], childMaps: [] as string[] };
      const xml = await readBoundedText(res, MAX_SITEMAP_BYTES);
      const isIndex = /<sitemapindex/i.test(xml);
      if (isIndex) {
        const childMaps = parseLocs(xml)
          .filter((u) => /(doc|dev|api|guide|help|support|oauth)/i.test(u))
          .slice(0, 2);
        return { smUrl, locs: [] as string[], childMaps };
      }
      return { smUrl, locs: parseLocs(xml), childMaps: [] as string[] };
    })
  );

  const childMapQueue: string[] = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const { smUrl, locs, childMaps } = r.value;
    childMapQueue.push(...childMaps);
    const viaHost = (() => {
      try {
        return new URL(smUrl).hostname;
      } catch {
        return rootDomain;
      }
    })();

    for (const loc of locs) {
      // Only consider high-signal sitemap URLs matching OAuth / public integrations / authorization / token / approvals
      if (!/(oauth|oidc|openid|pkce|\/authentication|\/authorization|create[-_]?a[-_]?token|token[-_]?rotation|refresh[-_]?a[-_]?token|\/scopes|\/permissions|\/capabilities|production[-_]?access|public[-_]?integrations?|marketplace|app[-_]?review|security[-_]?review|admin[-_]?consent|app[-_]?registration|register[-_]?app|preparing[-_]?for[-_]?users)/i.test(loc)) {
        continue;
      }
      try {
        const parsed = new URL(loc);
        const key = canonicalUrlKey(parsed.toString());
        if (seen.has(key)) continue;
        const kind = classifyCandidateKind(parsed, '', rootDomain);
        if (!kind) continue;
        seen.add(key);
        found.push({
          url: parsed.toString(),
          key,
          title: `${parsed.hostname}${parsed.pathname}`.replace(/\/$/, ''),
          kind,
          discoveredVia: `Vendor sitemap (${viaHost}/sitemap.xml)`,
          depth: 0
        });
      } catch {
        // Ignore malformed loc
      }
    }
  }

  // Follow up to 2 child sitemaps from a sitemapindex
  if (childMapQueue.length > 0) {
    const childRes = await Promise.allSettled(
      childMapQueue.slice(0, 2).map(async (cmUrl) => {
        const res = await fetchSafeWithRedirects(cmUrl, 'application/xml,text/xml,*/*', PROBE_TIMEOUT_MS);
        if (!res.ok) return { cmUrl, locs: [] as string[] };
        const xml = await readBoundedText(res, MAX_SITEMAP_BYTES);
        return { cmUrl, locs: parseLocs(xml) };
      })
    );
    for (const cr of childRes) {
      if (cr.status !== 'fulfilled') continue;
      for (const loc of cr.value.locs) {
        if (!/(oauth|oidc|openid|pkce|\/authentication|\/authorization|create[-_]?a[-_]?token|public[-_]?integrations?|marketplace|\/scopes)/i.test(loc)) {
          continue;
        }
        try {
          const parsed = new URL(loc);
          const key = canonicalUrlKey(parsed.toString());
          if (seen.has(key)) continue;
          const kind = classifyCandidateKind(parsed, '', rootDomain);
          if (!kind) continue;
          seen.add(key);
          found.push({
            url: parsed.toString(),
            key,
            title: `${parsed.hostname}${parsed.pathname}`.replace(/\/$/, ''),
            kind,
            discoveredVia: `Vendor sitemap index`,
            depth: 0
          });
        } catch {
          // Ignore malformed loc
        }
      }
    }
  }

  return found;
}

async function fetchLlmsTxtCandidates(
  sourceUrl: URL,
  rootDomain: string
): Promise<CandidateEntry[]> {
  const llmsUrls = Array.from(
    new Set([
      `${sourceUrl.origin}/llms.txt`,
      `https://developers.${rootDomain}/llms.txt`,
      `https://docs.${rootDomain}/llms.txt`
    ])
  ).slice(0, 3);

  const found: CandidateEntry[] = [];
  const seen = new Set<string>();

  const results = await Promise.allSettled(
    llmsUrls.map(async (u) => {
      const res = await fetchSafeWithRedirects(u, 'text/plain,text/markdown,*/*', PROBE_TIMEOUT_MS);
      if (!res.ok) return { u, text: '' };
      const text = await readBoundedText(res, 220_000);
      return { u, text };
    })
  );

  for (const r of results) {
    if (r.status !== 'fulfilled' || !r.value.text) continue;
    const { u, text } = r.value;
    const hostLabel = (() => {
      try {
        return new URL(u).hostname;
      } catch {
        return rootDomain;
      }
    })();

    const mdRegex = /\[([^\]]{2,100})\]\((https?:\/\/[^)\s]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdRegex.exec(text)) !== null) {
      const label = m[1]?.trim() || '';
      const rawUrl = m[2]?.trim() || '';
      const combined = `${label} ${rawUrl}`.toLowerCase();
      if (
        !/(oauth|oidc|openid|pkce|authorization|authentication|create[-_]?a[-_]?token|token[-_]?rotation|refresh[-_]?a[-_]?token|public[-_]?integration|marketplace|app[-_]?review|security[-_]?review|production[-_]?access|admin[-_]?consent|scopes|permissions|capabilities|preparing[-_]?for[-_]?users|register[-_]?app|create[-_]?app)/i.test(
          combined
        )
      ) {
        continue;
      }
      try {
        const parsed = new URL(rawUrl);
        if (parsed.pathname.endsWith('.md')) {
          parsed.pathname = parsed.pathname.slice(0, -3) || '/';
        }
        const key = canonicalUrlKey(parsed.toString());
        if (seen.has(key)) continue;
        const kind = classifyCandidateKind(parsed, label, rootDomain);
        if (!kind) continue;
        seen.add(key);
        found.push({
          url: parsed.toString(),
          key,
          title: label.slice(0, 90),
          kind,
          discoveredVia: `Documentation index (${hostLabel}/llms.txt)`,
          depth: 0
        });
      } catch {
        // Ignore malformed URL in llms.txt
      }
    }
  }

  return found;
}

export async function discoverVendorOAuthSitemapAndLlmsDocs(
  targetUrl: string
): Promise<Array<{ title: string; url: string; kind: SuggestedDocKind; score: number; discoveredVia: string }>> {
  const safe = await validateSafePublicUrl(targetUrl);
  const rootDomain = getRootDomain(safe.hostname);
  const [smCandidates, llmsCandidates] = await Promise.all([
    fetchSitemapCandidates(safe, rootDomain),
    fetchLlmsTxtCandidates(safe, rootDomain)
  ]);

  const byKey = new Map<string, CandidateEntry>();
  for (const c of [...llmsCandidates, ...smCandidates]) {
    const prev = byKey.get(c.key);
    if (!prev || baseScoreCandidate(c.url, c.title, c.kind) > baseScoreCandidate(prev.url, prev.title, prev.kind)) {
      byKey.set(c.key, c);
    }
  }

  return Array.from(byKey.values())
    .map((c) => ({
      title: c.title,
      url: c.url,
      kind: c.kind,
      score: baseScoreCandidate(c.url, c.title, c.kind),
      discoveredVia: c.discoveredVia
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);
}

function detectTopics(text: string): string[] {
  const topics: string[] = [];
  for (const d of OAUTH_TOPIC_DETECTORS) {
    if (d.regex.test(text)) {
      topics.push(d.topic);
    }
  }
  return topics;
}

export function findMarkdownCompanionUrl(html: string, pageUrl: URL): string | null {
  const linkTags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    if (!/type=["']text\/markdown["']/i.test(tag)) continue;
    const hrefMatch = tag.match(/href=["']([^"']+)["']/i);
    if (!hrefMatch?.[1]) continue;
    try {
      const resolved = new URL(hrefMatch[1], pageUrl);
      if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
        return resolved.toString();
      }
    } catch {
      return null;
    }
  }

  const pageBasePath = pageUrl.pathname.replace(/\/+$/, '').replace(/\.md$/i, '') || '/';
  const anchorTags = html.match(/<a\b[^>]*href=["']([^"']+\.md(?:\?[^"']*)?(?:#[^"']*)?)["'][^>]*>/gi) || [];
  for (const tag of anchorTags) {
    const hrefMatch = tag.match(/href=["']([^"']+)["']/i);
    if (!hrefMatch?.[1]) continue;
    try {
      const resolved = new URL(hrefMatch[1], pageUrl);
      if (resolved.hostname !== pageUrl.hostname) continue;
      const anchorBasePath = resolved.pathname
        .replace(/\/+$/, '')
        .replace(/\/index\.md$/i, '')
        .replace(/\.md$/i, '') || '/';
      if (anchorBasePath === pageBasePath) {
        return resolved.toString();
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function inspectCandidatePage(
  entry: CandidateEntry,
  rootDomain: string
): Promise<{
  doc: SuggestedOfficialDoc;
  score: number;
  followUpLinks: CandidateEntry[];
} | null> {
  const res = await fetchSafeWithRedirects(entry.url, 'text/html,application/xhtml+xml,text/plain', PROBE_TIMEOUT_MS);
  if (!res.ok) return null;

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('markdown')) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }

  const rawHtml = await readBoundedText(res, MAX_HTML_BYTES);
  const resolvedUrl = new URL(res.url || entry.url);
  let label = entry.title;
  let inspectText = stripPageNoise(rawHtml);
  let usedMarkdownCompanion = false;

  if (contentType.includes('text/html')) {
    const docTitle = extractTagText(rawHtml, 'title');
    if (docTitle && docTitle.length <= 95) {
      if (entry.kind === 'oauth_docs' && !/oauth|auth/i.test(docTitle) && /oauth|auth/i.test(entry.title)) {
        label = `${entry.title} (${docTitle})`;
      } else {
        label = docTitle;
      }
    }

    // Generic SPA fallback: if HTML shell has minimal visible text (or advertises a markdown companion), inspect linked/sibling .md docs
    const explicitMd = entry.kind !== 'oauth_example_repo' ? findMarkdownCompanionUrl(rawHtml, resolvedUrl) : null;
    const looksLikeSpaShell =
      inspectText.length < 400 ||
      /<div[^>]+id=["'](root|app|__next|__nuxt|react-root)["'][^>]*>\s*<\/div>/i.test(rawHtml);
    if (entry.kind !== 'oauth_example_repo' && (looksLikeSpaShell || explicitMd)) {
      const fallbackMd =
        explicitMd ||
        (!resolvedUrl.pathname.endsWith('.md') && resolvedUrl.pathname.length > 1
          ? `${resolvedUrl.origin}${resolvedUrl.pathname.replace(/\/$/, '')}.md`
          : null);
      if (fallbackMd) {
        try {
          const mdRes = await fetchSafeWithRedirects(fallbackMd, 'text/markdown,text/plain', PROBE_TIMEOUT_MS);
          const mdCt = mdRes.headers.get('content-type') || '';
          if (mdRes.ok && (mdCt.includes('markdown') || mdCt.includes('text/plain') || mdCt.includes('octet-stream'))) {
            const mdText = await readBoundedText(mdRes, MAX_HTML_BYTES);
            if (mdText.trim().length > 150) {
              inspectText = mdText;
              usedMarkdownCompanion = true;
              const mdH1 = mdText.match(/^#\s+(.+)$/m)?.[1]?.trim();
              if (mdH1 && mdH1.length <= 90) {
                label = docTitle && docTitle !== mdH1 ? `${mdH1} (${docTitle})` : mdH1;
              }
            }
          } else {
            await mdRes.body?.cancel().catch(() => undefined);
          }
        } catch {
          // Ignore unavailable .md companion
        }
      }
    }
  }

  const coveredTopics = detectTopics(inspectText);
  const strongCount = STRONG_OAUTH_SIGNALS.filter((s) => s.regex.test(inspectText)).length;

  // Upgrade kind if inspected content actually confirms strong OAuth protocol docs
  let effectiveKind = entry.kind;
  if (
    effectiveKind === 'general_api_docs' &&
    strongCount >= 2 &&
    /\boauth\b/i.test(inspectText)
  ) {
    effectiveKind = 'oauth_docs';
  }

  // Extract follow-up links for bounded recursive crawl (depth 0 -> depth 1)
  const followUpLinks: CandidateEntry[] = [];
  if (entry.depth < 1) {
    followUpLinks.push(
      ...extractCandidatesFromHtml(
        rawHtml,
        resolvedUrl,
        rootDomain,
        `Linked from ${resolvedUrl.hostname}${resolvedUrl.pathname}`,
        entry.depth + 1
      )
    );
    if (usedMarkdownCompanion) {
      // Also parse standard Markdown links [label](url) inside inspected .md companion
      const mdLinkRegex = /\[([^\]]+)\]\(([^)\s]+)\)/g;
      let lm: RegExpExecArray | null;
      while ((lm = mdLinkRegex.exec(inspectText)) !== null) {
        try {
          const r = new URL(lm[2], resolvedUrl);
          const k = canonicalUrlKey(r.toString());
          const kind = classifyCandidateKind(r, lm[1], rootDomain);
          if (kind) {
            followUpLinks.push({
              url: r.toString(),
              key: k,
              title: lm[1].slice(0, 90),
              kind,
              discoveredVia: `Linked from ${resolvedUrl.hostname}${resolvedUrl.pathname}`,
              depth: entry.depth + 1
            });
          }
        } catch {
          // Ignore malformed markdown links
        }
      }
    }
  }

  let score = baseScoreCandidate(entry.url, label, effectiveKind);
  score += Math.min(strongCount * 6, 30);
  score += Math.min(coveredTopics.length * 2, 16);
  if (usedMarkdownCompanion) score += 4;

  const kindLabel = DOC_KIND_LABEL[effectiveKind];
  const inspectedNote = usedMarkdownCompanion
    ? 'markdown companion content inspected'
    : inspectText.length >= 250
      ? 'page content inspected'
      : 'limited text (possible client-rendered page)';

  const reason =
    effectiveKind === 'oauth_docs'
      ? `Dedicated OAuth documentation (${inspectedNote}; ${strongCount} protocol signal${strongCount === 1 ? '' : 's'} detected).`
      : effectiveKind === 'oauth_example_repo'
        ? `Official example repository (${inspectedNote}). Useful implementation reference, not a substitute for policy docs.`
        : effectiveKind === 'oauth_overview'
          ? `Support-center OAuth overview (${inspectedNote}). Good starting point that often links to the full OAuth API reference.`
          : `General API/developer documentation (${inspectedNote}).`;

  const unverifiedNote =
    effectiveKind === 'oauth_docs'
      ? 'URL reachability and topic scan do not verify individual claims—confirm exact endpoints, scopes, PKCE, and review timelines directly inside this page.'
      : effectiveKind === 'oauth_example_repo'
        ? 'Example code may lag behind current API requirements—verify all endpoints, scopes, and policies against official OAuth documentation.'
        : 'Confirm OAuth grant types, endpoints, redirect URI rules, scopes, and approval gates before implementing.';

  return {
    doc: {
      title: label,
      url: entry.url,
      kind: effectiveKind,
      kindLabel,
      discoveredVia: entry.discoveredVia,
      coveredTopics: coveredTopics.slice(0, 6),
      unverifiedNote,
      inspectedContent: inspectText.length >= 250,
      reason
    },
    score,
    followUpLinks
  };
}

async function discoverOfficialOAuthSources(
  sourceUrl: URL,
  sourceHtml: string,
  level: SourceRelevanceLevel,
  pageCategory: SourcePageCategory,
  strongSignalCount = 0
): Promise<SuggestedOfficialDoc[]> {
  const isDedicatedOAuthPath =
    /(?:oauth|authorize|create[-_]?a[-_]?token|public[-_]?integrations?)/i.test(sourceUrl.pathname);
  if (level === 'high' && pageCategory === 'developer_docs' && (isDedicatedOAuthPath || strongSignalCount >= 4)) {
    return [];
  }

  const rootDomain = getRootDomain(sourceUrl.hostname);
  const sourceKey = canonicalUrlKey(sourceUrl.toString());
  const pool = new Map<string, CandidateEntry>();

  const addToPool = (entry: CandidateEntry) => {
    if (entry.key === sourceKey) return;
    const existing = pool.get(entry.key);
    if (!existing) {
      pool.set(entry.key, entry);
      return;
    }
    const existingScore = baseScoreCandidate(existing.url, existing.title, existing.kind);
    const nextScore = baseScoreCandidate(entry.url, entry.title, entry.kind);
    if (nextScore > existingScore) {
      pool.set(entry.key, entry);
    }
  };

  // Phase 1: gather candidates from submitted page, vendor sitemaps, AND llms.txt in parallel
  const [pageCandidates, sitemapCandidates, llmsCandidates] = await Promise.all([
    Promise.resolve(
      extractCandidatesFromHtml(
        sourceHtml,
        sourceUrl,
        rootDomain,
        `Linked from submitted page (${sourceUrl.hostname})`,
        0
      )
    ),
    fetchSitemapCandidates(sourceUrl, rootDomain),
    fetchLlmsTxtCandidates(sourceUrl, rootDomain)
  ]);

  for (const c of pageCandidates) addToPool(c);
  for (const c of sitemapCandidates) addToPool(c);
  for (const c of llmsCandidates) addToPool(c);

  // Fallback probes only if neither page nor sitemap produced candidates
  if (pool.size === 0) {
    for (const u of [
      `https://developers.${rootDomain}`,
      `https://${rootDomain}/developers`,
      `https://docs.${rootDomain}`
    ]) {
      const k = canonicalUrlKey(u);
      if (k !== sourceKey) {
        addToPool({
          url: u,
          key: k,
          title: u.replace(/^https:\/\//, ''),
          kind: 'general_api_docs',
          discoveredVia: `Root domain portal probe (${rootDomain})`,
          depth: 0
        });
      }
    }
  }

  // Phase 2: inspect top depth-0 candidates & follow links recursively (depth 0 -> depth 1)
  const inspected = new Map<string, { doc: SuggestedOfficialDoc; score: number }>();
  const depth0Batch = Array.from(pool.values())
    .sort((a, b) => baseScoreCandidate(b.url, b.title, b.kind) - baseScoreCandidate(a.url, a.title, a.kind))
    .slice(0, MAX_DEPTH1_CRAWLS + 2);

  const depth0Results = await Promise.allSettled(
    depth0Batch.map((entry) => inspectCandidatePage(entry, rootDomain))
  );

  const newDepth1: CandidateEntry[] = [];
  for (const res of depth0Results) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const key = canonicalUrlKey(res.value.doc.url);
    inspected.set(key, { doc: res.value.doc, score: res.value.score });
    for (const follow of res.value.followUpLinks) {
      if (!inspected.has(follow.key) && follow.key !== sourceKey) {
        addToPool(follow);
        newDepth1.push(follow);
      }
    }
  }

  // Phase 3: inspect highest-value newly discovered depth-1 links (e.g. oauth-reference, example repo)
  const remainingSlots = Math.max(0, MAX_INSPECT_PAGES - inspected.size);
  const depth1ToInspect = Array.from(
    new Map(
      newDepth1
        .filter((e) => !inspected.has(e.key) && e.key !== sourceKey)
        .map((e) => [e.key, e])
    ).values()
  )
    .sort((a, b) => baseScoreCandidate(b.url, b.title, b.kind) - baseScoreCandidate(a.url, a.title, a.kind))
    .slice(0, Math.min(remainingSlots + 2, 4));

  if (depth1ToInspect.length > 0) {
    const depth1Results = await Promise.allSettled(
      depth1ToInspect.map((entry) => inspectCandidatePage(entry, rootDomain))
    );
    for (const res of depth1Results) {
      if (res.status !== 'fulfilled' || !res.value) continue;
      const key = canonicalUrlKey(res.value.doc.url);
      if (!inspected.has(key)) {
        inspected.set(key, { doc: res.value.doc, score: res.value.score });
      }
    }
  }

  // Sort strictly by final inspected score (OAuth-specific docs always float to the top)
  const sorted = Array.from(inspected.values())
    .sort((a, b) => b.score - a.score)
    .map((item) => item.doc);

  // Deduplicate final list by canonical URL key
  const finalSeen = new Set<string>();
  const finalDocs: SuggestedOfficialDoc[] = [];
  for (const doc of sorted) {
    const k = canonicalUrlKey(doc.url);
    if (finalSeen.has(k)) continue;
    finalSeen.add(k);
    finalDocs.push(doc);
    if (finalDocs.length >= 6) break;
  }

  return finalDocs;
}

async function assessSourceRelevance(
  sourceUrl: URL,
  html: string
): Promise<SourceRelevanceAssessment> {
  const pageTitle = extractTagText(html, 'title');
  const h1Text = extractTagText(html, 'h1');
  const relevantHeadings = extractRelevantHeadings(html);
  const bodyText = stripPageNoise(html);
  const headingText = `${pageTitle} ${h1Text} ${sourceUrl.pathname}`;
  const { category: pageCategory, label: categoryLabel } = classifyPageCategory(
    sourceUrl,
    pageTitle,
    h1Text
  );

  const matchedSignals: string[] = [];
  for (const sig of STRONG_OAUTH_SIGNALS) {
    if (sig.regex.test(bodyText)) {
      matchedSignals.push(sig.label);
    }
  }
  const strongSignalCount = matchedSignals.length;
  const oauthInHeadingOrPath = /\boauth\b/i.test(headingText);
  const oauthInBodyCount = (bodyText.match(/\boauth\b/gi) || []).length;

  let level: SourceRelevanceLevel;
  let label: string;
  let explanation: string;

  if (pageCategory === 'support_page') {
    if (strongSignalCount >= 3 || oauthInHeadingOrPath || relevantHeadings.length > 0) {
      level = 'medium';
      label = 'Partial OAuth relevance';
      explanation = oauthInHeadingOrPath
        ? `This is a product support/help-center overview dedicated to OAuth (${oauthInBodyCount} mentions), not a full API protocol reference. Follow the discovered OAuth-specific developer documentation or example repository below to confirm exact endpoints, scopes, and rules.`
        : `This is a general product support page that contains ${relevantHeadings.length} OAuth-related section(s), rather than an official OAuth API reference. We searched the vendor domain for dedicated OAuth documentation below.`;
    } else {
      level = 'low';
      label = 'Low source relevance';
      explanation =
        oauthInBodyCount > 0
          ? strongSignalCount > 0
            ? `This is a general product support/help-center page rather than an OAuth API reference. It mentions "OAuth" (${oauthInBodyCount}×) and references ${matchedSignals.join(', ')} in product/admin context, without dedicated OAuth sections or API flow documentation.`
            : `This is a general product support/help-center page rather than an OAuth API reference. It mentions "OAuth" (${oauthInBodyCount}×) in product context, without dedicated OAuth sections or protocol details.`
          : 'This is a general product support/help-center page rather than official developer or OAuth documentation. It does not contain OAuth sections, endpoints, or scopes.';
    }
  } else if (pageCategory === 'developer_docs') {
    if (strongSignalCount >= 2) {
      level = 'high';
      label = 'Strong OAuth relevance';
      explanation = `This official developer documentation page contains ${strongSignalCount} technical OAuth protocol signals. Still inspect and cite specific claims before marking them verified.`;
    } else {
      level = 'medium';
      label = 'Partial developer relevance';
      explanation =
        'This appears to be an official developer portal or API overview page, but it contains few OAuth protocol specifics on this URL. Navigate to the discovered OAuth-specific documentation below.';
    }
  } else if (strongSignalCount >= 2) {
    level = 'high';
    label = 'Strong OAuth relevance';
    explanation = `Page text contains ${strongSignalCount} technical OAuth protocol signals. Verify whether this is an official vendor source before relying on it.`;
  } else if (strongSignalCount === 1 || oauthInHeadingOrPath || relevantHeadings.length > 0) {
    level = 'medium';
    label = 'Partial OAuth relevance';
    explanation =
      'This page references OAuth or authentication sections, but does not contain enough protocol detail to serve as a complete OAuth reference.';
  } else {
    level = 'low';
    label = 'Low source relevance';
    explanation =
      'This page appears to be a general product, marketing, or non-technical page with no clear OAuth protocol reference details.';
  }

  const suggestedOfficialDocs = await discoverOfficialOAuthSources(
    sourceUrl,
    html,
    level,
    pageCategory,
    strongSignalCount
  );

  return {
    level,
    label,
    pageCategory,
    categoryLabel,
    pageTitle: pageTitle || undefined,
    explanation,
    matchedSignals: matchedSignals.slice(0, 6),
    relevantHeadings: relevantHeadings.length > 0 ? relevantHeadings : undefined,
    strongSignalCount,
    suggestedOfficialDocs
  };
}

export async function runLiveDiscovery(websiteUrl: string): Promise<DiscoveryResult> {
  const safeUrl = await validateSafePublicUrl(websiteUrl);
  const origin = safeUrl.origin;

  const result: DiscoveryResult = {
    checkedUrl: safeUrl.toString(),
    discoveredLinks: [],
    notes: []
  };

  const oauthWellKnown = `${origin}/.well-known/oauth-authorization-server`;
  const oidcWellKnown = `${origin}/.well-known/openid-configuration`;

  const [oauthRes, oidcRes, pageRes] = await Promise.allSettled([
    fetchSafeWithRedirects(oauthWellKnown, 'application/json'),
    fetchSafeWithRedirects(oidcWellKnown, 'application/json'),
    fetchSafeWithRedirects(safeUrl.toString(), 'text/html,application/xhtml+xml')
  ]);

  if (oauthRes.status === 'fulfilled' && oauthRes.value.ok) {
    try {
      const rawText = await readBoundedText(oauthRes.value, MAX_HTML_BYTES);
      const data = JSON.parse(rawText) as Record<string, unknown>;
      if (isSafeHttpUrlString(data.authorization_endpoint)) {
        result.wellKnownOAuthUrl = oauthWellKnown;
        result.authorizationEndpoint = data.authorization_endpoint;
      }
      if (isSafeHttpUrlString(data.token_endpoint)) {
        result.tokenEndpoint = data.token_endpoint;
      }
      if (Array.isArray(data.scopes_supported)) {
        result.scopesSupported = data.scopes_supported
          .filter((s): s is string => typeof s === 'string')
          .slice(0, 25);
      }
      result.notes.push(`Discovered RFC 8414 metadata at ${oauthWellKnown}`);
    } catch {
      result.notes.push(`Fetched ${oauthWellKnown} but response was not valid JSON.`);
    }
  }

  if (oidcRes.status === 'fulfilled' && oidcRes.value.ok) {
    try {
      const rawText = await readBoundedText(oidcRes.value, MAX_HTML_BYTES);
      const data = JSON.parse(rawText) as Record<string, unknown>;
      if (isSafeHttpUrlString(data.authorization_endpoint) || isSafeHttpUrlString(data.token_endpoint)) {
        result.wellKnownOidcUrl = oidcWellKnown;
      }
      if (!result.authorizationEndpoint && isSafeHttpUrlString(data.authorization_endpoint)) {
        result.authorizationEndpoint = data.authorization_endpoint;
      }
      if (!result.tokenEndpoint && isSafeHttpUrlString(data.token_endpoint)) {
        result.tokenEndpoint = data.token_endpoint;
      }
      if (!result.scopesSupported && Array.isArray(data.scopes_supported)) {
        result.scopesSupported = data.scopes_supported
          .filter((s): s is string => typeof s === 'string')
          .slice(0, 25);
      }
      result.notes.push(`Discovered OpenID Connect metadata at ${oidcWellKnown}`);
    } catch {
      result.notes.push(`Fetched ${oidcWellKnown} but response was not valid JSON.`);
    }
  }

  if (pageRes.status === 'fulfilled' && pageRes.value.ok) {
    result.pageRetrieved = true;
    result.retrievedStatus = pageRes.value.status;
    let finalUrl = safeUrl;
    if (pageRes.value.url) {
      try {
        finalUrl = new URL(pageRes.value.url);
      } catch {
        finalUrl = safeUrl;
      }
    }
    const redirected = finalUrl.toString() !== safeUrl.toString();
    if (redirected) {
      result.checkedUrl = finalUrl.toString();
      result.notes.push(`Requested URL ${safeUrl.toString()} redirected to ${finalUrl.toString()}.`);
    }
    const contentType = pageRes.value.headers.get('content-type') || '';
    if (contentType.includes('text/html')) {
      const html = await readBoundedText(pageRes.value, MAX_HTML_BYTES);
      const [links, relevance] = await Promise.all([
        Promise.resolve(extractOAuthDocLinks(html, finalUrl)),
        assessSourceRelevance(finalUrl, html)
      ]);
      result.discoveredLinks = links;
      result.sourceRelevance = relevance;
      if (relevance.level === 'low') {
        result.notes.push(
          `Low source relevance: classified as "${relevance.categoryLabel}" rather than an official OAuth API reference.`
        );
      }
      if (relevance.suggestedOfficialDocs.length > 0) {
        result.notes.push(
          `Discovered and inspected ${relevance.suggestedOfficialDocs.length} candidate documentation resource(s) via domain sitemap and bounded recursive link traversal (no OAuth claims auto-verified).`
        );
      }
      if (links.length > 0) {
        result.notes.push(
          `Retrieved page (HTTP ${pageRes.value.status}) and extracted ${links.length} potentially relevant link(s) from ${finalUrl.hostname}. Link contents were not verified as documented facts.`
        );
      } else {
        result.notes.push(
          `Retrieved ${finalUrl.toString()} (HTTP ${pageRes.value.status}), but no direct OAuth/developer links were found in page markup.`
        );
      }
    } else {
      result.notes.push(
        `Retrieved ${finalUrl.toString()} (HTTP ${pageRes.value.status}), though the response was not HTML so links were not extracted.`
      );
    }
  } else if (pageRes.status === 'fulfilled') {
    result.pageRetrieved = false;
    result.retrievedStatus = pageRes.value.status;
    result.notes.push(`Received HTTP ${pageRes.value.status} from ${safeUrl.toString()}; page content could not be retrieved for link extraction.`);
  } else if (pageRes.status === 'rejected') {
    result.pageRetrieved = false;
    result.notes.push(`Could not reach ${safeUrl.toString()} safely within timeout.`);
  }

  if (
    !result.wellKnownOAuthUrl &&
    !result.wellKnownOidcUrl &&
    result.discoveredLinks.length === 0 &&
    result.notes.length === 0
  ) {
    result.notes.push(`No public .well-known OAuth metadata or developer links were found at ${origin}.`);
  }

  return result;
}
