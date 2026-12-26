import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildFallbackGuideFromInspections,
  buildStartHereForLiveGuide,
  FALLBACK_GUIDE_LABEL,
  formatEngineeringDayRange,
  formatFallbackGuideMarkdown,
  formatLiveGuideMarkdown,
  sumEffortTaskBounds
} from '../shared/fallbackGuide.ts';
import {
  CANONICAL_TOTAL_CLAIMS,
  computeChecklistSummary,
  mergeInspectionsIntoResearchPending
} from '../shared/checklist.ts';
import type {
  DiscoveryResult,
  ExtractedOAuthFact,
  LiveGeneratedGuide,
  UrlInspectionResult
} from '../shared/types.ts';
import {
  generateEvidenceBasedFallbackGuide,
  selectAdditionalOfficialDocCandidates
} from '../server/fallbackGuide.ts';
import { runInspectionWithFetcher } from '../server/inspector.ts';
import { FallbackGuideView } from '../src/components/FallbackGuideView.tsx';
import { InspectionOutcomePanel } from '../src/components/InspectionOutcomePanel.tsx';
import { LiveGeneratorView } from '../src/components/LiveGeneratorView.tsx';
import { createEmptyResearchSession } from '../src/researchSession.ts';

function makeFact(
  id: string,
  claimKey: string,
  category: ExtractedOAuthFact['category'],
  label: string,
  value: string,
  evidenceSnippet: string,
  sourceUrl: string,
  extra?: Partial<ExtractedOAuthFact>
): ExtractedOAuthFact {
  return {
    id,
    claimKey,
    category,
    label,
    value,
    evidenceSnippet,
    evidenceExplanation: `Directly quoted from ${sourceUrl}.`,
    sourceUrl,
    sourceFormat: 'html',
    status: 'fact',
    ...extra
  };
}

function makeInspection(
  url: string,
  pageTitle: string,
  facts: ExtractedOAuthFact[]
): UrlInspectionResult {
  return {
    appName: 'ExampleProvider',
    requestedUrl: url,
    fetchedUrl: url,
    responseUrl: url,
    inspectedUrl: url,
    sourceFormat: 'html',
    pageTitle,
    httpStatus: 200,
    inspectedAt: '2026-12-25T00:00:00.000Z',
    charactersParsed: 4200,
    facts,
    missingCategories: [],
    summary: `Parsed ${facts.length} fact(s).`,
    notes: []
  };
}

async function run() {
  const primaryUrl = 'https://developers.example-provider.test/oauth';
  const authUrl = 'https://developers.example-provider.test/oauth/authorize';
  const appRegUrl = 'https://developers.example-provider.test/apps/registration';
  const scopesUrl = 'https://developers.example-provider.test/oauth/scopes';
  const prodUrl = 'https://developers.example-provider.test/production-access';
  const reviewUrl = 'https://developers.example-provider.test/marketplace/security-review';
  const apiOverviewUrl = 'https://developers.example-provider.test/api-reference/overview';
  const chooserUrl = 'https://developers.example-provider.test/pre-built-components/chooser';
  const welcomeUrl = 'https://developers.example-provider.test/get-started/welcome';
  const webhookUrl = 'https://developers.example-provider.test/webhooks';
  const loginUrl = 'https://developers.example-provider.test/login';
  const offDomainUrl = 'https://third-party-blog.other.test/oauth-tutorial';
  const exampleRepoUrl = 'https://github.com/example-provider/oauth-sample';

  const discovery: DiscoveryResult = {
    checkedUrl: primaryUrl,
    pageRetrieved: true,
    retrievedStatus: 200,
    sourceRelevance: {
      level: 'high',
      label: 'High relevance',
      pageCategory: 'developer_docs',
      categoryLabel: 'Developer documentation',
      pageTitle: 'OAuth Overview',
      explanation: 'Mentions OAuth 2.0 endpoints and scopes.',
      matchedSignals: ['oauth', 'token', 'scope'],
      strongSignalCount: 3,
      suggestedOfficialDocs: [
        { title: 'Authorize Flow', url: authUrl, reason: 'OAuth flow', kind: 'oauth_docs' },
        { title: 'OAuth Scopes', url: scopesUrl, reason: 'Scopes', kind: 'oauth_docs' },
        { title: 'Example Repo', url: exampleRepoUrl, reason: 'Repo', kind: 'oauth_example_repo' }
      ]
    },
    discoveredLinks: [
      { title: 'OAuth Overview (dup)', url: `${primaryUrl}/` },
      { title: 'App Registration', url: appRegUrl },
      { title: 'Production Access & Distribution', url: prodUrl },
      { title: 'Marketplace Security Review & Timelines', url: reviewUrl },
      { title: 'API Reference Overview', url: apiOverviewUrl },
      { title: 'Chooser Component', url: chooserUrl },
      { title: 'Welcome', url: welcomeUrl },
      { title: 'Webhooks', url: webhookUrl },
      { title: 'Sign in', url: loginUrl },
      { title: 'Third-party tutorial', url: offDomainUrl }
    ],
    notes: []
  };

  // 1. Prioritize onboarding docs & deprioritize unrelated API/widget/welcome/webhook pages.
  const selected = selectAdditionalOfficialDocCandidates({
    discovery,
    primaryInspected: makeInspection(primaryUrl, 'OAuth Overview', []),
    submittedUrl: primaryUrl,
    maxAdditional: 5
  });
  assert.equal(selected.length, 5, 'must select 5 prioritized onboarding pages');
  assert.ok(selected.includes(authUrl), 'must include OAuth authorize docs');
  assert.ok(selected.includes(appRegUrl), 'must include app registration docs');
  assert.ok(selected.includes(scopesUrl), 'must include scopes docs');
  assert.ok(selected.includes(prodUrl), 'must include production access docs');
  assert.ok(selected.includes(reviewUrl), 'must include marketplace/security review docs');
  assert.ok(!selected.includes(apiOverviewUrl), 'must deprioritize API reference overview');
  assert.ok(!selected.includes(chooserUrl), 'must deprioritize pre-built UI component');
  assert.ok(!selected.includes(welcomeUrl), 'must deprioritize generic welcome page');
  assert.ok(!selected.includes(webhookUrl), 'must deprioritize unrelated webhook page');
  assert.ok(!selected.includes(loginUrl), 'must exclude login URL');
  assert.ok(!selected.includes(offDomainUrl), 'must exclude off-domain URL');
  assert.ok(!selected.includes(exampleRepoUrl), 'must exclude example repo');

  // 2. Inspector distinguishes example JSON response values from normative lifetime statements
  //    AND requires individual supporting evidence per scope identifier.
  const exampleHtml = `
    <html><head><title>Token Response Sample</title></head><body>
      <h1>OAuth 2.0</h1>
      <p>Example token response payload:</p>
      <pre>{"access_token": "abc", "token_type": "bearer", "expires_in": 3600}</pre>
      <p>Use items:read to list records in the workspace.</p>
      <p>Use items:write to update records in the workspace.</p>
    </body></html>
  `;
  const inspectedSample = await runInspectionWithFetcher('ExampleProvider', primaryUrl, {
    urlValidator: async (u) => new URL(u),
    fetcher: async (u) =>
      new Response(exampleHtml, {
        status: 200,
        headers: { 'content-type': 'text/html' }
      })
  });
  const ttlFact = inspectedSample.facts.find((f) => f.claimKey === 'access_token_ttl');
  assert.ok(ttlFact, 'must extract sample expires_in');
  assert.equal(ttlFact!.evidenceKind, 'example_value', 'JSON sample expires_in must be flagged as example_value');
  assert.match(ttlFact!.value, /Example response/i);

  const scopeFact = inspectedSample.facts.find((f) => f.claimKey === 'scope_identifiers');
  assert.ok(scopeFact?.scopeEvidence?.length === 2, 'each scope must carry its own evidence entry');
  assert.ok(scopeFact!.scopeEvidence![0].evidenceSnippet.includes('items:read'));
  assert.ok(scopeFact!.scopeEvidence![1].evidenceSnippet.includes('items:write'));

  // 3. End-to-end deterministic fallback generation with duplicate claim, legacy multi-scope guard, and 1 failing page.
  const response = await generateEvidenceBasedFallbackGuide('ExampleProvider', primaryUrl, {
    validateUrlFn: async (raw) => new URL(raw),
    discoverFn: async () => discovery,
    now: () => '2026-12-25T00:05:00.000Z',
    concurrency: 2,
    inspectFn: async (_name, url) => {
      if (url === primaryUrl) {
        return makeInspection(url, 'OAuth Overview', [
          makeFact(
            'f1',
            'auth_code_grant',
            'grant_type',
            'Authorization Code grant',
            'authorization_code',
            'Use the OAuth 2.0 authorization_code grant type.',
            url
          ),
          makeFact(
            'f2',
            'authorize_endpoint',
            'endpoints',
            'Authorization endpoint',
            'https://auth.example-provider.test/authorize',
            'Send users to https://auth.example-provider.test/authorize.',
            url
          ),
          ttlFact!
        ]);
      }
      if (url === authUrl) {
        return makeInspection(url, 'Authorize Flow', [
          makeFact(
            'f-dup',
            'authorize_endpoint',
            'endpoints',
            'Authorization endpoint',
            'https://auth.example-provider.test/authorize',
            'GET https://auth.example-provider.test/authorize initiates sign-in.',
            url
          ),
          makeFact(
            'f3',
            'token_endpoint',
            'endpoints',
            'Token endpoint',
            'https://auth.example-provider.test/token',
            'POST to https://auth.example-provider.test/token to exchange the code.',
            url
          )
        ]);
      }
      if (url === scopesUrl) {
        // Legacy fact WITHOUT scopeEvidence: only scopes literally inside evidenceSnippet may be kept!
        return makeInspection(url, 'OAuth Scopes', [
          makeFact(
            'f5',
            'scope_identifiers',
            'scopes',
            'Scopes',
            'docs:read, docs:admin',
            'Grant docs:read to read documents.',
            url
          )
        ]);
      }
      if (url === reviewUrl) {
        throw new Error('HTTP 404 Not Found');
      }
      return makeInspection(url, 'Onboarding Page', []);
    }
  });

  assert.ok(response.fallbackGuide, 'response must include fallbackGuide');
  const fg = response.fallbackGuide!;
  assert.equal(fg.label, FALLBACK_GUIDE_LABEL);
  assert.equal(fg.pagesFailed.length, 1);

  // Scope list must NOT verify docs:admin from docs:read's snippet!
  const scopeItem = fg.sections.permissions.find((i) => i.key === 'scope_identifiers');
  assert.ok(scopeItem?.scopeEvidence, 'scope item must contain per-scope evidence');
  const verifiedScopes = scopeItem!.scopeEvidence!.map((s) => s.scope);
  assert.deepEqual(verifiedScopes, ['docs:read'], 'must NOT verify docs:admin using docs:read snippet');

  // Example expires_in must be labeled example_value and MUST NOT count as a guaranteed verified fact.
  const ttlItem = fg.sections.oauthConfiguration.find((i) => i.key === 'access_token_ttl');
  assert.equal(ttlItem?.evidenceKind, 'example_value');
  assert.equal(ttlItem?.status, 'example_value');
  assert.ok(ttlItem?.nextAction, 'example-only value must include nextAction');

  // Distinct separation: OAuth production access vs Marketplace listing vs Customer admin consent.
  assert.ok(fg.sections.productionAccess.some((i) => i.key === 'production_access'));
  assert.ok(fg.sections.approvalRequirements.some((i) => i.key === 'marketplace_review'));
  assert.ok(fg.sections.approvalRequirements.some((i) => i.key === 'admin_consent'));

  // Verify inspector separates explicit production access wording from marketplace review & admin consent.
  const sepHtml = `
    <html><head><title>Distribution & Approvals</title></head><body>
      <p>Development apps are limited to 10 test accounts. Apply for production access to support public distribution.</p>
      <p>Listing in the catalog requires submitting your app for marketplace review and security review.</p>
      <p>Enterprise workspace administrators must approve installation via admin consent.</p>
    </body></html>
  `;
  const sepInsp = await runInspectionWithFetcher('ExampleProvider', prodUrl, {
    urlValidator: async (u) => new URL(u),
    fetcher: async () => new Response(sepHtml, { status: 200, headers: { 'content-type': 'text/html' } })
  });
  assert.ok(sepInsp.facts.some((f) => f.claimKey === 'production_access'));
  assert.ok(sepInsp.facts.some((f) => f.claimKey === 'marketplace_review'));
  assert.ok(sepInsp.facts.some((f) => f.claimKey === 'admin_consent'));

  // Every Unknown item provides a concrete nextAction.
  for (const section of Object.values(fg.sections)) {
    for (const item of section) {
      if (item.status === 'unverified') {
        assert.ok(item.nextAction && item.nextAction.length > 10, `Unknown item ${item.key} must include a concrete nextAction`);
      }
    }
  }

  // Task-based effort estimates separate from approval wait time.
  assert.ok(fg.sections.effortEstimates.some((i) => i.key === 'effort_task_auth_flow'));
  assert.ok(fg.sections.effortEstimates.some((i) => i.key === 'effort_task_token_lifecycle'));
  assert.ok(fg.sections.effortEstimates.some((i) => i.key === 'engineering_effort_total'));
  assert.ok(fg.sections.effortEstimates.some((i) => i.key === 'approval_timeline_estimate'));
  for (const item of fg.sections.effortEstimates) {
    assert.notEqual(item.status, 'fact', 'effort estimates must never be marked as documented facts');
  }

  // Deduplication: auth_code_grant, authorize_endpoint, token_endpoint, scope_identifiers = 4 normative unique claims (example TTL excluded!)
  assert.equal(fg.uniqueClaimsVerified, 4, 'example-only TTL must not inflate normative verified claim count');

  // 4. Markdown exports cover both fallback guides and live generated guides.
  const md = formatFallbackGuideMarkdown(fg);
  for (const needle of [
    FALLBACK_GUIDE_LABEL,
    '## 4. Production Access (Separate from Marketplace & Admin Consent)',
    '## 5. Approval Requirements (Marketplace Listing & Admin Consent)',
    '## 6. Effort Estimates (Task-Based; Separate from Approval Wait Time)',
    'Example Value',
    '*Next action:*',
    '`docs:read`',
    '## Failed Page Retrievals'
  ]) {
    assert.ok(md.includes(needle), `Fallback Markdown missing "${needle}"`);
  }
  assert.ok(!md.includes('`docs:admin`'), 'Fallback Markdown must NOT list unverified docs:admin');

  const liveGuide: LiveGeneratedGuide = {
    appName: 'ExampleProvider',
    websiteUrl: primaryUrl,
    generatedAt: '2026-12-25T00:00:00.000Z',
    estimatedEffort: {
      difficulty: 'Moderate',
      summary: '2–4 engineering days (excluding provider review wait time).',
      status: 'estimate'
    },
    oauthConfigurationSteps: [
      { step: 1, title: 'Register app', instruction: 'Create OAuth app.', status: 'unverified' }
    ],
    requiredScopes: [
      { scope: 'docs:read', purpose: 'Read docs', status: 'fact' }
    ],
    approvalRequirements: [
      { requirement: 'Security review', detail: 'Required for marketplace listing.', status: 'unverified' }
    ],
    sources: [
      { title: 'OAuth Docs', url: primaryUrl, origin: 'Official Docs' as unknown as 'HTTP Discovery' }
    ],
    uncertainties: ['Review timeline not published.']
  };
  const liveMd = formatLiveGuideMarkdown(liveGuide, discovery);
  for (const needle of ['Estimated Effort', 'Required Scopes', 'Approval Requirements', 'Unresolved Blockers', 'Sources & Evidence Links']) {
    assert.ok(liveMd.includes(needle), `Live guide Markdown missing "${needle}"`);
  }

  // 5. FallbackGuideView renders Start Here at top, Copy Guide, Export Markdown, and per-scope evidence.
  const viewHtml = renderToStaticMarkup(React.createElement(FallbackGuideView, { guide: fg }));
  assert.ok(viewHtml.includes('Start Here'));
  assert.ok(viewHtml.includes('Developer Portal'));
  assert.ok(viewHtml.includes('App Registration Link'));
  assert.ok(viewHtml.includes('First Action'));
  assert.ok(viewHtml.includes('Prerequisites'));
  assert.ok(viewHtml.includes('Recommended Sequence of Setup Steps'));
  assert.ok(viewHtml.indexOf('Start Here') < viewHtml.indexOf('1. App Registration'), 'Start Here must appear at top above Section 1');
  assert.ok(viewHtml.includes('Copy Guide'));
  assert.ok(viewHtml.includes('Export Markdown'));
  assert.ok(viewHtml.includes('Example Value'));
  assert.ok(viewHtml.includes('Next action:'));

  // Markdown export consistency check for fallback guide:
  // every key detail rendered in the UI also appears cleanly in formatFallbackGuideMarkdown(fg).
  assert.ok(md.includes('## Start Here'));
  assert.ok(md.includes(`- **First Action:** ${fg.startHere.firstAction}`));
  const totalEffortItem = fg.sections.effortEstimates.find((i) => i.key === 'engineering_effort_total')!;
  assert.ok(viewHtml.includes(totalEffortItem.value), 'UI must display current guide effort total');
  assert.ok(md.includes(totalEffortItem.value), 'Markdown export must use identical current guide effort total');
  for (const task of fg.sections.effortEstimates.filter((i) => i.key.startsWith('effort_task_'))) {
    assert.ok(viewHtml.includes(task.label.replace(/&/g, '&amp;')));
    assert.ok(viewHtml.includes(task.value));
    assert.ok(md.includes(task.value));
  }

  // 6. Temporary debug trace lives inside a collapsed Diagnostics <details> section.
  const panelHtml = renderToStaticMarkup(
    React.createElement(InspectionOutcomePanel, {
      appName: 'ExampleProvider',
      activeUrl: primaryUrl,
      inspectingUrl: null,
      inspectionError: null,
      inspectionErrorsByUrl: response.inspectionErrorsByUrl,
      inspectionsByUrl: response.inspectionsByUrl,
      onSelectUrl: () => {},
      onRetryInspect: () => {},
      onDismissError: () => {}
    })
  );
  assert.ok(panelHtml.includes('id="inspection-diagnostics-section"'), 'must render diagnostics details element');
  assert.ok(!/<details[^>]*id="inspection-diagnostics-section"[^>]*\bopen\b/.test(panelHtml), 'diagnostics section must be collapsed by default');
  assert.ok(panelHtml.includes('Diagnostics'), 'must label collapsed diagnostics section');
  assert.ok(panelHtml.includes('id="inspection-debug-panel"'), 'debug panel must live inside collapsed diagnostics');

  // 7. LiveGeneratorView renders FallbackGuideView ABOVE technical inspection panels
  //    AND renders Start Here + Copy Guide / Export Markdown consistently on live result.guide.
  const session = {
    ...createEmptyResearchSession(),
    appName: 'ExampleProvider',
    docsFallbackUrl: primaryUrl,
    inspectionsByUrl: response.inspectionsByUrl,
    inspectionErrorsByUrl: response.inspectionErrorsByUrl,
    activeInspectionUrl: primaryUrl,
    result: {
      status: response.status,
      aiConfigured: false,
      message: response.message,
      discovery: response.discovery,
      guide: liveGuide,
      researchPending: response.researchPending,
      fallbackGuide: buildFallbackGuideFromInspections({
        appName: 'ExampleProvider',
        submittedUrl: primaryUrl,
        inspectionsByUrl: response.inspectionsByUrl,
        discovery: response.discovery,
        pagesFailed: fg.pagesFailed
      })
    }
  };
  const liveHtml = renderToStaticMarkup(
    React.createElement(LiveGeneratorView, {
      session,
      onUpdateSession: () => {},
      onOpenLocalGuide: () => {},
      onBack: () => {}
    })
  );
  const fallbackPos = liveHtml.indexOf('id="evidence-based-fallback-guide"');
  const discoveryPos = liveHtml.indexOf('HTTP Discovery Check');
  const inspectionPos = liveHtml.indexOf('id="inspection-outcome-panel"');
  assert.ok(fallbackPos > -1 && discoveryPos > -1 && inspectionPos > -1);
  assert.ok(fallbackPos < discoveryPos);
  assert.ok(fallbackPos < inspectionPos);
  const copyMatches = liveHtml.match(/Copy Guide/g) || [];
  assert.ok(copyMatches.length >= 2, 'both fallback guide and live generated guide must render Copy Guide');

  // Verify Live Guide Start Here UI & Markdown export use exact same resolved data.
  const expectedLiveStartHere = buildStartHereForLiveGuide(
    liveGuide,
    response.discovery,
    response.inspectionsByUrl
  );
  const expectedLiveMd = formatLiveGuideMarkdown(
    liveGuide,
    response.discovery,
    expectedLiveStartHere
  );
  assert.ok(expectedLiveMd.includes('## Start Here'));
  assert.ok(expectedLiveMd.includes(expectedLiveStartHere.firstAction));
  const liveGuideSectionPos = liveHtml.indexOf('Live Researched OAuth Guide');
  const liveStartHerePos = liveHtml.indexOf('Start Here', liveGuideSectionPos);
  const liveEffortPos = liveHtml.indexOf('Estimated Effort &amp; Difficulty', liveGuideSectionPos);
  assert.ok(
    liveStartHerePos > liveGuideSectionPos && liveStartHerePos < liveEffortPos,
    'Live guide must render Start Here prominently at the top above Estimated Effort'
  );
  assert.ok(liveHtml.includes(expectedLiveStartHere.firstAction), 'Live guide UI must display exact same firstAction as Markdown');

  // 8. Dynamic engineering effort calculation: total min and max MUST sum dynamically from tasks.
  //    Specifically verifies the 1-2 + 1-1.5 + 0.5-1 + 0.5-1 = 3–5.5 engineering days case
  //    (even when TTL is missing/example-only while refresh rotation is documented).
  const summedSample = sumEffortTaskBounds([
    { minDays: 1, maxDays: 2 },
    { minDays: 1, maxDays: 1.5 },
    { minDays: 0.5, maxDays: 1 },
    { minDays: 0.5, maxDays: 1 }
  ]);
  assert.deepEqual(summedSample, { minDays: 3, maxDays: 5.5 });
  assert.equal(formatEngineeringDayRange(summedSample.minDays, summedSample.maxDays), '3–5.5 engineering days');

  const rotationGuide = buildFallbackGuideFromInspections({
    appName: 'DynamicCalcProvider',
    submittedUrl: primaryUrl,
    inspectionsByUrl: {
      [primaryUrl]: makeInspection(primaryUrl, 'OAuth2 Guide', [
        makeFact('dc1', 'authorize_endpoint', 'endpoints', 'Authorize endpoint', 'https://auth.example-provider.test/oauth/authorize', 'Authorize at https://auth.example-provider.test/oauth/authorize', primaryUrl),
        makeFact('dc2', 'token_endpoint', 'endpoints', 'Token endpoint', 'https://auth.example-provider.test/oauth/token', 'Exchange code at https://auth.example-provider.test/oauth/token', primaryUrl),
        makeFact('dc3', 'pkce_required', 'pkce', 'PKCE required', 'PKCE (S256) required', 'PKCE is required for all clients.', primaryUrl),
        makeFact('dc4', 'refresh_rotation', 'token_lifecycle', 'Refresh rotation', 'Refresh tokens rotate on each use', 'Each refresh returns a new refresh token.', primaryUrl),
        makeFact('dc5', 'scope_identifiers', 'scopes', 'Scopes', 'read', 'Use read scope for read access.', primaryUrl, {
          scopeEvidence: [{ scope: 'read', evidenceSnippet: 'Use read scope for read access.', sourceUrl: primaryUrl, evidenceKind: 'requirement' }]
        })
      ])
    }
  });
  const dynTasks = rotationGuide.sections.effortEstimates.filter((i) => i.key.startsWith('effort_task_'));
  const dynTotal = rotationGuide.sections.effortEstimates.find((i) => i.key === 'engineering_effort_total')!;
  const summed = sumEffortTaskBounds(dynTasks);
  assert.equal(dynTotal.minDays, summed.minDays);
  assert.equal(dynTotal.maxDays, summed.maxDays);
  assert.equal(summed.minDays, 3, '1 + 1 + 0.5 + 0.5 must sum dynamically to 3 minDays');
  assert.equal(summed.maxDays, 5.5, '2 + 1.5 + 1 + 1 must sum dynamically to 5.5 maxDays');
  assert.ok(dynTotal.value.startsWith('3–5.5 engineering days'), `Expected 3–5.5 engineering days, got: ${dynTotal.value}`);
  assert.ok(!dynTotal.value.includes('3.5–7'), 'Must NOT display mismatched hardcoded 3.5–7 total');

  const dynMd = formatFallbackGuideMarkdown(rotationGuide);
  const dynHtml = renderToStaticMarkup(React.createElement(FallbackGuideView, { guide: rotationGuide }));
  assert.ok(dynMd.includes('3–5.5 engineering days'));
  assert.ok(dynHtml.includes('3–5.5 engineering days'));

  // 9. Documented app registration link that requires login or JS must be labeled as a
  //    Documented Navigation Link rather than failing as a broken documentation source.
  const docsWithRegLinkUrl = 'https://docs.login-portal.test/oauth';
  const gatedRegUrl = 'https://login-portal.test/settings/api';
  const docsHtml = `
    <html><head><title>OAuth Setup</title></head><body>
      <h1>OAuth Setup</h1>
      <p>To get started, <a href="${gatedRegUrl}">create an OAuth2 application</a> in your workspace settings.</p>
      <p>Support for the OAuth 2.0 authorization_code grant is enabled.</p>
    </body></html>
  `;
  const gatedDiscovery: DiscoveryResult = {
    checkedUrl: docsWithRegLinkUrl,
    pageRetrieved: true,
    retrievedStatus: 200,
    discoveredLinks: [
      { title: 'Create an OAuth2 application', url: gatedRegUrl },
      { title: 'Developer Console', url: 'https://console.login-portal.test/' }
    ],
    notes: []
  };
  const gatedResponse = await generateEvidenceBasedFallbackGuide('PortalApp', docsWithRegLinkUrl, {
    validateUrlFn: async (u) => new URL(u),
    discoverFn: async () => gatedDiscovery,
    inspectFn: async (name, url) => {
      if (url === docsWithRegLinkUrl) {
        return runInspectionWithFetcher(name, url, {
          urlValidator: async (u) => new URL(u),
          fetcher: async () =>
            new Response(docsHtml, { status: 200, headers: { 'content-type': 'text/html' } })
        });
      }
      if (url === gatedRegUrl) {
        throw new Error(`The documentation server responded with HTTP 401 (Unauthorized) for ${gatedRegUrl}.`);
      }
      throw new Error(`Retrieved ${url} (HTTP 200), but the page contained very little readable text (12 characters)—it may be client-rendered JavaScript.`);
    }
  });
  const gatedGuide = gatedResponse.fallbackGuide!;
  assert.equal(gatedGuide.pagesFailed.length, 0, 'login/JS-gated app registration & portal links must NOT be counted as failed doc sources');
  assert.ok(
    !gatedGuide.sections.blockers.some((b) => b.key.startsWith('blocker_fetch_')),
    'must not emit fetch failure blocker for login/JS navigation links'
  );
  assert.equal(gatedGuide.startHere.appRegistrationLink.url, gatedRegUrl);
  assert.equal(gatedGuide.startHere.appRegistrationLink.status, 'navigation_link');
  assert.ok(
    gatedGuide.documentedNavigationLinks.some((n) => n.url === gatedRegUrl && n.status === 'documented_navigation_link'),
    'must list gated app registration URL under documentedNavigationLinks'
  );
  const gatedHtml = renderToStaticMarkup(React.createElement(FallbackGuideView, { guide: gatedGuide }));
  const gatedMd = formatFallbackGuideMarkdown(gatedGuide);
  assert.ok(gatedHtml.includes('Documented Navigation Link'), 'UI must label login/JS link as Documented Navigation Link');
  assert.ok(gatedMd.includes('Documented Navigation Link'), 'Markdown must label login/JS link as Documented Navigation Link');
  assert.ok(!gatedHtml.includes('Failed page retrievals'), 'UI must not show failed page retrievals for documented nav links');

  // 10. Scope extraction: standalone ("read", "write", "admin"), dot-separated, and colon-separated scopes
  //     from explicit lists/tables/definitions, WITHOUT treating ordinary prose as scope identifiers.
  const structuredScopesHtml = `
    <html><head><title>API Scopes Reference</title></head><body>
      <h1>OAuth 2.0 Scopes</h1>
      <p>Read the guide carefully to write admin settings or update user configuration in your app.</p>
      <h2>Available Scopes</h2>
      <table>
        <thead><tr><th>Scope</th><th>Description</th></tr></thead>
        <tbody>
          <tr><td><code>read</code></td><td>Read workspace objects and metadata.</td></tr>
          <tr><td><code>write</code></td><td>Create and modify workspace objects.</td></tr>
          <tr><td><code>files.metadata.read</code></td><td>View metadata for files and folders.</td></tr>
        </tbody>
      </table>
      <ul>
        <li><code>admin</code> — Full administrative access across workspace settings.</li>
        <li><code>issues:create</code> — Create new issues on behalf of the user.</li>
      </ul>
    </body></html>
  `;
  const proseOnlyHtml = `
    <html><head><title>Getting Started Overview</title></head><body>
      <h1>Getting Started</h1>
      <p>Read the documentation to write admin workflows and manage read or write permissions cleanly for users.</p>
    </body></html>
  `;
  const structuredScopesInsp = await runInspectionWithFetcher(
    'ScopeApp',
    'https://docs.scopeapp.test/oauth/scopes',
    {
      urlValidator: async (u) => new URL(u),
      fetcher: async () =>
        new Response(structuredScopesHtml, { status: 200, headers: { 'content-type': 'text/html' } })
    }
  );
  const extractedScopeNames = (
    structuredScopesInsp.facts.find((f) => f.claimKey === 'scope_identifiers')?.scopeEvidence || []
  ).map((s) => s.scope);
  for (const expectedScope of ['read', 'write', 'admin', 'files.metadata.read', 'issues:create']) {
    assert.ok(
      extractedScopeNames.includes(expectedScope),
      `Structured scope list/table must extract "${expectedScope}"; got: ${extractedScopeNames.join(', ')}`
    );
  }
  for (const se of structuredScopesInsp.facts.find((f) => f.claimKey === 'scope_identifiers')?.scopeEvidence || []) {
    assert.ok(se.evidenceSnippet.includes(se.scope), `Each scope "${se.scope}" must carry its own snippet`);
  }

  const proseOnlyInsp = await runInspectionWithFetcher(
    'ScopeApp',
    'https://docs.scopeapp.test/overview',
    {
      urlValidator: async (u) => new URL(u),
      fetcher: async () =>
        new Response(proseOnlyHtml, { status: 200, headers: { 'content-type': 'text/html' } })
    }
  );
  assert.equal(
    proseOnlyInsp.facts.some((f) => f.claimKey === 'scope_identifiers'),
    false,
    'Ordinary prose containing words like read/write/admin must NEVER extract scope identifiers'
  );

  // 11. Single canonical claim registry & exact counter parity between checklist and fallback guide,
  //     plus explicit separation of all 7 epistemic categories (no recommended step marked Verified Fact).
  assert.equal(CANONICAL_TOTAL_CLAIMS, 26);
  const syncedChecklist = mergeInspectionsIntoResearchPending({
    appName: 'ExampleProvider',
    existing: null,
    discovery,
    inspectionsByUrl: response.inspectionsByUrl,
    inspectedUrl: primaryUrl
  });
  const syncedSummary = computeChecklistSummary(syncedChecklist.itemsToVerify);
  assert.equal(syncedSummary.totalClaims, CANONICAL_TOTAL_CLAIMS);
  assert.equal(fg.totalChecklistClaims, CANONICAL_TOTAL_CLAIMS);
  assert.equal(
    syncedSummary.verifiedClaims,
    fg.uniqueClaimsVerified,
    'Checklist summary and fallback guide must share identical deduplicated verified claim counts'
  );
  for (const step of fg.startHere.recommendedSequence) {
    assert.notEqual(step.status, 'fact', 'Recommended implementation steps must never be labeled Verified Fact');
  }
  for (const step of expectedLiveStartHere.recommendedSequence) {
    assert.notEqual(step.status, 'fact', 'Live guide recommended steps must never be labeled Verified Fact');
  }

  // 12. Conflicting evidence across official sources (live HTML PKCE contradiction + TTL contradiction):
  //     surfaces all conflicting values, quotes, and URLs and excludes conflicts from verified counts.
  const conflictUrlA = 'https://docs.conflict.test/oauth/overview';
  const conflictUrlB = 'https://docs.conflict.test/oauth/security';
  const conflictInspA = await runInspectionWithFetcher('ConflictApp', conflictUrlA, {
    urlValidator: async (u) => new URL(u),
    fetcher: async () =>
      new Response(
        `<html><head><title>OAuth Overview</title></head><body>
          <p>Authorization endpoint: https://auth.conflict.test/oauth/authorize</p>
          <p>PKCE is required for all OAuth 2.0 authorization requests.</p>
          <p>Access tokens expire after 60 minutes.</p>
        </body></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } }
      )
  });
  const conflictInspB = await runInspectionWithFetcher('ConflictApp', conflictUrlB, {
    urlValidator: async (u) => new URL(u),
    fetcher: async () =>
      new Response(
        `<html><head><title>OAuth Security</title></head><body>
          <p>Authorization endpoint: https://auth.conflict.test/oauth/authorize</p>
          <p>PKCE is optional for confidential server-side clients.</p>
          <p>Access tokens expire in 24 hours.</p>
        </body></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } }
      )
  });
  const conflictInspections = {
    [conflictUrlA]: conflictInspA,
    [conflictUrlB]: conflictInspB
  };
  const conflictPending = mergeInspectionsIntoResearchPending({
    appName: 'ConflictApp',
    existing: null,
    discovery: null,
    inspectionsByUrl: conflictInspections,
    inspectedUrl: conflictUrlB
  });
  const conflictSummary = computeChecklistSummary(conflictPending.itemsToVerify);
  const conflictGuide = buildFallbackGuideFromInspections({
    appName: 'ConflictApp',
    submittedUrl: conflictUrlA,
    inspectionsByUrl: conflictInspections
  });
  assert.equal(conflictSummary.verifiedClaims, 2, 'Non-conflicting authorize_endpoint and pkce_support should count as verified');
  assert.equal(conflictSummary.conflictingClaims, 2, 'PKCE required and access_token_ttl conflicts must both be flagged');
  assert.equal(conflictGuide.uniqueClaimsVerified, 2, 'Fallback guide verified count must exclude conflicts');
  assert.equal(conflictGuide.conflictingClaimsCount, 2);

  const pkceItem = conflictGuide.sections.oauthConfiguration.find((i) => i.key === 'pkce_required');
  assert.equal(pkceItem?.status, 'conflicting');
  assert.equal(pkceItem?.conflicts?.length, 2);
  const conflictMd = formatFallbackGuideMarkdown(conflictGuide);
  const conflictHtml = renderToStaticMarkup(React.createElement(FallbackGuideView, { guide: conflictGuide }));
  for (const needle of [
    'Conflicting Evidence',
    '60 minutes',
    '24 hours',
    conflictUrlA,
    conflictUrlB
  ]) {
    assert.ok(conflictMd.includes(needle), `Conflict Markdown must include "${needle}"`);
    assert.ok(conflictHtml.includes(needle), `Conflict UI must include "${needle}"`);
  }
  assert.ok(
    conflictGuide.sections.blockers.some((b) => b.key.startsWith('blocker_conflict_')),
    'Conflicting claims must also surface as blockers'
  );

  // Also ensure UI renders all 7 epistemic labels cleanly across a single comprehensive fallback guide.
  const allSevenGuide = buildFallbackGuideFromInspections({
    appName: 'AllSevenApp',
    submittedUrl: docsWithRegLinkUrl,
    discovery: gatedDiscovery,
    documentedNavigationLinks: gatedGuide.documentedNavigationLinks,
    inspectionsByUrl: {
      [conflictUrlA]: conflictInspA,
      [conflictUrlB]: makeInspection(conflictUrlB, 'Conflict & Sample', [
        ...conflictInspB.facts,
        makeFact(
          'ttl-ex',
          'refresh_token_ttl',
          'token_lifecycle',
          'Refresh token TTL',
          'Example response expires_in: 86400s (example only — confirm guaranteed lifetime in docs)',
          '{"refresh_expires_in": 86400}',
          conflictUrlB,
          { evidenceKind: 'example_value' }
        )
      ])
    }
  });
  const allSevenHtml = renderToStaticMarkup(React.createElement(FallbackGuideView, { guide: allSevenGuide }));
  const allSevenMd = formatFallbackGuideMarkdown(allSevenGuide);
  for (const label of [
    'Verified Fact',
    'Documented Navigation Link',
    'Example Value',
    'Recommendation',
    'Estimate',
    'Unknown',
    'Conflicting Evidence'
  ]) {
    assert.ok(allSevenHtml.includes(label), `UI must render badge label "${label}"`);
    assert.ok(allSevenMd.includes(label), `Markdown must render classification label "${label}"`);
  }

  // 13. Discovery ranking dynamically prioritizes unresolved claims & filters interactive console URLs
  //     before consuming the 5-page cap.
  const redundantEndpointUrl = 'https://developers.example-provider.test/oauth/authorize-reference';
  const prodReqUrl = 'https://developers.example-provider.test/apps/production-access';
  const appReviewReqUrl = 'https://developers.example-provider.test/marketplace/app-review';
  const adminConsentReqUrl = 'https://developers.example-provider.test/admin-consent';
  const interactivePortalUrl = 'https://console.example-provider.test/oauth/applications';
  const extraApiUrl1 = 'https://developers.example-provider.test/api-reference/users';
  const extraApiUrl2 = 'https://developers.example-provider.test/api-reference/events';
  const rankedInteractiveOut: Array<{ label: string; url: string; kind: 'developer_portal' | 'app_registration'; status: 'documented_navigation_link'; note: string; sourceUrl: string }> = [];
  const dynamicSelected = selectAdditionalOfficialDocCandidates({
    discovery: {
      checkedUrl: primaryUrl,
      pageRetrieved: true,
      retrievedStatus: 200,
      discoveredLinks: [
        { title: 'Interactive Developer Console', url: interactivePortalUrl },
        { title: 'Authorization Endpoint Reference', url: redundantEndpointUrl },
        { title: 'API Reference: Users', url: extraApiUrl1 },
        { title: 'API Reference: Events', url: extraApiUrl2 },
        { title: 'Production Access & Publishing', url: prodReqUrl },
        { title: 'Marketplace App Review', url: appReviewReqUrl },
        { title: 'Enterprise Admin Consent', url: adminConsentReqUrl },
        { title: 'OAuth Scopes', url: scopesUrl },
        { title: 'App Registration Docs', url: appRegUrl }
      ],
      notes: []
    },
    // Endpoints & auth_code_grant already verified on primary page; scopes/review/admin/prod/reg are unresolved
    primaryInspected: makeInspection(primaryUrl, 'OAuth Overview', [
      makeFact('p1', 'auth_code_grant', 'grant_type', 'Auth Code', 'authorization_code', 'authorization_code grant', primaryUrl),
      makeFact('p2', 'authorize_endpoint', 'endpoints', 'Auth URL', 'https://auth.example-provider.test/authorize', 'Authorize at https://auth.example-provider.test/authorize', primaryUrl),
      makeFact('p3', 'token_endpoint', 'endpoints', 'Token URL', 'https://auth.example-provider.test/token', 'Token at https://auth.example-provider.test/token', primaryUrl)
    ]),
    submittedUrl: primaryUrl,
    maxAdditional: 5,
    interactiveNavLinksOut: rankedInteractiveOut
  });
  assert.equal(dynamicSelected.length, 5, '5 retrievable documentation pages should be chosen');
  assert.ok(!dynamicSelected.includes(interactivePortalUrl), 'interactive console URL must not consume scraping budget');
  assert.ok(rankedInteractiveOut.some((n) => n.url === interactivePortalUrl), 'interactive console URL must route to documentedNavigationLinks');
  for (const highValueUrl of [prodReqUrl, appReviewReqUrl, adminConsentReqUrl, scopesUrl, appRegUrl]) {
    assert.ok(
      dynamicSelected.includes(highValueUrl),
      `Unresolved-claim ranking must select "${highValueUrl}" over already-resolved/API pages`
    );
  }
  assert.ok(!dynamicSelected.includes(extraApiUrl1) && !dynamicSelected.includes(extraApiUrl2));

  // 14. Predefined local guides untouched.
  const rawGuides = await fs.readFile(path.resolve(process.cwd(), 'data/guides.json'), 'utf8');
  const guides = JSON.parse(rawGuides) as Array<{ slug: string }>;
  assert.deepEqual(
    guides.map((g) => g.slug).sort(),
    ['google-drive', 'hubspot', 'slack']
  );

  console.log('fallback-guide-regression: all checks passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
