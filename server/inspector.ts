import type {
  DocumentedNavigationLink,
  ExtractedOAuthFact,
  InspectionCategory,
  UrlInspectionResult
} from '../shared/types.ts';
import {
  extractTagText,
  fetchSafeWithRedirects,
  findMarkdownCompanionUrl,
  readBoundedText,
  stripPageNoise,
  validateSafePublicUrl
} from './discovery.ts';
import { normalizeSourceUrl, tryNormalizeSourceUrl } from '../shared/url.ts';

const MAX_INSPECT_BYTES = 850_000;
const INSPECT_TIMEOUT_MS = 8500;

const ALL_CATEGORIES: InspectionCategory[] = [
  'grant_type',
  'endpoints',
  'pkce',
  'redirect_uri',
  'scopes',
  'verification_review',
  'token_lifecycle'
];

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&#x26;/gi, '&')
    .replace(/&#38;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x2F;/gi, '/')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–');
}

function cleanSnippet(raw: string, maxLen = 260): string {
  const normalized = decodeHtmlEntities(raw)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*]+/g, '')
    .replace(/^\|+\s*|\s*\|+$/g, '')
    .replace(/\s*\|\s*/g, ' — ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractReadableLines(raw: string, isHtml: boolean): string[] {
  let working = raw;
  if (isHtml) {
    working = working
      .replace(/<script[\s\S]*?<\/script>/gi, '\n')
      .replace(/<script[\s\S]*$/i, '\n')
      .replace(/<style[\s\S]*?<\/style>/gi, '\n')
      .replace(/<style[\s\S]*$/i, '\n')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '\n')
      .replace(/<svg[\s\S]*?<\/svg>/gi, '\n')
      .replace(/<!--[\s\S]*?-->/g, '\n')
      .replace(/<\/?(p|div|li|tr|h[1-6]|pre|br|section|article|td|th)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    working = decodeHtmlEntities(working);
  }
  return working
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+([.,;:!?])/g, '$1').replace(/\s+/g, ' ').trim())
    .filter((line) => line.length >= 4 && !/^\$R[A-Z]?=/.test(line) && !line.startsWith('(function'));
}

function findMatchingLine(lines: string[], regex: RegExp, minLen = 12): string | null {
  for (const line of lines) {
    if (line.length < minLen || line.length > 600) continue;
    if (/^[-*]\s*\[[^\]]+\]\(#?[^)]+\)$/.test(line)) continue;
    if (regex.test(line)) {
      return cleanSnippet(line);
    }
  }
  return null;
}

function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return `${seconds}s`;
  if (seconds % 86400 === 0 || (seconds >= 86399 && seconds % 86400 === 86399)) {
    const days = Math.round(seconds / 86400);
    return `${seconds.toLocaleString()}s (~${days} day${days === 1 ? '' : 's'})`;
  }
  if (seconds % 3600 === 0 || (seconds >= 3599 && seconds % 3600 === 3599)) {
    const hours = Math.round(seconds / 3600);
    return `${seconds.toLocaleString()}s (~${hours} hour${hours === 1 ? '' : 's'})`;
  }
  if (seconds % 60 === 0) {
    const mins = Math.round(seconds / 60);
    return `${seconds.toLocaleString()}s (${mins} minute${mins === 1 ? '' : 's'})`;
  }
  return `${seconds.toLocaleString()} seconds`;
}

function isPlaceholderHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return (
      host === 'example.com' ||
      host.endsWith('.example.com') ||
      host.includes('your-domain') ||
      host.includes('yourdomain') ||
      host.includes('localhost') ||
      host === '127.0.0.1'
    );
  } catch {
    return true;
  }
}

const KNOWN_SCOPES_STOPWORDS = new Set([
  'http',
  'https',
  'mailto',
  'data',
  'file',
  'error',
  'error_description',
  'warning',
  'info',
  'note',
  'example',
  'default',
  'localhost',
  'content-type',
  'authorization',
  'authorization_code',
  'accept',
  'user-agent',
  'grant_type',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'code_verifier',
  'redirect_uri',
  'client_id',
  'client_secret',
  'access_token',
  'refresh_token',
  'id_token',
  'token_type',
  'expires_in',
  'refresh_expires_in',
  'scope',
  'scopes',
  'permission',
  'permissions',
  'token',
  'tokens',
  'bearer',
  'code',
  'state',
  'oauth',
  'oauth2',
  'pkce',
  's256',
  'plain',
  'url',
  'uri',
  'endpoint',
  'header',
  'status',
  'description',
  'name',
  'type',
  'value',
  'required',
  'optional',
  'none',
  'null',
  'true',
  'false',
  'string',
  'boolean',
  'number',
  'object',
  'array',
  'yes',
  'no',
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'json',
  'html',
  'markdown',
  'text',
  'api',
  'app',
  'id',
  'the',
  'and',
  'for',
  'with',
  'from',
  'this',
  'that',
  'your',
  'use',
  'can',
  'will',
  'may',
  'display',
  'width',
  'height',
  'color',
  'background',
  'border',
  'font',
  'margin',
  'padding',
  'position',
  'flex',
  'grid'
]);

const NOISE_EXT_OR_TLD_RE =
  /\.(?:com|org|net|io|dev|app|ai|co|uk|md|html|htm|json|xml|js|ts|tsx|jsx|css|png|jpg|jpeg|svg|gif|pdf|yaml|yml|txt|csv)$/i;

function isValidScopeToken(token: string, allowStandalone: boolean): boolean {
  const clean = token.trim().replace(/^[`'"]+|[`'",.;:)]+$/g, '');
  if (!clean || clean.length < 2 || clean.length > 55) return false;
  if (/\s/.test(clean) || clean.includes('://') || clean.startsWith('www.')) return false;
  if (NOISE_EXT_OR_TLD_RE.test(clean)) return false;
  if (/^urn:/i.test(clean)) return false;
  if (/^(?:https?|localhost|\d|v\d+\.)/i.test(clean)) return false;
  if (/^oauth2?\.0$/i.test(clean)) return false;
  if (/\.\d+$|:\d+$/.test(clean)) return false;
  if (KNOWN_SCOPES_STOPWORDS.has(clean.toLowerCase())) return false;
  if (
    /^(?:error_|invalid_|missing_|unsupported_|no_permission|not_found|unauthorized|forbidden|bad_request|too_many_requests|access_denied|server_error|temporarily_unavailable)/i.test(
      clean
    ) ||
    /(?:_denied|_error|_failed|_invalid|_summary)$/i.test(clean)
  ) {
    return false;
  }

  const hasColon = clean.includes(':');
  const hasDot = clean.includes('.');
  if (hasColon || hasDot) {
    if (!/^[a-z][a-z0-9_-]*(?:[:.][a-z][a-z0-9_-]*)+$/i.test(clean)) return false;
    const parts = clean.split(/[:.]/);
    if (parts.some((p) => !p || /^\d+$/.test(p))) return false;
    if (parts.every((p) => KNOWN_SCOPES_STOPWORDS.has(p.toLowerCase()))) return false;
    return true;
  }

  if (!allowStandalone) return false;
  // Require lowercase identifier syntax for standalone single-token scopes (avoids capitalized English prose words).
  return /^[a-z][a-z0-9_-]{1,28}$/.test(clean);
}

interface StructuredScopeCandidate {
  scope: string;
  snippet: string;
  evidenceKind: 'requirement' | 'example_value';
  scopeCategory: 'oauth_scope' | 'api_capability' | 'example_identifier';
}

function extractStructuredScopeCandidates(params: {
  rawText: string;
  parseIsHtml: boolean;
  lines: string[];
  looksLikeExampleResponseLine: (line: string) => boolean;
}): StructuredScopeCandidate[] {
  const { rawText, parseIsHtml, lines, looksLikeExampleResponseLine } = params;
  const results = new Map<string, StructuredScopeCandidate>();

  const registerCandidate = (
    rawToken: string,
    rawSnippet: string,
    allowStandalone: boolean,
    explicitExample = false
  ) => {
    const scope = rawToken.trim().replace(/^[`'"]+|[`'",.;:)]+$/g, '');
    if (!isValidScopeToken(scope, allowStandalone)) return;
    const snippet = cleanSnippet(rawSnippet, 240);
    if (snippet.length < 6) return;
    const escaped = scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(?<![a-z0-9._:-])${escaped}(?![a-z0-9._:-])`, 'i').test(snippet)) return;

    const inferredExample =
      explicitExample ||
      looksLikeExampleResponseLine(snippet) ||
      (/\bscope\s*=\s*/i.test(snippet) && /https?:\/\//i.test(snippet)) ||
      /\b(?:sample|example|mock|placeholder|curl)\b/i.test(snippet);
    const evidenceKind: 'requirement' | 'example_value' = inferredExample
      ? 'example_value'
      : 'requirement';

    const isCapability =
      !inferredExample &&
      (/\b(?:capabilities|capability|integration\s+settings|fine[- ]grained\s+permission|capability\s+settings)\b/i.test(
        snippet
      ) ||
        (/^[a-z][a-z0-9_-]+\.[a-z][a-z0-9_-]+\.[a-z][a-z0-9_-]+$/i.test(scope) &&
          !/^(?:openid|email|profile|offline_access)$/i.test(scope)));

    const scopeCategory: 'oauth_scope' | 'api_capability' | 'example_identifier' = inferredExample
      ? 'example_identifier'
      : isCapability
        ? 'api_capability'
        : 'oauth_scope';

    const existing = results.get(scope);
    if (!existing || (existing.evidenceKind === 'example_value' && evidenceKind === 'requirement')) {
      results.set(scope, { scope, snippet, evidenceKind, scopeCategory });
    }
  };

  const isScopeContextText = (text: string): boolean => /\b(scopes?|permissions?)\b/i.test(text);
  const isErrorOrParamHeading = (heading: string): boolean =>
    /\b(errors?|error[-_\s]?codes?|status[-_\s]?codes?|response[-_\s]?fields?|headers?|troubleshooting|rate[-_\s]?limits?)\b/i.test(
      heading
    ) && !isScopeContextText(heading);

  if (parseIsHtml) {
    const strippedHtml = rawText
      .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, '\n')
      .replace(/<!--[\s\S]*?-->/g, '\n');

    // Walk headings, tables, definition entries, list items, and paragraphs linearly so heading context stays accurate
    const blockRe = /<(h[1-4]|table|dt|li|p)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let inScopeHeading = false;
    let inErrorHeading = false;
    let bm: RegExpExecArray | null;

    // Also keep dt+dd lookup map cleanly via sequential scan
    while ((bm = blockRe.exec(strippedHtml)) !== null) {
      const tag = bm[1].toLowerCase();
      const inner = bm[2];

      if (tag.startsWith('h')) {
        const headingText = cleanSnippet(inner, 100);
        inScopeHeading = isScopeContextText(headingText);
        inErrorHeading = isErrorOrParamHeading(headingText);
        continue;
      }

      if (tag === 'table') {
        const headerTexts = Array.from(inner.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)).map((m) =>
          cleanSnippet(m[1], 80).toLowerCase()
        );
        const isScopeTable = headerTexts.some((h) => /\b(scopes?|permissions?)\b/.test(h));
        const isErrorTable =
          !isScopeTable &&
          headerTexts.some((h) =>
            /\b(errors?|error[-_\s]?code|status|header|http|response[-_\s]?field)\b/.test(h)
          );
        if (isErrorTable || (inErrorHeading && !isScopeTable)) continue;

        const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
        let rm: RegExpExecArray | null;
        while ((rm = rowRe.exec(inner)) !== null) {
          const rowHtml = rm[1];
          if (!/<td\b/i.test(rowHtml)) continue;
          const cells = Array.from(rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi));
          if (cells.length === 0) continue;
          const rowText = cells.map((c) => cleanSnippet(c[1], 140)).filter(Boolean).join(' — ');
          const allowStandalone = isScopeTable || inScopeHeading || isScopeContextText(rowText);
          const firstCellHtml = cells[0][1];
          const firstCodeTokens = Array.from(firstCellHtml.matchAll(/<code\b[^>]*>([^<]{2,60})<\/code>/gi)).map(
            (m) => decodeHtmlEntities(m[1]).trim()
          );
          if (firstCodeTokens.length > 0) {
            for (const tok of firstCodeTokens) {
              registerCandidate(tok, rowText, allowStandalone);
            }
          } else if (isScopeTable) {
            const cellTokens = cleanSnippet(firstCellHtml, 80)
              .split(/[\s,]+/)
              .map((t) => t.trim())
              .filter(Boolean);
            if (cellTokens.length >= 1 && cellTokens.length <= 3) {
              for (const tok of cellTokens) {
                registerCandidate(tok, rowText, true);
              }
            }
          }
        }
        continue;
      }

      if (inErrorHeading) continue;

      if (tag === 'dt') {
        const afterEnd = strippedHtml.slice(bm.index + bm[0].length, bm.index + bm[0].length + 600);
        const ddMatch = afterEnd.match(/^\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/i);
        const defText = ddMatch?.[1] ? cleanSnippet(ddMatch[1], 160) : '';
        const termText = cleanSnippet(inner, 80);
        const snippet = defText ? `${termText} — ${defText}` : termText;
        const allowStandalone = inScopeHeading || isScopeContextText(snippet);
        const codeTokens = Array.from(inner.matchAll(/<code\b[^>]*>([^<]{2,60})<\/code>/gi)).map((m) =>
          decodeHtmlEntities(m[1]).trim()
        );
        if (codeTokens.length > 0) {
          for (const tok of codeTokens) registerCandidate(tok, snippet, allowStandalone);
        } else if (/^[a-z][a-z0-9_.:-]{1,48}$/.test(termText)) {
          registerCandidate(termText, snippet, allowStandalone);
        }
        continue;
      }

      if (tag === 'li') {
        const liText = cleanSnippet(inner, 240);
        const allowStandalone = inScopeHeading || isScopeContextText(liText);
        const leadingCode = inner.match(/^\s*(?:<(?:strong|b)[^>]*>)?\s*<code\b[^>]*>([^<]{2,60})<\/code>/i);
        if (leadingCode?.[1]) {
          const afterCode = inner.slice(leadingCode[0].length);
          const hasDescText = cleanSnippet(afterCode, 120).length >= 3;
          if (inScopeHeading || hasDescText) {
            registerCandidate(decodeHtmlEntities(leadingCode[1]), liText, allowStandalone);
          }
        } else if (inScopeHeading) {
          const allCodes = Array.from(inner.matchAll(/<code\b[^>]*>([^<]{2,60})<\/code>/gi));
          for (const c of allCodes) {
            registerCandidate(decodeHtmlEntities(c[1]), liText, true);
          }
        }
        continue;
      }

      if (tag === 'p' && inScopeHeading) {
        const paraText = cleanSnippet(inner, 240);
        const defMatch = inner.match(/<code\b[^>]*>([^<]{2,60})<\/code>\s*(?:[:—–-]|grants|allows|gives)/gi);
        if (defMatch) {
          for (const dm of defMatch) {
            const tok = dm.match(/<code\b[^>]*>([^<]{2,60})<\/code>/i)?.[1];
            if (tok) registerCandidate(decodeHtmlEntities(tok), paraText, true);
          }
        }
      }
    }
  } else {
    // 2. Markdown / companion docs: track headings, tables, and bullet/numbered definition lists
    const rawLines = rawText.split(/\r?\n/);
    let inScopeHeading = false;
    let inErrorHeading = false;
    let inScopeTable = false;
    let inErrorTable = false;

    for (let idx = 0; idx < rawLines.length; idx++) {
      const rawLine = rawLines[idx].trim();
      if (!rawLine) {
        inScopeTable = false;
        inErrorTable = false;
        continue;
      }

      const headingMatch = rawLine.match(/^#{1,4}\s+(.+)$/);
      if (headingMatch) {
        inScopeHeading = isScopeContextText(headingMatch[1]);
        inErrorHeading = isErrorOrParamHeading(headingMatch[1]);
        inScopeTable = false;
        inErrorTable = false;
        continue;
      }

      // Markdown table row
      if (rawLine.startsWith('|') && rawLine.includes('|', 1)) {
        const cols = rawLine
          .split('|')
          .slice(1, -1)
          .map((c) => c.trim());
        if (cols.length >= 2) {
          if (cols.every((c) => /^:?-+:?$/.test(c))) continue;
          if (/^`?(?:scopes?|permissions?)`?$/i.test(cols[0])) {
            inScopeTable = true;
            inErrorTable = false;
            continue;
          }
          if (/^`?(?:errors?|error[-_\s]?codes?|status|headers?|fields?|parameters?)`?$/i.test(cols[0])) {
            inErrorTable = true;
            inScopeTable = false;
            continue;
          }
          if (inErrorTable || (inErrorHeading && !inScopeTable)) continue;

          const allowStandalone = inScopeTable || inScopeHeading || isScopeContextText(rawLine);
          const codeMatches = Array.from(cols[0].matchAll(/`([^`]{2,60})`/g)).map((m) => m[1].trim());
          if (codeMatches.length > 0) {
            for (const tok of codeMatches) {
              registerCandidate(tok, rawLine, allowStandalone);
            }
          } else if (inScopeTable || inScopeHeading) {
            const cellTokens = cols[0].split(/[\s,]+/).filter(Boolean);
            if (cellTokens.length >= 1 && cellTokens.length <= 3) {
              for (const tok of cellTokens) {
                registerCandidate(tok, rawLine, true);
              }
            }
          }
        }
        continue;
      }

      inScopeTable = false;
      inErrorTable = false;

      if (inErrorHeading) continue;

      // Markdown list/definition items: "- `read` — ...", "* **write**: ..."
      const bulletMatch = rawLine.match(
        /^(?:[-*+]|\d+\.)\s+(?:`([a-z][a-z0-9_.:-]{1,48})`|\*\*([a-z][a-z0-9_.:-]{1,48})\*\*)(?:\s*(?:[:—–-]|\(|$)|.*)/i
      );
      if (bulletMatch) {
        const tok = bulletMatch[1] || bulletMatch[2];
        if (tok) {
          const allowStandalone = inScopeHeading || isScopeContextText(rawLine);
          registerCandidate(tok, rawLine, allowStandalone);
          continue;
        }
      }

      if (inScopeHeading) {
        const plainBullet = rawLine.match(/^(?:[-*+]|\d+\.)\s+([a-z][a-z0-9_.:-]{1,48})\s*[:—–-]\s+\S+/);
        if (plainBullet?.[1]) {
          registerCandidate(plainBullet[1], rawLine, true);
          continue;
        }
        const defLine = rawLine.match(/^`([a-z][a-z0-9_.:-]{1,48})`\s*[:—–-]\s+\S+/i);
        if (defLine?.[1]) {
          registerCandidate(defLine[1], rawLine, true);
        }
      }
    }
  }

  // 3. Explicit scope= / "scope": example request or payload parameters (flagged example_value when in sample payload/URL)
  for (const line of lines) {
    if (line.length < 8 || line.length > 600) continue;
    const paramMatch =
      line.match(/[?&]scope=([^&\s"'<>]+)/i) ||
      line.match(/"scope"\s*:\s*"([^"]{2,180})"/i);
    if (paramMatch?.[1]) {
      const decoded = decodeURIComponent(paramMatch[1].replace(/\+/g, ' '));
      const tokens = decoded.split(/[\s,]+/).filter(Boolean);
      const isExample =
        looksLikeExampleResponseLine(line) ||
        /^(GET|POST)\s+|https?:\/\/[^\s]*\?/i.test(line) ||
        /\b(example|sample|curl)\b/i.test(line);
      for (const tok of tokens) {
        registerCandidate(tok, line, true, isExample);
      }
    }
  }

  // 4. Explicit delimited scope syntax (colon or dotted action suffixes) in readable lines
  //    Never scans bare standalone English words in ordinary prose!
  const delimitedScopeRegex = /\b([a-z][a-z0-9_-]{1,28}(?:[:.][a-z][a-z0-9_-]{1,28})+)\b/gi;
  for (const line of lines) {
    if (line.length < 6 || line.length > 600) continue;
    if (/^[-*]\s*\[[^\]]+\]\(#?[^)]+\)$/.test(line)) continue;
    let dm: RegExpExecArray | null;
    delimitedScopeRegex.lastIndex = 0;
    while ((dm = delimitedScopeRegex.exec(line)) !== null) {
      const tok = dm[1];
      if (!tok) continue;
      const hasActionSegment =
        /(?:^|[:.])(?:read|write|manage|create|delete|admin|view|edit|update|full|comment|all|send|history|offline_access|profile|email)$/i.test(
          tok
        ) || tok.includes(':');
      if (!hasActionSegment) continue;
      registerCandidate(tok, line, false);
    }
  }

  return Array.from(results.values()).slice(0, 24);
}

function extractFactsFromDocument(params: {
  rawText: string;
  lines: string[];
  sourceUrl: string;
  contentUrl?: string;
  sourceFormat: 'html' | 'markdown' | 'markdown_companion' | 'text';
  isHtml?: boolean;
}): ExtractedOAuthFact[] {
  const { rawText, lines, sourceUrl, contentUrl, sourceFormat, isHtml } = params;
  const fullText = lines.join('\n');
  const facts: ExtractedOAuthFact[] = [];
  let seq = 0;

  const addFact = (
    claimKey: string,
    category: InspectionCategory,
    label: string,
    value: string,
    evidenceSnippet: string,
    evidenceExplanation: string,
    extra?: Pick<ExtractedOAuthFact, 'evidenceKind' | 'scopeEvidence'>
  ) => {
    seq += 1;
    facts.push({
      id: `${claimKey}-${seq}`,
      claimKey,
      category,
      label,
      value,
      evidenceSnippet: cleanSnippet(evidenceSnippet, 280),
      evidenceExplanation,
      sourceUrl,
      contentUrl: contentUrl && contentUrl !== sourceUrl ? contentUrl : undefined,
      sourceFormat,
      status: 'fact',
      ...(extra?.evidenceKind ? { evidenceKind: extra.evidenceKind } : {}),
      ...(extra?.scopeEvidence ? { scopeEvidence: extra.scopeEvidence } : {})
    });
  };

  const looksLikeExampleResponseLine = (line: string): boolean => {
    const trimmed = line.trim();
    const hasJsonShape =
      /[{}]/.test(trimmed) ||
      /"(?:access_token|refresh_token|token_type|expires_in|refresh_expires_in|id_token)"\s*:/.test(trimmed);
    const hasExampleCue = /\b(example|sample|e\.g\.|mock|dummy|placeholder)\b/i.test(trimmed);
    const hasNormativeCue =
      /\b(expires?\s+(after|in)|valid\s+for|lifetime\s+(is|of)|duration\s+(is|of)|lasts?\s+for|must\s+(be|exchange|use)|always|default\s+(is|expiration))\b/i.test(
        trimmed
      ) && !hasJsonShape;
    if (hasNormativeCue && !hasExampleCue) return false;
    return hasJsonShape || hasExampleCue;
  };

  const findNormativeOrExampleLine = (
    normativeRegex: RegExp,
    anyRegex: RegExp
  ): { line: string; kind: 'requirement' | 'example_value' } | null => {
    for (const line of lines) {
      if (line.length < 12 || line.length > 600) continue;
      if (/^[-*]\s*\[[^\]]+\]\(#?[^)]+\)$/.test(line)) continue;
      if (normativeRegex.test(line) && !looksLikeExampleResponseLine(line)) {
        return { line: cleanSnippet(line), kind: 'requirement' };
      }
    }
    for (const line of lines) {
      if (line.length < 12 || line.length > 600) continue;
      if (/^[-*]\s*\[[^\]]+\]\(#?[^)]+\)$/.test(line)) continue;
      if (anyRegex.test(line)) {
        return {
          line: cleanSnippet(line),
          kind: looksLikeExampleResponseLine(line) ? 'example_value' : 'requirement'
        };
      }
    }
    return null;
  };

  // --- 1. OAuth 2.0 support, grant types & PKCE (strict subclaims, no inference) ---
  const authCodeLine = findMatchingLine(
    lines,
    /\bgrant_type\b[^\n]{0,60}\bauthorization_code\b|\bunsupported_grant_type\b[^\n]{0,80}\bauthorization_code\b|\bresponse_type=code\b/i
  );
  if (authCodeLine) {
    addFact(
      'auth_code_grant',
      'grant_type',
      'Authorization Code grant supported',
      'authorization_code',
      authCodeLine,
      'The quote explicitly names the authorization_code grant type (or response_type=code) as part of the token/authorization flow.'
    );
  }

  const refreshGrantLine = findMatchingLine(
    lines,
    /\bgrant_type\b[^\n]{0,80}\brefresh_token\b|\bunsupported_grant_type\b[^\n]{0,80}\brefresh_token\b|\brefresh_token\b[^\n]{0,40}\bgrant\b/i
  );
  if (refreshGrantLine) {
    addFact(
      'refresh_grant',
      'grant_type',
      'Refresh token grant supported',
      'refresh_token',
      refreshGrantLine,
      'The quote explicitly lists refresh_token as an accepted OAuth grant_type.'
    );
  }

  const pkceSupportLine = findMatchingLine(
    lines,
    /(\bcode_challenge\b[^\n]{8,}|\bcode_verifier\b[^\n]{8,}|\bpkce\b[^\n]{12,})/i
  );
  if (pkceSupportLine) {
    addFact(
      'pkce_support',
      'pkce',
      'PKCE supported / parameters documented',
      'PKCE parameters documented (no mandatory requirement inferred unless explicitly stated)',
      pkceSupportLine,
      'The quote describes PKCE parameters (code_challenge / code_verifier), confirming PKCE support without inferring whether it is mandatory.'
    );
  }

  // Strictly only mark PKCE required/optional when direct quote explicitly states it
  const pkceRequiredLine = findMatchingLine(
    lines,
    /(\bpkce\s+(is|are)\s+(required|mandatory)\b|\b(requires?|requiring|mandates?)\s+pkce\b|\bpkce\s+must\s+be\s+used\b|\b(required|mandatory)\s+pkce\b|\binvalid_grant\b[^\n]{0,80}\bS256\b\s+was\s+not\s+passed)/i
  );
  if (pkceRequiredLine) {
    addFact(
      'pkce_required',
      'pkce',
      'PKCE mandatory / required',
      'Explicitly required or enforced by the documentation',
      pkceRequiredLine,
      'The quote explicitly states that PKCE is required or that omitting the S256 challenge results in an error.'
    );
  } else {
    const pkceOptionalLine = findMatchingLine(
      lines,
      /\bpkce\b[^\n]{0,40}\b(?:is|are)\s+(?:optional|not\s+required|not\s+mandatory)\b|\b(?:optional|not\s+required)\s+pkce\b/i
    );
    if (pkceOptionalLine) {
      addFact(
        'pkce_required',
        'pkce',
        'PKCE mandatory / required',
        'PKCE is optional / not required by the documentation',
        pkceOptionalLine,
        'The quote explicitly states that PKCE is optional or not required.'
      );
    }
  }

  const pkceS256Line = findMatchingLine(
    lines,
    /(\bcode_challenge_method\b[^\n]{0,60}\bS256\b|\bS256\b[^\n]{0,60}\b(code_challenge|sha256)\b|\bsha256\b[^\n]{0,40}\bcode_verifier\b)/i
  );
  if (pkceS256Line) {
    addFact(
      'pkce_s256',
      'pkce',
      'PKCE S256 challenge method',
      'S256 (SHA-256)',
      pkceS256Line,
      'The quote explicitly specifies SHA-256 / S256 as the code_challenge method derived from code_verifier.'
    );
  }

  // --- 2. Authorization, token & revocation endpoints ---
  const urlMatches = fullText.match(/https:\/\/[a-z0-9.-]+\/[^\s"'<>`)\],;|&?]+/gi) || [];
  const authorizeEndpoints = new Set<string>();
  const tokenEndpoints = new Set<string>();
  const revokeEndpoints = new Set<string>();

  for (const raw of urlMatches) {
    const cleaned = raw.replace(/[.,:;]+$/, '');
    if (isPlaceholderHost(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (/\/oauth2?\/.*authorize\b|\/v\d+\/oauth\/authorize\b|\/authorize\b/.test(lower) && /oauth|auth/i.test(lower)) {
      authorizeEndpoints.add(cleaned);
    } else if (/\/oauth2?\/.*token\b|\/v\d+\/oauth\/token\b|\/oauth2\/v\d+\/token\b/.test(lower)) {
      if (!lower.includes('token-expiry') && !lower.includes('token-refresh')) {
        tokenEndpoints.add(cleaned);
      }
    } else if (/\/oauth2?\/.*revoke\b/.test(lower)) {
      revokeEndpoints.add(cleaned);
    }
  }

  // Also detect OpenAPI-rendered server base URL + explicit OAuth path when both appear explicitly on the page
  const openApiServerMatch = rawText.match(/servers:\s*\n\s*-\s*url:\s*(https:\/\/[a-z0-9.-]+)/i);
  if (openApiServerMatch?.[1] && !isPlaceholderHost(openApiServerMatch[1])) {
    const baseOrigin = openApiServerMatch[1].replace(/\/+$/, '');
    const oaPathRegex = /\b(?:get|post)\s+(\/(?:v\d+\/)?oauth2?\/[a-z0-9/_-]+)\b/gi;
    let om: RegExpExecArray | null;
    while ((om = oaPathRegex.exec(rawText)) !== null) {
      const epPath = om[1];
      if (!epPath) continue;
      const fullEp = `${baseOrigin}${epPath}`;
      if (/authorize/i.test(epPath)) authorizeEndpoints.add(fullEp);
      else if (/token$/i.test(epPath)) tokenEndpoints.add(fullEp);
      else if (/revoke$/i.test(epPath)) revokeEndpoints.add(fullEp);
    }
  }

  if (authorizeEndpoints.size > 0) {
    const list = Array.from(authorizeEndpoints).slice(0, 3);
    let epPathOnly = '';
    try {
      epPathOnly = new URL(list[0]).pathname;
    } catch {
      epPathOnly = list[0];
    }
    const snippet =
      findMatchingLine(lines, new RegExp(list[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')) ||
      findMatchingLine(lines, new RegExp(epPathOnly.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    if (snippet) {
      addFact(
        'authorize_endpoint',
        'endpoints',
        'Authorization endpoint URL',
        list.join(' · '),
        snippet,
        'The quote directly prints this authorization endpoint URL or path in the provider documentation.'
      );
    }
  }
  if (tokenEndpoints.size > 0) {
    const list = Array.from(tokenEndpoints).slice(0, 3);
    let epPathOnly = '';
    try {
      epPathOnly = new URL(list[0]).pathname;
    } catch {
      epPathOnly = list[0];
    }
    const snippet =
      findMatchingLine(lines, new RegExp(list[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')) ||
      findMatchingLine(lines, new RegExp(epPathOnly.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    if (snippet) {
      addFact(
        'token_endpoint',
        'endpoints',
        'Token exchange endpoint URL',
        list.join(' · '),
        snippet,
        'The quote directly prints this token exchange endpoint URL or path in the provider documentation.'
      );
    }
  }
  if (revokeEndpoints.size > 0) {
    const list = Array.from(revokeEndpoints).slice(0, 2);
    const snippet = findMatchingLine(lines, new RegExp(list[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    if (snippet) {
      addFact(
        'revoke_endpoint',
        'endpoints',
        'Token revocation endpoint URL',
        list.join(' · '),
        snippet,
        'The quote directly prints this token revocation endpoint URL in the provider documentation.'
      );
    }
  }

  // --- 3. Redirect URI rules (strict subclaims: never match glossary definitions or sample URLs!) ---
  const isProseNotRequestLine = (l: string) =>
    !/^(GET|POST|PUT|DELETE|PATCH)\s+https?:\/\//i.test(l) &&
    !/\?[^ ]*redirect_uri=/i.test(l);

  const exactMatchLine = (() => {
    for (const line of lines) {
      if (line.length < 18 || line.length > 550 || !isProseNotRequestLine(line)) continue;
      if (
        /\b(redirect_uri|redirect uri|callback url)\b/i.test(line) &&
        /\b(must\s+(exactly\s+)?match|exact(ly)?\s+match|exact\s+string\s+match|match\s+one\s+registered|match\s+a\s+registered)\b/i.test(line)
      ) {
        return cleanSnippet(line);
      }
    }
    return null;
  })();
  if (exactMatchLine) {
    addFact(
      'redirect_exact_match',
      'redirect_uri',
      'Exact match with registered URI',
      'Must match a pre-registered redirect URI verbatim',
      exactMatchLine,
      'The quote states an explicit matching requirement against a registered redirect URI—not merely a glossary definition.'
    );
  }

  const httpsRuleLine = (() => {
    for (const line of lines) {
      if (line.length < 18 || line.length > 550 || !isProseNotRequestLine(line)) continue;
      if (
        /\b(redirect_uri|redirect uri|callback url|uri)\b/i.test(line) &&
        /\b(https\s+is\s+required|must\s+(use|be)\s+https|requires?\s+https|https\s+only|only\s+https)\b/i.test(line)
      ) {
        return cleanSnippet(line);
      }
    }
    return null;
  })();
  if (httpsRuleLine) {
    addFact(
      'redirect_https',
      'redirect_uri',
      'HTTPS required',
      'HTTPS required for redirect URIs (per quoted rule)',
      httpsRuleLine,
      'The quote explicitly mandates HTTPS for redirect URIs rather than inferring it from an example URL.'
    );
  }

  // Never treat "http://localhost:3000" in a sample query string as proof of a localhost exception!
  const localhostExceptionLine = (() => {
    for (const line of lines) {
      if (line.length < 18 || line.length > 550 || !isProseNotRequestLine(line)) continue;
      if (
        /\blocalhost\b/i.test(line) &&
        /\b(beside|besides|except|other than|allow(ed|s)?|exempt|exception|http\s+is\s+allowed|without\s+https|for\s+(local\s+)?development)\b/i.test(line) &&
        /\b(redirect|uri|https|http|callback)\b/i.test(line)
      ) {
        return cleanSnippet(line);
      }
    }
    return null;
  })();
  if (localhostExceptionLine) {
    addFact(
      'redirect_localhost',
      'redirect_uri',
      'Localhost exception',
      'Explicit localhost exception documented',
      localhostExceptionLine,
      'The quote explicitly carves out localhost as an exception to the HTTPS redirect URI rule.'
    );
  }

  const trailingSlashLine = (() => {
    for (const line of lines) {
      if (line.length < 18 || line.length > 550 || !isProseNotRequestLine(line)) continue;
      if (/\btrailing\s+slash(es)?\b/i.test(line) && /\b(redirect|uri|url|callback|match)\b/i.test(line)) {
        return cleanSnippet(line);
      }
    }
    return null;
  })();
  if (trailingSlashLine) {
    addFact(
      'redirect_trailing_slash',
      'redirect_uri',
      'Trailing-slash matching rule',
      'Explicit trailing-slash rule documented',
      trailingSlashLine,
      'The quote explicitly describes how trailing slashes are handled during redirect URI matching.'
    );
  }

  // --- 4. Scopes & least-privilege tiers ---
  const scopeFormatLine = findMatchingLine(
    lines,
    /\bscope(s)?\b.{0,90}(space[- ]delimited|space[- ]separated|comma[- ]delimited|comma[- ]separated)/i
  );
  if (scopeFormatLine) {
    const delimiter = /comma/i.test(scopeFormatLine) ? 'Comma-separated list of scopes' : 'Space-delimited list of scopes';
    addFact(
      'scope_delimiter',
      'scopes',
      'Scope parameter delimiter format',
      delimiter,
      scopeFormatLine,
      'The quote explicitly defines how multiple scopes must be separated in the scope parameter.'
    );
  }

  const structuredScopes = extractStructuredScopeCandidates({
    rawText,
    parseIsHtml: typeof isHtml === 'boolean' ? isHtml : sourceFormat === 'html',
    lines,
    looksLikeExampleResponseLine
  });

  const verifiedScopeEntries: NonNullable<ExtractedOAuthFact['scopeEvidence']> = structuredScopes.map(
    (entry) => ({
      scope: entry.scope,
      evidenceSnippet: entry.snippet,
      sourceUrl,
      ...(contentUrl && contentUrl !== sourceUrl ? { contentUrl } : {}),
      evidenceKind: entry.evidenceKind,
      scopeCategory: entry.scopeCategory
    })
  );

  if (verifiedScopeEntries.length > 0) {
    const list = verifiedScopeEntries.map((entry) => entry.scope);
    const hasOnlyExamples = verifiedScopeEntries.every((e) => e.evidenceKind === 'example_value');
    addFact(
      'scope_identifiers',
      'scopes',
      'Specific scope identifiers documented',
      list.join(', '),
      verifiedScopeEntries[0].evidenceSnippet,
      hasOnlyExamples
        ? 'Each listed scope appears in an example request or sample payload on this page. Confirm exact scope definitions and tiers in the provider scopes catalog before treating them as required.'
        : 'Every listed scope identifier has its own verbatim supporting snippet extracted from an explicit list, table, or definition on this page.',
      {
        evidenceKind: hasOnlyExamples ? 'example_value' : 'requirement',
        scopeEvidence: verifiedScopeEntries
      }
    );
  }

  const leastPrivilegeLine = findMatchingLine(
    lines,
    /\b(least[- ]privilege|narrowest\s+scope|restricted\s+scope|sensitive\s+scope|elevated\s+review|minimum\s+scope(s)?\s+(required|needed))\b/i
  );
  if (leastPrivilegeLine) {
    addFact(
      'scope_least_privilege',
      'scopes',
      'Least-privilege / elevated review scopes',
      'Explicit scope restriction or review tier documented',
      leastPrivilegeLine,
      'The quote explicitly describes least-privilege scope selection, sensitive scopes, or elevated review tiers.'
    );
  }

  // --- 5. Verification, production access, review & admin consent (strict: never invent timelines!) ---
  const productionAccessLine = findMatchingLine(
    lines,
    /\b(production\s+access|apply\s+for\s+production|move\s+to\s+production|public\s+distribution|public\s+oauth|can\s+be\s+used\s+via\s+its?\s+oauth\s+flow\s+without\s+being\s+listed|listing\s+on\s+the\s+marketplace\s+is\s+optional|installable\s+in[^\n]{0,30}any\s+workspace|install(ation)?\s+limit(s)?\s+for\s+(unverified|development|test))\b/i
  );
  if (productionAccessLine) {
    addFact(
      'production_access',
      'verification_review',
      'OAuth production access / public distribution',
      'Explicit production access or public distribution rule documented',
      productionAccessLine,
      'The quote directly describes production access, public distribution, or development-vs-production rules (distinct from marketplace listing approval and customer admin consent).'
    );
  }

  const marketplaceReviewLine = findMatchingLine(
    lines,
    /\b(marketplace\s+review|marketplace\s+listing\b[^\n]{0,60}\breview|app\s+review|security\s+review|security\s+audit|verification\s+process|submit\s+(?:your\s+)?(?:app|integration|connection|listing)\s+for\s+review)\b/i
  );
  if (marketplaceReviewLine) {
    addFact(
      'marketplace_review',
      'verification_review',
      'Marketplace / app review process',
      'Explicit app/marketplace review requirement documented',
      marketplaceReviewLine,
      'The quote explicitly states an app review, security review, or verification submission process.'
    );
  }

  const reviewTimelineLine = findMatchingLine(
    lines,
    /\b(review|verification|approval|submission|publish|listing|hear\s+back)\b[^\n]{0,70}\b(take(s)?|typically|usually|within|approximately|up to|expect)\b[^\n]{0,40}\b\d+(?:\s*[-–to]+\s*\d+)?\s*(business\s+)?(days?|weeks?|hours?|months?)\b/i
  );
  if (reviewTimelineLine) {
    addFact(
      'review_timeline',
      'verification_review',
      'Published review timeline',
      'Explicit review duration quoted from documentation',
      reviewTimelineLine,
      'The quote gives a provider-published duration for review or approval rather than an estimated range.'
    );
  }

  const adminConsentLine = findMatchingLine(
    lines,
    /\b(workspace\s+admin(istrator)?s?|organization\s+admin(istrator)?s?|enterprise\s+admin(istrator)?s?|workspace\s+owners?|admin\s+approval|admin\s+consent)\b[^\n]{0,60}\b(approv|consent|allow|enable|restrict|review|install|authoriz)\b|\b(approv|allow|enable|restrict|review|require)[^\n]{0,40}\b(admin\s+consent|admin\s+approval)\b/i
  );
  if (adminConsentLine) {
    addFact(
      'admin_consent',
      'verification_review',
      'Workspace / org admin approval',
      'Explicit admin consent or approval rule documented',
      adminConsentLine,
      'The quote explicitly mentions workspace or organization admin approval/consent rules.'
    );
  }

  // --- 6. Token lifetime & refresh behavior (strict subclaims, distinguish example response payloads!) ---
  const accessExpiryMatch = findNormativeOrExampleLine(
    /\baccess\s+tokens?\b[^\n]{0,80}\b(expir\w*|valid\s+for|lifetime|lasts?)\b[^\n]{0,40}\d+\s*(?:minutes?|hours?|days?|seconds?)/i,
    /expires_in[^\n]{0,120}(minute|hour|day|second|\d{3,})/i
  );
  if (accessExpiryMatch) {
    const accessExpiryLine = accessExpiryMatch.line;
    const isExample = accessExpiryMatch.kind === 'example_value';
    let summary = isExample
      ? 'Example response shows expires_in (not confirmed as guaranteed lifetime)'
      : 'Access token expiry explicitly documented';
    const durMatch = accessExpiryLine.match(/(\d+\s*(?:minutes?|hours?|days?|seconds?))/i);
    const secMatch = accessExpiryLine.match(/"?expires_in"?\s*[:=]\s*(\d{3,})/i);
    if (durMatch?.[1]) {
      summary = isExample
        ? `Example response shows ${durMatch[1]} (unconfirmed as guaranteed lifetime)`
        : `Access token expires in ${durMatch[1]}`;
    } else if (secMatch?.[1]) {
      const formatted = formatDurationSeconds(Number(secMatch[1]));
      summary = isExample
        ? `Example response shows expires_in: ${formatted} (unconfirmed as guaranteed lifetime)`
        : `Access token expires_in: ${formatted}`;
    }
    addFact(
      'access_token_ttl',
      'token_lifecycle',
      'Access token expiration',
      summary,
      accessExpiryLine,
      isExample
        ? 'The quote comes from an example response payload or sample snippet, not a normative lifetime guarantee. Rely on the runtime expires_in field and confirm documented policy separately.'
        : 'The quote directly states the access token lifetime or expiration duration.',
      { evidenceKind: accessExpiryMatch.kind }
    );
  }

  const refreshExpiryMatch = findNormativeOrExampleLine(
    /\brefresh\s+tokens?\b[^\n]{0,60}\b(expir\w*|valid\s+for|lifetime|lasts?)\b[^\n]{0,40}\d+\s*(?:minutes?|hours?|days?|weeks?|months?|years?)/i,
    /(refresh_expires_in|refresh\s+tokens?\s+expir\w*[^\n]{0,40}\d+\s*(?:minute|hour|day|week|month|year))/i
  );
  if (refreshExpiryMatch) {
    const refreshExpiryLine = refreshExpiryMatch.line;
    const isExample = refreshExpiryMatch.kind === 'example_value';
    const specificMatch = refreshExpiryLine.match(
      /(?:refresh_expires_in|refresh\s+tokens?\s+expir\w*)[^\d]{0,40}(\d+\s*(?:minutes?|hours?|days?|weeks?|months?|years?))/i
    );
    const durMatch = specificMatch ?? refreshExpiryLine.match(/(\d+\s*(?:minutes?|hours?|days?|weeks?|months?|years?))/i);
    const summary = durMatch?.[1]
      ? isExample
        ? `Example response shows refresh expiry ${durMatch[1]} (unconfirmed as guaranteed lifetime)`
        : `Refresh token expires in ${durMatch[1]}`
      : isExample
        ? 'Example response shows refresh_expires_in (unconfirmed as guaranteed lifetime)'
        : 'Refresh token expiry explicitly documented';
    addFact(
      'refresh_token_ttl',
      'token_lifecycle',
      'Refresh token expiration',
      summary,
      refreshExpiryLine,
      isExample
        ? 'The quote appears in an example response payload rather than a normative lifetime policy. Verify whether the refresh token TTL is fixed or varies.'
        : 'The quote directly reports the refresh token lifetime or refresh_expires_in duration.',
      { evidenceKind: refreshExpiryMatch.kind }
    );
  }

  const refreshRotationLine = findMatchingLine(
    lines,
    /(\brefresh\s+token\s+rotation\b|\breturns?\s+a\s+new\s+access\s+token\s+and\s+(a\s+)?(new\s+)?refresh\s+token\b|\bnew\s+refresh\s+token\s+(is\s+)?(issued|returned|generated)\b|\brotat(e|ed|es|ing)\s+(the\s+)?refresh\s+token)/i
  );
  if (refreshRotationLine) {
    addFact(
      'refresh_rotation',
      'token_lifecycle',
      'Successful refresh returns a new access token and refresh token',
      'Returns a new access token and a new refresh token on successful refresh',
      refreshRotationLine,
      'The quote explicitly states that each successful refresh returns both a new access token and a new refresh token.'
    );
  } else {
    const refreshReuseLine = findMatchingLine(
      lines,
      /\brefresh\s+tokens?\b[^\n]{0,60}\b(?:do\s+not\s+rotate|never\s+rotates?|are\s+reused|is\s+reused|same\s+refresh\s+token\s+(?:is\s+reused|remains\s+valid))\b/i
    );
    if (refreshReuseLine) {
      addFact(
        'refresh_rotation',
        'token_lifecycle',
        'Successful refresh returns a new access token and refresh token',
        'Refresh tokens are reused and do not rotate',
        refreshReuseLine,
        'The quote explicitly states that refresh tokens are reused rather than rotated.'
      );
    }
  }

  const oldTokensInvalidLine = findMatchingLine(
    lines,
    /\b(old\s+ones?\s+stop\s+working|previous\s+(tokens?|refresh\s+token)\s+(stop\s+working|(are|is)\s+invalidated|no\s+longer\s+work)|old\s+(tokens?|refresh\s+token)\s+(stop\s+working|(are|is)\s+invalidated|no\s+longer\s+work))/i
  );
  if (oldTokensInvalidLine) {
    addFact(
      'refresh_old_tokens_invalid',
      'token_lifecycle',
      'Previous tokens stop working after refresh',
      'Old access and refresh tokens stop working after a successful refresh',
      oldTokensInvalidLine,
      'The quote explicitly states that the old tokens stop working (or are invalidated) once refreshed.'
    );
  }

  const retryGraceLine = findMatchingLine(
    lines,
    /\bretr(y|ies)\b[^\n]{0,80}\b(most\s+recent|newest|latest)\s+refresh\s+token\b[^\n]{0,80}\bwithin\s+\d+\s*(seconds?|minutes?|hours?)\b[^\n]{0,80}\bsame\s+token\s+pair\b/i
  );
  if (retryGraceLine) {
    const windowMatch = retryGraceLine.match(/within\s+(\d+\s*(?:seconds?|minutes?|hours?))/i);
    const value = windowMatch?.[1]
      ? `Retry with the newest refresh token within ${windowMatch[1]} returns the same token pair`
      : 'Retry with the newest refresh token within the documented grace window returns the same token pair';
    addFact(
      'refresh_retry_grace_window',
      'token_lifecycle',
      'Retry with newest refresh token within grace window returns same pair',
      value,
      retryGraceLine,
      'The quote explicitly documents the retry grace window using the most recent refresh token and states the same token pair is returned.'
    );
  }

  const staleTokenFailureLine = findMatchingLine(
    lines,
    /\b(older|old|previous|stale)\s+refresh\s+token\b[^\n]{0,90}\b400\s+invalid_grant\b|\bretry\s+after\s+\d+\s*(seconds?|minutes?|hours?)[^\n]{0,60}\b400\s+invalid_grant\b/i
  );
  if (staleTokenFailureLine) {
    const windowMatch = staleTokenFailureLine.match(/after\s+(\d+\s*(?:seconds?|minutes?|hours?))/i);
    const value = windowMatch?.[1]
      ? `Older refresh tokens or retries after ${windowMatch[1]} fail with 400 invalid_grant`
      : 'Older refresh tokens or expired retries fail with 400 invalid_grant';
    addFact(
      'refresh_stale_token_failure',
      'token_lifecycle',
      'Older refresh tokens or retries past grace window fail with 400 invalid_grant',
      value,
      staleTokenFailureLine,
      'The quote explicitly states that older refresh tokens or retries past the grace window return 400 invalid_grant.'
    );
  }

  const authCodeExpiryLine = findMatchingLine(
    lines,
    /(within\s+\d+\s*(?:minute|second|hour)[^\n]{0,60}authorization|(authorization|grant)\s+code[^\n]{0,60}expir\w*[^\n]{0,40}\d+\s*(?:minute|second))/i
  );
  if (authCodeExpiryLine) {
    const durMatch = authCodeExpiryLine.match(/(\d+\s*(?:minutes?|seconds?|hours?))/i);
    const summary = durMatch?.[1]
      ? `Authorization code valid for ~${durMatch[1]}`
      : 'Authorization code expiry explicitly documented';
    addFact(
      'auth_code_ttl',
      'token_lifecycle',
      'Authorization code expiry window',
      summary,
      authCodeExpiryLine,
      'The quote explicitly states the time window in which an authorization/grant code must be exchanged.'
    );
  }

  return facts;
}

const APP_REG_LINK_RE =
  /\b(?:create|register|new|manage|configure|add)[-_ ]+(?:an?[-_ ]+)?(?:oauth2?|api)?[-_ ]*(?:app|application|integration|client)\b|\bapp[-_ ]*(?:console|registration|settings|setup)\b|\/(?:settings\/api|oauth\/applications?|developers\/apps?|apps?\/new|create-app|register-app)\b/i;

const DEV_PORTAL_LINK_RE =
  /\b(?:developer[-_ ]*(?:portal|console|dashboard|hub|center|settings|account|apps)|api[-_ ]*console|oauth[-_ ]*console|app[-_ ]*console)\b|^https?:\/\/(?:developers?|console|portal|dev)\.[^/]+\/?$/i;

function isInteractiveOrLoginGatedTarget(resolvedUrl: string): boolean {
  try {
    const u = new URL(resolvedUrl);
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

export function extractDocumentedNavigationLinks(params: {
  rawText: string;
  lines: string[];
  sourceUrl: string;
  isHtml: boolean;
}): DocumentedNavigationLink[] {
  const { rawText, lines, sourceUrl, isHtml } = params;
  let baseUrl: URL;
  try {
    baseUrl = new URL(sourceUrl);
  } catch {
    return [];
  }

  const rawLinks: Array<{ href: string; label: string }> = [];

  if (isHtml) {
    const anchorRe = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = anchorRe.exec(rawText)) !== null && rawLinks.length < 150) {
      const href = m[1]?.trim();
      const label = cleanSnippet(m[2] || '', 120);
      if (href) rawLinks.push({ href, label });
    }
  } else {
    const mdLinkRe = /\[([^\]]{2,140})\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdLinkRe.exec(rawText)) !== null && rawLinks.length < 150) {
      const label = cleanSnippet(m[1] || '', 120);
      const href = m[2]?.trim();
      if (href) rawLinks.push({ href, label });
    }
  }

  const byUrl = new Map<string, DocumentedNavigationLink>();
  for (const item of rawLinks) {
    if (
      !item.href ||
      item.href.startsWith('#') ||
      item.href.startsWith('mailto:') ||
      item.href.startsWith('javascript:')
    ) {
      continue;
    }

    let resolved: URL;
    try {
      resolved = new URL(item.href, baseUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') continue;
    if (isPlaceholderHost(resolved.toString())) continue;

    const norm = tryNormalizeSourceUrl(resolved.toString());
    if (!norm) continue;

    // Exclude images, CDN assets, downloads, and static files from registration and developer portal links
    const pathnameLower = resolved.pathname.toLowerCase();
    const hostLower = resolved.hostname.toLowerCase();
    if (
      /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|tiff|pdf|zip|tar|gz|mp4|webm|mp3|wav|ogg|css|js|map|woff2?|ttf|eot)(?:[?#]|$)/i.test(
        pathnameLower
      )
    ) {
      continue;
    }
    if (/^(?:cdn|assets?|static|images?|img|media|files?|download|downloads?)\./i.test(hostLower)) {
      continue;
    }
    if (/\/(?:images?|assets?|static|media|dist|bundles?|fonts?)\//i.test(pathnameLower)) {
      continue;
    }

    const combined = `${item.label} ${resolved.hostname} ${resolved.pathname}`;
    const isAppReg = APP_REG_LINK_RE.test(combined);
    const isDevPortal = !isAppReg && DEV_PORTAL_LINK_RE.test(combined);
    if (!isAppReg && !isDevPortal) continue;

    const kind: DocumentedNavigationLink['kind'] = isAppReg
      ? 'app_registration'
      : 'developer_portal';

    // Find a verbatim surrounding line mentioning either the URL or link label.
    const snippet =
      lines.find((line) => line.includes(norm) || line.includes(resolved.pathname)) ||
      (item.label.length >= 5
        ? lines.find((line) => line.toLowerCase().includes(item.label.toLowerCase()))
        : undefined);

    const interactive = isInteractiveOrLoginGatedTarget(norm);
    const note = interactive
      ? 'Documented navigation link — destination is an interactive portal or console that may require login or browser JavaScript rendering; not treated as a failed documentation source.'
      : 'Documented navigation link extracted verbatim from official documentation.';

    const prev = byUrl.get(norm);
    if (!prev || (prev.kind === 'developer_portal' && kind === 'app_registration')) {
      byUrl.set(norm, {
        label: item.label || (kind === 'app_registration' ? 'App registration link' : 'Developer portal'),
        url: norm,
        kind,
        status: 'documented_navigation_link',
        note,
        sourceUrl,
        ...(snippet ? { evidenceSnippet: cleanSnippet(snippet, 260) } : {})
      });
    }
  }

  return Array.from(byUrl.values()).slice(0, 12);
}

export interface InspectionDependencies {
  fetcher?: typeof fetchSafeWithRedirects;
  urlValidator?: typeof validateSafePublicUrl;
  now?: () => Date;
  requestId?: string;
}

export async function runInspectionWithFetcher(
  appName: string,
  targetUrl: string,
  deps: InspectionDependencies = {}
): Promise<UrlInspectionResult> {
  const fetcher = deps.fetcher ?? fetchSafeWithRedirects;
  const urlValidator = deps.urlValidator ?? validateSafePublicUrl;
  const now = deps.now ?? (() => new Date());
  const requestedAt = now().toISOString();
  const requestId = deps.requestId;

  const cleanName = appName.trim();
  const safeUrl = await urlValidator(targetUrl);
  const requestedUrl = normalizeSourceUrl(safeUrl.toString());
  const fetchedUrl = requestedUrl;

  let res: Response;
  try {
    res = await fetcher(
      fetchedUrl,
      'text/html,text/markdown,text/plain,application/xhtml+xml',
      INSPECT_TIMEOUT_MS
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network request failed.';
    if (/abort/i.test(msg)) {
      throw new Error(`Timed out after ${INSPECT_TIMEOUT_MS / 1000}s while retrieving ${safeUrl.hostname}. The server did not respond in time.`);
    }
    throw new Error(`Could not retrieve ${safeUrl.hostname}: ${msg}`);
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(
      `The documentation server responded with HTTP ${res.status} (${res.statusText || 'Error'}) for ${requestedUrl}. Confirm the URL is publicly accessible.`
    );
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (
    !contentType.includes('text/html') &&
    !contentType.includes('text/plain') &&
    !contentType.includes('markdown') &&
    !contentType.includes('xhtml')
  ) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(
      `Unsupported content type (${contentType || 'unknown'}). Only HTML, Markdown, and plain-text documentation pages can be parsed.`
    );
  }

  const rawBody = await readBoundedText(res, MAX_INSPECT_BYTES);
  const rawResponseUrl = res.url || fetchedUrl;
  const resolvedUrl = new URL(rawResponseUrl);
  const retrievedUrl = normalizeSourceUrl(resolvedUrl.toString());
  let pageTitle = '';
  let parseText = rawBody;
  let parseIsHtml = contentType.includes('text/html') || contentType.includes('xhtml');
  let sourceFormat: UrlInspectionResult['sourceFormat'] = parseIsHtml
    ? 'html'
    : contentType.includes('markdown') || resolvedUrl.pathname.endsWith('.md')
      ? 'markdown'
      : 'text';
  let contentUrl: string | undefined;
  const notes: string[] = [];

  if (retrievedUrl !== requestedUrl) {
    notes.push(`Requested URL redirected to ${retrievedUrl}.`);
  }

  if (parseIsHtml) {
    pageTitle = extractTagText(rawBody, 'title');
    const visibleText = stripPageNoise(rawBody);
    const explicitMd = findMarkdownCompanionUrl(rawBody, resolvedUrl);
    const looksLikeSpaShell =
      visibleText.length < 400 ||
      /<div[^>]+id=["'](root|app|__next|__nuxt|react-root)["'][^>]*>\s*<\/div>/i.test(rawBody);

    if (looksLikeSpaShell || explicitMd) {
      const candidateMd =
        explicitMd ||
        (!resolvedUrl.pathname.endsWith('.md') && resolvedUrl.pathname.length > 1
          ? `${resolvedUrl.origin}${resolvedUrl.pathname.replace(/\/$/, '')}.md`
          : null);
      if (candidateMd) {
        try {
          const mdRes = await fetcher(
            candidateMd,
            'text/markdown,text/plain',
            INSPECT_TIMEOUT_MS
          );
          const mdCt = (mdRes.headers.get('content-type') || '').toLowerCase();
          if (
            mdRes.ok &&
            (mdCt.includes('markdown') || mdCt.includes('text/plain') || mdCt.includes('octet-stream'))
          ) {
            const mdText = await readBoundedText(mdRes, MAX_INSPECT_BYTES);
            if (mdText.trim().length > 150) {
              const actualMdUrl = normalizeSourceUrl(mdRes.url || candidateMd);
              parseText = mdText;
              parseIsHtml = false;
              sourceFormat = 'markdown_companion';
              contentUrl = actualMdUrl;
              const mdH1 = mdText.match(/^#\s+(.+)$/m)?.[1]?.trim();
              if (mdH1 && (!pageTitle || mdH1.length <= 90)) {
                pageTitle = pageTitle && pageTitle !== mdH1 ? `${mdH1} (${pageTitle})` : mdH1;
              }
              notes.push(
                `The HTML page was client-rendered, so OAuth Compass parsed its official Markdown companion at ${actualMdUrl}.`
              );
            }
          } else {
            await mdRes.body?.cancel().catch(() => undefined);
          }
        } catch {
          // Fall back to parsing original HTML
        }
      }
    }
  }

  const lines = extractReadableLines(parseText, parseIsHtml);
  const charactersParsed = lines.join('\n').length;

  if (charactersParsed < 80) {
    throw new Error(
      `Retrieved ${retrievedUrl} (HTTP ${res.status}), but the page contained very little readable text (${charactersParsed} characters)—it may be client-rendered JavaScript without a readable HTML or Markdown version.`
    );
  }

  const facts = extractFactsFromDocument({
    rawText: parseText,
    lines,
    sourceUrl: retrievedUrl,
    contentUrl,
    sourceFormat,
    isHtml: parseIsHtml
  });

  const documentedNavigationLinks = extractDocumentedNavigationLinks({
    rawText: parseText,
    lines,
    sourceUrl: retrievedUrl,
    isHtml: parseIsHtml
  });

  const coveredCategories = new Set<InspectionCategory>(facts.map((f) => f.category));
  const missingCategories = ALL_CATEGORIES.filter((c) => !coveredCategories.has(c));

  if (facts.length === 0) {
    notes.push(
      `Parsed ${charactersParsed.toLocaleString()} characters from this page, but found no direct quotations proving specific OAuth requirements.`
    );
  } else {
    notes.push(
      `Extracted ${facts.length} directly quoted claim${facts.length === 1 ? '' : 's'} for ${cleanName}. Glossary definitions and implied rules were intentionally excluded.`
    );
  }

  if (missingCategories.length > 0 && facts.length > 0) {
    notes.push(
      'Any subclaims not explicitly quoted on this page remain Unverified—checklist items with partial support show Partially Documented.'
    );
  }

  const respondedAt = now().toISOString();

  return {
    appName: cleanName,
    ...(requestId ? { requestId } : {}),
    requestedUrl,
    fetchedUrl,
    responseUrl: retrievedUrl,
    requestedAt,
    respondedAt,
    inspectedUrl: retrievedUrl,
    contentUrl,
    sourceFormat,
    pageTitle: pageTitle || undefined,
    httpStatus: res.status,
    inspectedAt: respondedAt,
    charactersParsed,
    facts,
    ...(documentedNavigationLinks.length > 0 ? { documentedNavigationLinks } : {}),
    missingCategories,
    summary:
      facts.length > 0
        ? `Parsed ${charactersParsed.toLocaleString()} characters and verified ${facts.length} individual claim${facts.length === 1 ? '' : 's'} with direct quotations for ${cleanName}.`
        : `Parsed ${charactersParsed.toLocaleString()} characters from this page, with no directly supported OAuth claims found.`,
    notes
  };
}

export async function inspectDocumentationUrl(
  appName: string,
  targetUrl: string,
  requestId?: string
): Promise<UrlInspectionResult> {
  return runInspectionWithFetcher(appName, targetUrl, requestId ? { requestId } : {});
}
