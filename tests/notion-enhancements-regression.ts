import assert from 'node:assert/strict';
import { toolProbeOAuthSetupCapabilities, createAgentToolContext } from '../server/agentTools.ts';
import {
  runStageDiscoverDocs,
  runStageRetrieveEvidence,
  runStageSynthesizeGuide
} from '../server/stages.ts';
import { buildGroundedLiveGuide, generateLiveGuide } from '../server/generator.ts';
import { extractDocumentedNavigationLinks, runInspectionWithFetcher } from '../server/inspector.ts';
import { buildStartHereForLiveGuide } from '../shared/fallbackGuide.ts';
import type { DiscoveryResult, UrlInspectionResult } from '../shared/types.ts';

async function run() {
  console.log('Running Notion & general live AI research enhancements regression...');

  // 1. Check probeOAuthSetupCapabilities when .well-known returns 404 (metadata fails):
  // Must return 'unknown' and never report dynamic client registration is unsupported!
  const ctx = createAgentToolContext('TestVendor');
  const probeRes = await toolProbeOAuthSetupCapabilities(ctx, {
    origin: 'https://example-empty-origin.test',
    wellKnownUrl: 'https://example-empty-origin.test/.well-known/oauth-authorization-server'
  });
  assert.equal(probeRes.dynamicClientRegistrationSupported, 'unknown');
  assert.ok(!ctx.trace.some((t) => /\bdynamic\b.{0,30}\b(is|confirmed)\s+(not supported|unsupported)\b/i.test(t.summary)), 'Trace must not assert unsupported');

  // 2. Scope extraction: reject urn: protocol identifiers
  const dummyHtml = `
    <html>
      <body>
        <h1>Token Request</h1>
        <p>Supported grant types:</p>
        <p><code>urn:ietf:params:oauth:grant-type:token-exchange</code></p>
        <p><code>urn:ietf:params:oauth:token-type:access_token</code></p>
        <h2>Scopes</h2>
        <ul>
          <li><code>read:workspace</code> — Read workspace records</li>
          <li><code>write:workspace</code> — Write workspace records</li>
        </ul>
      </body>
    </html>
  `;
  const parsedScopesInspection = await runInspectionWithFetcher('TestVendor', 'https://docs.example.test/auth', {
    urlValidator: async (u) => new URL(u),
    fetcher: async () =>
      new Response(dummyHtml, {
        status: 200,
        headers: { 'content-type': 'text/html' }
      })
  });
  const extractedScopeFact = parsedScopesInspection.facts.find((f) => f.claimKey === 'scope_identifiers');
  assert.ok(extractedScopeFact, 'Should extract scopes');
  assert.ok(!extractedScopeFact.value.includes('urn:'), 'Must NOT extract URNs as scopes');
  assert.ok(extractedScopeFact.value.includes('read:workspace'));
  assert.ok(extractedScopeFact.value.includes('write:workspace'));

  // 3. Grounding & cross-check:
  // - Step citing non-evidenced URL/path is downgraded to 'unverified'
  // - Unknown scope is downgraded to 'unverified'
  // - Verified scope defaults to 'available' unless explicitly mandatory
  // - Separates all 4 approval gates: app_registration, production_access, marketplace_approval, admin_consent
  const mockInspection: UrlInspectionResult = {
    appName: 'TestApp',
    inspectedUrl: 'https://docs.example.test/oauth',
    sourceFormat: 'html',
    pageTitle: 'TestApp OAuth Guide',
    httpStatus: 200,
    inspectedAt: new Date().toISOString(),
    charactersParsed: 2000,
    facts: [
      {
        id: 'f-auth',
        claimKey: 'authorize_endpoint',
        category: 'endpoints',
        label: 'Authorization URL',
        value: 'https://api.example.test/oauth/authorize',
        evidenceSnippet: 'Redirect users to https://api.example.test/oauth/authorize',
        evidenceExplanation: 'Official authorization endpoint',
        sourceUrl: 'https://docs.example.test/oauth',
        sourceFormat: 'html',
        status: 'fact'
      },
      {
        id: 'f-token',
        claimKey: 'token_endpoint',
        category: 'endpoints',
        label: 'Token URL',
        value: 'https://api.example.test/oauth/token',
        evidenceSnippet: 'POST to https://api.example.test/oauth/token',
        evidenceExplanation: 'Official token endpoint',
        sourceUrl: 'https://docs.example.test/oauth',
        sourceFormat: 'html',
        status: 'fact'
      },
      {
        id: 'f-scope',
        claimKey: 'scope_identifiers',
        category: 'scopes',
        label: 'Scope identifiers',
        value: 'read:data',
        evidenceSnippet: 'read:data — Read data',
        evidenceExplanation: 'Documented scope',
        sourceUrl: 'https://docs.example.test/oauth',
        sourceFormat: 'html',
        status: 'fact',
        scopeEvidence: [
          {
            scope: 'read:data',
            evidenceSnippet: 'read:data — Read data',
            sourceUrl: 'https://docs.example.test/oauth',
            evidenceKind: 'requirement'
          }
        ]
      },
      {
        id: 'f-prod',
        claimKey: 'production_access',
        category: 'verification_review',
        label: 'Production Access',
        value: 'Public integrations available',
        evidenceSnippet: 'Integrations can be used via their OAuth flow without being listed on the marketplace.',
        evidenceExplanation: 'Public distribution rule',
        sourceUrl: 'https://docs.example.test/oauth',
        sourceFormat: 'html',
        status: 'fact'
      }
    ],
    missingCategories: [],
    documentedNavigationLinks: [
      {
        label: 'Create an integration',
        url: 'https://example.test/developers/integrations/new',
        kind: 'app_registration',
        status: 'documented_navigation_link',
        sourceUrl: 'https://docs.example.test/oauth',
        note: 'Console registration link'
      }
    ],
    summary: 'Mocked inspection',
    notes: []
  };

  let turnIdx = 0;
  const synthesized = await generateLiveGuide('TestApp', 'https://docs.example.test/oauth', {
    discoverFn: async () => ({
      checkedUrl: 'https://docs.example.test/oauth',
      pageRetrieved: true,
      retrievedStatus: 200,
      discoveredLinks: [],
      notes: []
    }),
    inspectFn: async () => mockInspection,
    createInteraction: async () => {
      turnIdx += 1;
      if (turnIdx === 1) {
        return {
          status: 'requires_action',
          steps: [
            {
              type: 'function_call',
              id: 'call_inspect_1',
              name: 'inspect_documentation_page',
              arguments: { url: 'https://docs.example.test/oauth' }
            }
          ]
        };
      }
      return {
        status: 'completed',
        output_text: JSON.stringify({
          oauthConfigurationSteps: [
            {
              step: 1,
              title: 'Authorize',
              instruction: 'Redirect user to https://api.example.test/oauth/authorize with client_id',
              status: 'fact'
            },
            {
              step: 2,
              title: 'Invented step',
              instruction: 'Send secret to https://hallucinated-endpoint.test/oauth/exchange',
              status: 'fact'
            }
          ],
          requiredScopes: [
            { scope: 'read:data', purpose: 'Read records', status: 'fact' },
            { scope: 'admin:all_unverified', purpose: 'Invented scope', status: 'fact' }
          ],
          approvalRequirements: [
            {
              gate: 'production_access',
              requirement: 'Public OAuth distribution',
              detail: 'Can be used without marketplace listing',
              status: 'fact'
            }
          ],
          blockers: ['Dynamic client registration is not supported by the provider.'],
          uncertainties: []
        })
      };
    }
  });

  assert.equal(synthesized.status, 'success');
  const guide = synthesized.guide!;
  assert.equal(guide.oauthConfigurationSteps[0].status, 'fact');
  assert.equal(guide.oauthConfigurationSteps[1].status, 'unverified', 'Invented endpoint in step must be downgraded');

  const readScope = guide.requiredScopes.find((s) => s.scope === 'read:data');
  assert.ok(readScope);
  assert.equal(readScope.status, 'fact');
  assert.equal(readScope.requirementType, 'available', 'Non-mandatory scope defaults to available');

  const fakeScope = guide.requiredScopes.find((s) => s.scope === 'admin:all_unverified');
  assert.ok(fakeScope);
  assert.equal(fakeScope.status, 'unverified', 'Unverified scope must be downgraded');

  // Must have 4 separate approval gates
  const gates = guide.approvalRequirements.map((a) => a.gate).filter(Boolean);
  assert.ok(gates.includes('app_registration'), 'Must include app_registration gate');
  assert.ok(gates.includes('production_access'), 'Must include production_access gate');
  assert.ok(gates.includes('marketplace_approval'), 'Must include marketplace_approval gate');
  assert.ok(gates.includes('admin_consent'), 'Must include admin_consent gate');

  // Must sanitize dynamic registration unsupported claim
  assert.ok(!(guide.blockers || []).some((b) => /is not supported/i.test(b)), 'Must sanitize false unsupported claim');

  // 4. Verify individual verified claims carry sourceUrl & evidenceSnippet
  assert.equal(guide.oauthConfigurationSteps[0].sourceUrl, 'https://docs.example.test/oauth');
  assert.ok(guide.oauthConfigurationSteps[0].evidenceSnippet);
  assert.equal(readScope.sourceUrl, 'https://docs.example.test/oauth');
  assert.equal(readScope.scopeCategory, 'oauth_scope');
  const prodGate = guide.approvalRequirements.find((a) => a.gate === 'production_access');
  assert.equal(prodGate?.sourceUrl, 'https://docs.example.test/oauth');

  // 5. Static assets / images / CDN links excluded from registration & developer portal links
  const navHtml = `
    <a href="https://cdn.example.test/create-app-banner.png">Create an app banner</a>
    <a href="https://docs.example.test/images/register-app.svg">Register app diagram</a>
    <a href="https://docs.example.test/assets/developer-portal.js">Developer portal script</a>
    <a href="https://developers.example.test/">Developer Portal</a>
  `;
  const extractedNav = extractDocumentedNavigationLinks({
    rawText: navHtml,
    lines: ['Developer Portal https://developers.example.test/'],
    sourceUrl: 'https://docs.example.test/oauth',
    isHtml: true
  });
  assert.equal(extractedNav.length, 1, 'Static assets/CDN/images must be excluded from navigation links');
  assert.equal(extractedNav[0].url, 'https://developers.example.test/');
  assert.equal(extractedNav[0].kind, 'developer_portal');

  // 6. Developer portal fallback when direct registration URL is unavailable
  const fallbackPortalGuide = buildGroundedLiveGuide({
    appName: 'PortalOnlyApp',
    cleanWebsite: 'https://docs.example.test/oauth',
    discovery: null,
    inspectionsByUrl: {
      'https://docs.example.test/oauth': {
        ...mockInspection,
        facts: [
          ...mockInspection.facts,
          {
            id: 'f-timeline',
            claimKey: 'review_timeline',
            category: 'verification_review',
            label: 'Published review timeline',
            value: '5-10 business days',
            evidenceSnippet: 'Reviews typically complete within 5-10 business days after submission.',
            evidenceExplanation: 'Published timeline.',
            sourceUrl: 'https://docs.example.test/oauth',
            sourceFormat: 'html',
            status: 'fact'
          },
          {
            id: 'f-cap',
            claimKey: 'scope_identifiers',
            category: 'scopes',
            label: 'Capabilities',
            value: 'workspace.pages.create',
            evidenceSnippet: 'workspace.pages.create — API capability setting',
            evidenceExplanation: 'Capability entry.',
            sourceUrl: 'https://docs.example.test/oauth',
            sourceFormat: 'html',
            status: 'fact',
            scopeEvidence: [
              {
                scope: 'workspace.pages.create',
                evidenceSnippet: 'workspace.pages.create — API capability setting',
                sourceUrl: 'https://docs.example.test/oauth',
                evidenceKind: 'requirement',
                scopeCategory: 'api_capability'
              },
              {
                scope: 'sample:read',
                evidenceSnippet: 'Example payload: "scope": "sample:read"',
                sourceUrl: 'https://docs.example.test/oauth',
                evidenceKind: 'example_value',
                scopeCategory: 'example_identifier'
              }
            ]
          }
        ],
        documentedNavigationLinks: [
          {
            label: 'Developer Portal',
            url: 'https://developers.example.test/',
            kind: 'developer_portal',
            status: 'documented_navigation_link',
            sourceUrl: 'https://docs.example.test/oauth',
            note: 'Developer portal hub'
          }
        ]
      }
    },
    verifiedUrls: [{ title: 'Docs', url: 'https://docs.example.test/oauth', origin: 'Live Doc Inspection' }],
    trace: [],
    parsed: {
      oauthConfigurationSteps: [
        { step: 1, title: 'Unsourced claim', instruction: 'Follow secret unverified setup procedure', status: 'fact' }
      ],
      requiredScopes: [],
      approvalRequirements: [],
      agentAccomplishments: ['Completed a successful OAuth transaction against token endpoint.'],
      estimatedEffort: {
        difficulty: 'Easy',
        summary: '1-2 days',
        status: 'estimate'
      }
    }
  });
  const pg = fallbackPortalGuide.guide!;
  assert.equal(pg.oauthConfigurationSteps[0].status, 'unverified', 'Fact step without source URL must be downgraded');
  const appRegGate = pg.approvalRequirements.find((a) => a.gate === 'app_registration');
  assert.ok(appRegGate?.detail.includes('https://developers.example.test/'), 'Must fall back to developer portal URL');
  assert.ok(
    pg.estimatedEffort.approvalWaitTime?.includes('Mandatory OAuth Approval: None') &&
      pg.estimatedEffort.approvalWaitTime?.includes('Optional Marketplace Listing Review'),
    'Must distinguish optional marketplace review from mandatory OAuth approval wait time'
  );
  const capScope = pg.requiredScopes.find((s) => s.scope === 'workspace.pages.create');
  const exScope = pg.requiredScopes.find((s) => s.scope === 'sample:read');
  assert.equal(capScope?.scopeCategory, 'api_capability');
  assert.equal(exScope?.scopeCategory, 'example_identifier');
  assert.ok(
    !pg.agentAccomplishments?.some((a) => /successful oauth transaction/i.test(a)),
    'Must sanitize successful OAuth transaction wording into network reachability check'
  );

  // 7. Start Here portal resolution excludes static asset URLs
  const startHere = buildStartHereForLiveGuide(
    {
      ...pg,
      sources: [
        { title: 'Register App', url: 'https://cdn.example.test/register-app.png', origin: 'HTTP Discovery' },
        { title: 'Developer Portal', url: 'https://developers.example.test/', origin: 'HTTP Discovery' }
      ]
    },
    null
  );
  assert.equal(startHere.appRegistrationLink.url, 'https://developers.example.test/');

  console.log('PASS: All targeted Notion & general live AI research enhancements passed.');
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
