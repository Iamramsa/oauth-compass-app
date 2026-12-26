import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateLiveGuide } from '../server/generator.ts';
import {
  runStageDiscoverDocs,
  runStageRetrieveEvidence,
  runStageSynthesizeGuide
} from '../server/stages.ts';
import { formatLiveGuideMarkdown } from '../shared/fallbackGuide.ts';
import type { DiscoveryResult, UrlInspectionResult } from '../shared/types.ts';
import { LiveGeneratorView } from '../src/components/LiveGeneratorView.tsx';
import { createEmptyResearchSession } from '../src/researchSession.ts';

async function run() {
  console.log('Running agentic research & Priority 3 developer guidance regression...');

  const officialDocsUrl = 'https://docs.example-vendor.test/oauth';
  const wellKnownUrl = 'https://example-vendor.test/.well-known/oauth-authorization-server';

  const mockDiscovery: DiscoveryResult = {
    checkedUrl: 'https://example-vendor.test',
    pageRetrieved: true,
    retrievedStatus: 200,
    wellKnownOAuthUrl: wellKnownUrl,
    authorizationEndpoint: 'https://example-vendor.test/oauth/authorize',
    tokenEndpoint: 'https://example-vendor.test/oauth/token',
    scopesSupported: ['read', 'write'],
    sourceRelevance: {
      level: 'medium',
      label: 'Partial OAuth relevance',
      pageCategory: 'marketing_or_home',
      categoryLabel: 'Homepage',
      explanation: 'Homepage links to developer OAuth documentation.',
      matchedSignals: ['oauth'],
      strongSignalCount: 1,
      suggestedOfficialDocs: [
        {
          title: 'OAuth 2.0 Setup',
          url: officialDocsUrl,
          reason: 'Official OAuth documentation page',
          kind: 'oauth_docs'
        }
      ]
    },
    discoveredLinks: [{ title: 'OAuth 2.0 Setup', url: officialDocsUrl }],
    notes: ['Discovered RFC 8414 metadata']
  };

  const mockInspection: UrlInspectionResult = {
    appName: 'ExampleVendor',
    inspectedUrl: officialDocsUrl,
    sourceFormat: 'html',
    pageTitle: 'ExampleVendor OAuth 2.0 Guide',
    httpStatus: 200,
    inspectedAt: '2026-12-25T00:00:00.000Z',
    charactersParsed: 1200,
    facts: [
      {
        id: 'f1',
        claimKey: 'authorize_endpoint',
        category: 'endpoints',
        label: 'Authorization endpoint',
        value: 'https://example-vendor.test/oauth/authorize',
        evidenceSnippet: 'Send users to https://example-vendor.test/oauth/authorize with response_type=code.',
        evidenceExplanation: 'Explicitly documented authorization endpoint.',
        sourceUrl: officialDocsUrl,
        sourceFormat: 'html',
        status: 'fact'
      }
    ],
    missingCategories: ['verification_review'],
    summary: 'Extracted 1 OAuth fact.',
    notes: []
  };

  // 1. Multi-turn agentic loop with tool execution + Priority 3 fields
  let turnIndex = 0;
  const agentRes = await generateLiveGuide('ExampleVendor', 'https://example-vendor.test', {
    discoverFn: async () => mockDiscovery,
    inspectFn: async () => mockInspection,
    createInteraction: async () => {
      turnIndex += 1;
      if (turnIndex === 1) {
        return {
          status: 'requires_action',
          steps: [
            {
              type: 'function_call',
              id: 'call_inspect_1',
              name: 'inspect_documentation_page',
              arguments: { url: officialDocsUrl }
            }
          ]
        };
      }
      return {
        status: 'completed',
        output_text: JSON.stringify({
          immediateNextAction:
            'Open the ExampleVendor developer portal to register an OAuth client and save client_id/client_secret.',
          estimatedEffort: {
            difficulty: 'Moderate',
            reasoning:
              'Standard Authorization Code endpoints are documented, but marketplace verification requirements are not yet confirmed.',
            summary: '2-3 engineering days to build auth flow, token storage, and refresh handling.',
            approvalWaitTime: 'Unknown — no review SLA published in inspected docs.',
            status: 'estimate'
          },
          oauthConfigurationSteps: [
            {
              step: 1,
              title: 'Configure Authorization Code request',
              instruction: 'Redirect users to https://example-vendor.test/oauth/authorize.',
              status: 'fact'
            }
          ],
          requiredScopes: [{ scope: 'read', purpose: 'Read workspace data', status: 'fact' }],
          approvalRequirements: [
            {
              requirement: 'Marketplace review',
              detail: 'Unconfirmed in inspected documentation.',
              status: 'unverified'
            }
          ],
          blockers: ['OAuth client registration requires human sign-in in the developer portal.'],
          agentAccomplishments: [
            'Checked .well-known metadata and inspected https://docs.example-vendor.test/oauth (1 verified fact).'
          ],
          manualDeveloperActions: ['Create OAuth client credentials in the developer console.'],
          uncertainties: ['Customer admin consent policy not confirmed.']
        })
      };
    }
  });

  assert.equal(agentRes.status, 'success');
  assert.ok(agentRes.guide, 'Agent must return a structured LiveGeneratedGuide');
  assert.equal(agentRes.guide!.researchMode, 'Live AI Agent');
  assert.equal(agentRes.guide!.estimatedEffort.difficulty, 'Moderate');
  assert.ok(agentRes.guide!.estimatedEffort.reasoning?.includes('Standard Authorization Code'));
  assert.ok(agentRes.guide!.estimatedEffort.approvalWaitTime?.includes('Unknown'));
  assert.ok(agentRes.guide!.agentTrace && agentRes.guide!.agentTrace.length >= 1);
  assert.ok(agentRes.inspectionsByUrl?.[officialDocsUrl], 'Must include inspected page in response');

  // 2. Grounding guard: when zero sources are verified, status "fact" must downgrade to "unverified"
  const ungroundedRes = await generateLiveGuide('UngroundedApp', undefined, {
    createInteraction: async () => ({
      status: 'completed',
      output_text: JSON.stringify({
        estimatedEffort: { difficulty: 'Easy', summary: '1 day', status: 'estimate' },
        oauthConfigurationSteps: [
          { step: 1, title: 'Step', instruction: 'Claimed step', status: 'fact' }
        ],
        requiredScopes: [{ scope: 'fake:scope', purpose: 'Unverified', status: 'fact' }],
        approvalRequirements: [],
        uncertainties: []
      })
    })
  });
  assert.equal(ungroundedRes.status, 'success');
  assert.equal(ungroundedRes.guide!.oauthConfigurationSteps[0].status, 'unverified');
  assert.equal(ungroundedRes.guide!.requiredScopes[0].status, 'unverified');
  assert.ok(
    ungroundedRes.guide!.uncertainties.some((u) => /No verifiable external source URLs/i.test(u))
  );

  // 3. Quota failure classification preserves honest unavailable state without fabrication
  const quotaRes = await generateLiveGuide('ExampleVendor', undefined, {
    createInteraction: async () => {
      const err = Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 });
      throw err;
    }
  });
  assert.equal(quotaRes.status, 'unavailable');
  assert.equal(quotaRes.errorReason, 'quota_exceeded');
  assert.equal(quotaRes.guide, null);

  // 4. Markdown export & LiveGeneratorView SSR parity check
  const md = formatLiveGuideMarkdown(agentRes.guide!, agentRes.discovery);
  for (const needle of [
    'Research Mode:** Live AI Agent',
    'Difficulty:** Moderate',
    'Difficulty Reasoning:',
    'External Approval Waiting Time (Separate):',
    'Major Requirements & Blockers',
    'Agent Accomplishments vs. Manual Developer Actions',
    'Agent Tool Execution Log'
  ]) {
    assert.ok(md.includes(needle), `Markdown missing "${needle}"`);
  }

  const session = {
    ...createEmptyResearchSession(),
    appName: 'ExampleVendor',
    websiteUrl: 'https://example-vendor.test',
    inspectionsByUrl: agentRes.inspectionsByUrl ?? {},
    activeInspectionUrl: officialDocsUrl,
    result: agentRes
  };
  const html = renderToStaticMarkup(
    React.createElement(LiveGeneratorView, {
      session,
      onUpdateSession: () => {},
      onOpenLocalGuide: () => {},
      onBack: () => {}
    })
  );
  for (const needle of [
    'Live AI Agent',
    'Difficulty: Moderate',
    'External Approval Waiting Time (Separate)',
    'Major Requirements &amp; Blockers',
    'What the Agent Investigated &amp; Verified',
    'Manual Developer Actions Required',
    'Copy Guide',
    'Export Markdown'
  ]) {
    assert.ok(html.includes(needle), `LiveGeneratorView HTML missing "${needle}"`);
  }

  assert.equal(typeof runStageDiscoverDocs, 'function');
  assert.equal(typeof runStageSynthesizeGuide, 'function');
  const stage2Res = await runStageRetrieveEvidence(
    {
      appName: 'ExampleVendor',
      websiteUrl: 'https://example-vendor.test',
      discovery: mockDiscovery,
      docUrlsToInspect: [officialDocsUrl]
    },
    {
      discoverFn: async () => mockDiscovery,
      inspectFn: async () => mockInspection
    }
  );
  assert.equal(stage2Res.status, 'ok');
  assert.ok(stage2Res.inspectionsByUrl[officialDocsUrl], 'Stage 2 must return inspected doc evidence');

  console.log('PASS: All agentic research & Priority 3 developer guidance assertions passed.');
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
