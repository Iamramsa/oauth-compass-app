import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runInspectionWithFetcher } from '../server/inspector.ts';
import {
  computeChecklistSummary,
  mergeInspectionsIntoResearchPending
} from '../shared/checklist.ts';
import type { ResearchPendingGuide, UrlInspectionResult } from '../shared/types.ts';
import {
  getInspectionForUrl,
  normalizeInspectionsMap,
  tryNormalizeSourceUrl
} from '../shared/url.ts';
import { InspectionOutcomePanel } from '../src/components/InspectionOutcomePanel.tsx';

function makeResponse(
  url: string,
  body: string,
  contentType: string,
  status = 200,
  statusText = 'OK'
): Response {
  const res = new Response(body, {
    status,
    statusText,
    headers: { 'content-type': contentType }
  });
  Object.defineProperty(res, 'url', { value: url, configurable: true });
  return res;
}

const fakePublicUrlValidator = async (raw: string): Promise<URL> => new URL(raw);

function buildMockFetcher(routes: Record<string, () => Promise<Response> | Response>) {
  return async (targetUrl: string): Promise<Response> => {
    const handler = routes[targetUrl];
    if (!handler) {
      return makeResponse(targetUrl, 'Not Found', 'text/plain', 404, 'Not Found');
    }
    return await handler();
  };
}

function buildClaimSourceMap(pending: ResearchPendingGuide): Record<string, string> {
  const map: Record<string, string> = {};
  for (const item of pending.itemsToVerify) {
    for (const claim of item.claims || []) {
      if (claim.status === 'fact' && claim.evidenceQuote?.trim() && claim.sourceUrl) {
        const norm = tryNormalizeSourceUrl(claim.sourceUrl);
        if (norm) map[claim.key] = norm;
      }
    }
  }
  return map;
}

async function runTests() {
  let tick = 0;
  const fixedClock = () => new Date(Date.UTC(2026, 11, 25, 8, 30, tick++));

  const url1Requested = 'https://docs.example-provider.test/v1/oauth-guide';
  const url1Retrieved = 'https://docs.example-provider.test/v2/oauth-guide';
  const url2Requested = 'https://docs.example-provider.test/v2/tokens';
  const url2CompanionCandidate = 'https://docs.example-provider.test/v2/tokens.md';
  const url2CompanionFinal = 'https://docs.example-provider.test/v2/tokens-latest.md';
  const url3Requested = 'https://docs.example-provider.test/v2/overview';
  const url4Failed = 'https://docs.example-provider.test/v2/missing';

  const fetcher = buildMockFetcher({
    [url1Requested]: () =>
      makeResponse(
        url1Retrieved,
        `<!doctype html><html><head><title>OAuth 2.0 Reference</title></head><body>
          <main>
            <h1>OAuth 2.0 Reference</h1>
            <p>Our platform uses OAuth 2.0 with grant_type=authorization_code to exchange codes.</p>
            <p>Authorization endpoint: https://auth.example-provider.test/oauth2/authorize</p>
            <p>All OAuth callback URLs must use https and require an exact match with the registered redirect URI.</p>
          </main>
        </body></html>`,
        'text/html; charset=utf-8'
      ),
    [url2Requested]: () =>
      makeResponse(
        url2Requested,
        `<!doctype html><html><head><title>Token Reference</title></head><body><div id="root"></div></body></html>`,
        'text/html; charset=utf-8'
      ),
    [url2CompanionCandidate]: () =>
      makeResponse(
        url2CompanionFinal,
        `# Token Reference

Authorization endpoint: https://auth.example-provider.test/oauth2/authorize

Token endpoint: https://auth.example-provider.test/oauth2/token

Access tokens expire after 1 hour and should be renewed using the refresh_token grant before expiration.
`,
        'text/markdown; charset=utf-8'
      ),
    [url3Requested]: () =>
      makeResponse(
        url3Requested,
        `<!doctype html><html><head><title>Developer Portal Overview</title></head><body>
          <main>
            <h1>Welcome to Example Provider</h1>
            <p>Build integrations with our developer APIs, webhooks, and SDK packages for Node.js, Python, and Go. Browse tutorials and changelog notes to stay up to date.</p>
          </main>
        </body></html>`,
        'text/html; charset=utf-8'
      ),
    [url4Failed]: () =>
      makeResponse(url4Failed, 'Missing page', 'text/plain', 404, 'Not Found')
  });

  const inspectionsByUrl: Record<string, UrlInspectionResult> = {};
  const inspectionErrorsByUrl: Record<string, string> = {};
  let pending: ResearchPendingGuide | null = null;

  // --- Test 1: Sequential inspection #1 (with HTTP redirect) ---
  const res1 = await runInspectionWithFetcher('Example Provider', url1Requested, {
    fetcher,
    urlValidator: fakePublicUrlValidator,
    now: fixedClock
  });
  assert.equal(res1.requestedUrl, url1Requested, 'requestedUrl must preserve original input');
  assert.equal(res1.inspectedUrl, url1Retrieved, 'inspectedUrl must reflect final redirected URL');
  assert.equal(res1.contentUrl, undefined, 'primary HTML page should have no companion URL');
  assert.ok(res1.inspectedAt, 'inspectedAt timestamp must be populated');
  assert.ok(res1.facts.length >= 2, `expected >= 2 facts from URL 1, got ${res1.facts.length}`);
  assert.ok(
    res1.notes.some((n) => n.includes('redirected')),
    'notes should disclose redirect'
  );

  inspectionsByUrl[res1.inspectedUrl] = res1;
  pending = mergeInspectionsIntoResearchPending({
    appName: 'Example Provider',
    existing: pending,
    discovery: null,
    inspectionsByUrl,
    inspectedUrl: res1.inspectedUrl
  });
  const summaryAfter1 = computeChecklistSummary(pending.itemsToVerify);
  assert.ok(summaryAfter1.verifiedClaims >= 2, 'checklist must verify claims immediately after URL 1');

  // Lookup by either requestedUrl (pre-redirect) or inspectedUrl (post-redirect) must find the exact same record
  assert.equal(getInspectionForUrl(inspectionsByUrl, url1Requested)?.inspectedUrl, url1Retrieved);
  assert.equal(getInspectionForUrl(inspectionsByUrl, url1Retrieved)?.requestedUrl, url1Requested);
  assert.equal(getInspectionForUrl(inspectionsByUrl, 'https://docs.example-provider.test/other'), null);

  // --- Test 2: Sequential inspection #2 (SPA shell -> redirected Markdown companion + duplicate claim) ---
  const res2 = await runInspectionWithFetcher('Example Provider', url2Requested, {
    fetcher,
    urlValidator: fakePublicUrlValidator,
    now: fixedClock
  });
  assert.equal(res2.requestedUrl, url2Requested);
  assert.equal(res2.inspectedUrl, url2Requested);
  assert.equal(res2.sourceFormat, 'markdown_companion');
  assert.equal(res2.contentUrl, url2CompanionFinal, 'companion URL must record actual final redirected URL');
  assert.ok(
    res2.facts.some((f) => f.claimKey === 'authorize_endpoint'),
    'URL 2 should extract duplicate authorize_endpoint claim'
  );
  assert.ok(
    res2.facts.some((f) => f.claimKey === 'token_endpoint'),
    'URL 2 should extract new token_endpoint claim'
  );

  const countBefore2 = summaryAfter1.verifiedClaims;
  const authEndpointBefore2 = pending.itemsToVerify
    .flatMap((i) => i.claims || [])
    .find((c) => c.key === 'authorize_endpoint');

  inspectionsByUrl[res2.inspectedUrl] = res2;
  pending = mergeInspectionsIntoResearchPending({
    appName: 'Example Provider',
    existing: pending,
    discovery: null,
    inspectionsByUrl,
    inspectedUrl: res2.inspectedUrl
  });
  const summaryAfter2 = computeChecklistSummary(pending.itemsToVerify);
  const authEndpointAfter2 = pending.itemsToVerify
    .flatMap((i) => i.claims || [])
    .find((c) => c.key === 'authorize_endpoint');

  assert.equal(
    authEndpointAfter2?.sourceUrl,
    authEndpointBefore2?.sourceUrl,
    'previously verified claim source must be preserved on duplicate claim'
  );
  assert.ok(
    summaryAfter2.verifiedClaims > countBefore2,
    'cumulative checklist must increase with new unique claims'
  );
  assert.equal(
    summaryAfter2.verifiedClaims + summaryAfter2.unverifiedClaims,
    summaryAfter2.totalClaims,
    'verified + unverified claims must equal totalClaims (no double counting)'
  );
  assert.equal(
    summaryAfter2.totalClaims,
    summaryAfter1.totalClaims,
    'total checklist claims must stay identical (no duplicate rows added)'
  );

  // Verify SSR of URL 2 explicitly reports duplicate claim not double-counted + companion URL
  const claimSources = buildClaimSourceMap(pending);
  const htmlTab2 = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'Example Provider',
      activeUrl: res2.inspectedUrl,
      inspectingUrl: null,
      inspectionError: null,
      inspectionErrorsByUrl,
      inspectionsByUrl,
      checklistSummary: summaryAfter2,
      verifiedClaimSourceByKey: claimSources,
      onSelectUrl: () => undefined,
      onRetryInspect: () => undefined,
      onDismissError: () => undefined
    })
  );
  assert.ok(htmlTab2.includes('Requested URL:'), 'must display Requested URL label');
  assert.ok(htmlTab2.includes('Retrieved URL:'), 'must display Retrieved URL label');
  assert.ok(htmlTab2.includes('Parsed companion URL:'), 'must display Parsed companion URL label');
  assert.ok(htmlTab2.includes(url2CompanionFinal), 'must display actual companion URL');
  assert.ok(htmlTab2.includes('Inspection timestamp:'), 'must display Inspection timestamp label');
  assert.ok(htmlTab2.includes('not double-counted'), 'must clearly indicate duplicate claim was not double-counted');

  // --- Test 3: Sequential inspection #3 (zero verifiable claims after prior verified claims) ---
  const res3 = await runInspectionWithFetcher('Example Provider', url3Requested, {
    fetcher,
    urlValidator: fakePublicUrlValidator,
    now: fixedClock
  });
  assert.equal(res3.facts.length, 0, 'overview page should produce 0 facts');
  inspectionsByUrl[res3.inspectedUrl] = res3;
  pending = mergeInspectionsIntoResearchPending({
    appName: 'Example Provider',
    existing: pending,
    discovery: null,
    inspectionsByUrl,
    inspectedUrl: res3.inspectedUrl
  });
  const summaryAfter3 = computeChecklistSummary(pending.itemsToVerify);
  assert.equal(
    summaryAfter3.verifiedClaims,
    summaryAfter2.verifiedClaims,
    'zero-fact page must not drop previously verified claims'
  );

  const htmlTab3 = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'Example Provider',
      activeUrl: res3.inspectedUrl,
      inspectingUrl: null,
      inspectionError: null,
      inspectionErrorsByUrl,
      inspectionsByUrl,
      checklistSummary: summaryAfter3,
      verifiedClaimSourceByKey: claimSources,
      onSelectUrl: () => undefined,
      onRetryInspect: () => undefined,
      onDismissError: () => undefined
    })
  );
  assert.ok(
    htmlTab3.includes('No additional claims verified from this page.'),
    'zero-new-claims page must show exact required message when prior verified claims exist'
  );
  assert.ok(
    !htmlTab3.includes('All checklist claims remain Unverified'),
    'must NOT falsely state all checklist claims remain unverified'
  );
  assert.ok(
    htmlTab3.includes('None (parsed primary page directly)'),
    'should clearly state no companion URL when primary page was parsed directly'
  );

  // --- Test 4: Switching back to Tab 1 preserves its own independent metadata & redirect note ---
  const htmlTab1 = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'Example Provider',
      activeUrl: res1.inspectedUrl,
      inspectingUrl: null,
      inspectionError: null,
      inspectionErrorsByUrl,
      inspectionsByUrl,
      checklistSummary: summaryAfter3,
      verifiedClaimSourceByKey: claimSources,
      onSelectUrl: () => undefined,
      onRetryInspect: () => undefined,
      onDismissError: () => undefined
    })
  );
  assert.ok(htmlTab1.includes(url1Requested), 'Tab 1 must show its own requestedUrl');
  assert.ok(htmlTab1.includes(url1Retrieved), 'Tab 1 must show its own retrieved URL');
  assert.ok(htmlTab1.includes('(redirected)'), 'Tab 1 must note redirect');
  assert.ok(!htmlTab1.includes(url2CompanionFinal), 'Tab 1 must NOT bleed URL 2 companion URL');

  // --- Test 5: Failed retrieval preserves all prior URLs and checklist claims ---
  let caughtFailure = '';
  try {
    await runInspectionWithFetcher('Example Provider', url4Failed, {
      fetcher,
      urlValidator: fakePublicUrlValidator,
      now: fixedClock
    });
  } catch (err) {
    caughtFailure = err instanceof Error ? err.message : String(err);
  }
  assert.match(caughtFailure, /HTTP 404/, 'failed retrieval must throw clear HTTP 404 error');
  inspectionErrorsByUrl[url4Failed] = caughtFailure;

  const htmlTab4Error = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'Example Provider',
      activeUrl: url4Failed,
      inspectingUrl: null,
      inspectionError: null,
      inspectionErrorsByUrl,
      inspectionsByUrl,
      checklistSummary: summaryAfter3,
      verifiedClaimSourceByKey: claimSources,
      onSelectUrl: () => undefined,
      onRetryInspect: () => undefined,
      onDismissError: () => undefined
    })
  );
  assert.ok(htmlTab4Error.includes('Failed to inspect URL'), 'failed tab must render failure alert');
  assert.ok(htmlTab4Error.includes(url4Failed), 'failed tab must show exact failed URL');
  assert.ok(htmlTab4Error.includes('remain intact'), 'failed tab must reassure prior claims remain intact');
  assert.equal(Object.keys(inspectionsByUrl).length, 3, 'all 3 previously inspected URLs must stay intact');
  assert.equal(
    computeChecklistSummary(pending.itemsToVerify).verifiedClaims,
    summaryAfter3.verifiedClaims,
    'failed URL must not alter checklist verified count'
  );

  // --- Test 6: normalizeInspectionsMap preserves requestedUrl and drops malformed entries ---
  const normalizedMap = normalizeInspectionsMap({
    'https://docs.example-provider.test/stale-key': {
      ...res1,
      requestedUrl: 'https://docs.example-provider.test/v1/oauth-guide/',
      inspectedUrl: 'https://docs.example-provider.test/v2/oauth-guide/#section'
    },
    bad: { ...res1, inspectedUrl: 'javascript:alert(1)' }
  });
  assert.deepEqual(Object.keys(normalizedMap), [url1Retrieved]);
  assert.equal(normalizedMap[url1Retrieved]?.requestedUrl, url1Requested);

  // --- Test 7: Tab label disambiguation for identical leaf path segments ---
  const sameLeafA: UrlInspectionResult = {
    ...res1,
    requestedUrl: 'https://docs.example-provider.test/v1/oauth',
    inspectedUrl: 'https://docs.example-provider.test/v1/oauth'
  };
  const sameLeafB: UrlInspectionResult = {
    ...res3,
    requestedUrl: 'https://docs.example-provider.test/v2/oauth',
    inspectedUrl: 'https://docs.example-provider.test/v2/oauth'
  };
  const htmlDisambig = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'Example Provider',
      activeUrl: sameLeafA.inspectedUrl,
      inspectingUrl: null,
      inspectionError: null,
      inspectionErrorsByUrl: {},
      inspectionsByUrl: {
        [sameLeafA.inspectedUrl]: sameLeafA,
        [sameLeafB.inspectedUrl]: sameLeafB
      },
      onSelectUrl: () => undefined,
      onRetryInspect: () => undefined,
      onDismissError: () => undefined
    })
  );
  assert.ok(htmlDisambig.includes('v1/oauth'), 'identical leaf tab A should disambiguate with parent segment');
  assert.ok(htmlDisambig.includes('v2/oauth'), 'identical leaf tab B should disambiguate with parent segment');

  // --- Test 8: Stale out-of-order response sequence guard model ---
  let seq = 0;
  let selectedUrl: string | null = null;
  const applyIfCurrent = (reqSeq: number, targetUrl: string) => {
    if (reqSeq !== seq) return false;
    selectedUrl = targetUrl;
    return true;
  };
  const reqA = ++seq;
  const reqB = ++seq;
  assert.equal(applyIfCurrent(reqB, url2Requested), true);
  assert.equal(applyIfCurrent(reqA, url1Requested), false, 'stale response A must not overwrite selection B');
  assert.equal(selectedUrl, url2Requested);

  // --- Test 9: Unrelated .md anchor link inside a readable HTML page MUST NOT hijack inspection ---
  const urlWithOtherMdLink = 'https://docs.example-provider.test/v2/guide';
  const unrelatedMdUrl = 'https://docs.example-provider.test/v2/other-page.md';
  let unrelatedMdFetched = false;
  const hijackRes = await runInspectionWithFetcher('Example Provider', urlWithOtherMdLink, {
    requestId: 'req-hijack-check',
    urlValidator: fakePublicUrlValidator,
    now: fixedClock,
    fetcher: buildMockFetcher({
      [urlWithOtherMdLink]: () =>
        makeResponse(
          urlWithOtherMdLink,
          `<!doctype html><html><head><title>Readable Guide</title></head><body>
            <main>
              <h1>Readable Guide</h1>
              <p>This page explains our developer webhooks and integration lifecycle in plain HTML with enough content so it is clearly not an SPA shell.</p>
              <a href="${unrelatedMdUrl}">See other page in Markdown</a>
            </main>
          </body></html>`,
          'text/html; charset=utf-8'
        ),
      [unrelatedMdUrl]: () => {
        unrelatedMdFetched = true;
        return makeResponse(
          unrelatedMdUrl,
          `# Other Page\nToken endpoint: https://auth.example-provider.test/wrong/token`,
          'text/markdown; charset=utf-8'
        );
      }
    })
  });
  assert.equal(unrelatedMdFetched, false, 'unrelated .md anchor link must NEVER hijack page inspection');
  assert.equal(hijackRes.requestId, 'req-hijack-check');
  assert.equal(hijackRes.fetchedUrl, urlWithOtherMdLink);
  assert.equal(hijackRes.responseUrl, urlWithOtherMdLink);
  assert.equal(hijackRes.contentUrl, undefined);
  assert.equal(hijackRes.facts.length, 0);

  // --- Test 10: Multiple redirect records with same requestedUrl return the newest inspectedAt ---
  const redirectReq = 'https://docs.example-provider.test/legacy';
  const oldTarget = 'https://docs.example-provider.test/old-dest';
  const newTarget = 'https://docs.example-provider.test/new-dest';
  const redirectMap: Record<string, UrlInspectionResult> = {
    [oldTarget]: {
      ...res1,
      requestedUrl: redirectReq,
      inspectedUrl: oldTarget,
      inspectedAt: '2026-12-25T08:00:00.000Z'
    },
    [newTarget]: {
      ...res2,
      requestedUrl: redirectReq,
      inspectedUrl: newTarget,
      inspectedAt: '2026-12-25T09:00:00.000Z'
    }
  };
  assert.equal(
    getInspectionForUrl(redirectMap, redirectReq)?.inspectedUrl,
    newTarget,
    'must pick the latest redirect target when requestedUrl appears on multiple records'
  );

  // --- Test 11: Unparseable inspectionError must NOT hijack a valid active tab ---
  const htmlNoHijackError = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'Example Provider',
      activeUrl: res2.inspectedUrl,
      inspectingUrl: null,
      inspectionError: { url: 'invalid-url-string', message: 'Invalid URL' },
      inspectionErrorsByUrl,
      inspectionsByUrl,
      checklistSummary: summaryAfter3,
      verifiedClaimSourceByKey: claimSources,
      debugInfo: {
        requestId: 'insp-42-test',
        requestedUrl: res2.requestedUrl ?? res2.inspectedUrl,
        fetchedUrl: res2.fetchedUrl ?? res2.inspectedUrl,
        responseUrl: res2.responseUrl ?? res2.inspectedUrl,
        activeTabUrl: res2.inspectedUrl,
        cacheStatus: 'miss',
        requestedAt: res2.requestedAt ?? res2.inspectedAt,
        respondedAt: res2.respondedAt ?? res2.inspectedAt,
        status: 'success'
      },
      onSelectUrl: () => undefined,
      onRetryInspect: () => undefined,
      onDismissError: () => undefined
    })
  );
  assert.ok(!htmlNoHijackError.includes('Failed to inspect URL'), 'invalid error URL must not hijack active tab');
  assert.ok(
    htmlNoHijackError.includes('id="inspection-diagnostics-section"'),
    'collapsed diagnostics section must exist'
  );
  assert.ok(
    !/<details[^>]*id="inspection-diagnostics-section"[^>]*\bopen\b/.test(htmlNoHijackError),
    'diagnostics section must be collapsed (no open attribute) by default'
  );
  assert.ok(
    htmlNoHijackError.includes('id="inspection-debug-panel"'),
    'temporary debug trace must live inside the collapsed diagnostics section'
  );

  const htmlWithDebug = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'ExampleApp',
      activeUrl: res2.inspectedUrl,
      inspectingUrl: null,
      inspectionError: { url: 'invalid-url-string', message: 'Invalid URL' },
      inspectionErrorsByUrl,
      inspectionsByUrl,
      checklistSummary: summaryAfter3,
      verifiedClaimSourceByKey: claimSources,
      defaultShowDebug: true,
      debugInfo: {
        requestId: 'insp-42-test',
        requestedUrl: res2.requestedUrl ?? res2.inspectedUrl,
        fetchedUrl: res2.fetchedUrl ?? res2.inspectedUrl,
        responseUrl: res2.responseUrl ?? res2.inspectedUrl,
        activeTabUrl: res2.inspectedUrl,
        cacheStatus: 'miss',
        requestedAt: res2.requestedAt ?? res2.inspectedAt,
        respondedAt: res2.respondedAt ?? res2.inspectedAt,
        status: 'success'
      },
      onSelectUrl: () => undefined,
      onRetryInspect: () => undefined,
      onDismissError: () => undefined
    })
  );
  assert.ok(
    /<details[^>]*id="inspection-diagnostics-section"[^>]*\bopen\b/.test(htmlWithDebug),
    'diagnostics section opens when defaultShowDebug is true'
  );
  for (const label of [
    'Inspect URL Diagnostic Trace',
    'Requested URL',
    'Actual fetched URL',
    'Response URL',
    'Active inspection tab URL',
    'Request ID',
    'Cache hit or miss',
    'Request timestamp',
    'Response timestamp',
    'insp-42-test'
  ]) {
    assert.ok(htmlWithDebug.includes(label), `debug panel must display "${label}"`);
  }

  // --- Test 12: Predefined local guides untouched ---
  const guidesPath = path.resolve(process.cwd(), 'data/guides.json');
  const guides = JSON.parse(fs.readFileSync(guidesPath, 'utf8')) as Array<{ slug: string }>;
  const slugs = guides.map((g) => g.slug).sort();
  assert.deepEqual(slugs, ['google-drive', 'hubspot', 'slack']);

  console.log('PASS: All 12 provider-agnostic Inspect URL workflow regression assertions passed.');
  console.log(
    JSON.stringify(
      {
        afterUrl1: summaryAfter1,
        afterUrl2: summaryAfter2,
        afterUrl3: summaryAfter3,
        failedUrlPreservedCount: Object.keys(inspectionsByUrl).length,
        unrelatedMdFetched,
        latestRedirectWinner: newTarget,
        predefinedGuides: slugs
      },
      null,
      2
    )
  );
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
