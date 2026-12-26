import assert from 'node:assert/strict';
import {
  computeChecklistSummary,
  getSourceAttributionLabel,
  isOAuthReferenceUrl,
  mergeInspectionsIntoResearchPending,
  syncChecklistAttribution
} from '../shared/checklist.ts';
import {
  getInspectionForUrl,
  normalizeInspectionsMap,
  normalizeSourceUrl
} from '../shared/url.ts';
import type { LiveGenerationResponse, UrlInspectionResult } from '../shared/types.ts';

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3000';
const AIRTABLE_API_URL = 'https://airtable.com/developers/web/api';
const AIRTABLE_OAUTH_REF_URL = 'https://airtable.com/developers/web/api/oauth-reference';
const AIRTABLE_OAUTH_GUIDE_URL = 'https://airtable.com/developers/web/guides/oauth-integrations';
const AIRTABLE_REFRESH_SUPPORT_URL =
  'https://support.airtable.com/articles/6412360049-troubleshooting-disconnected-oauth-integrations-in-airtable';

async function postJson<T>(
  path: string,
  body: Record<string, unknown>
): Promise<{ data: T; headers: Headers }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify(body)
  });
  const text = await res.text();
  assert.equal(res.ok, true, `${path} returned HTTP ${res.status}: ${text.slice(0, 300)}`);
  return { data: JSON.parse(text) as T, headers: res.headers };
}

async function run() {
  console.log(`Running OAuth Compass stale-state & research-to-verification regression against ${BASE_URL}`);

  // 0. URL normalization & cross-URL stale entry rejection
  assert.equal(
    normalizeSourceUrl('https://Airtable.com/developers/web/api/oauth-reference/#section'),
    AIRTABLE_OAUTH_REF_URL
  );
  assert.equal(
    normalizeSourceUrl('https://airtable.com/developers/web/guides/oauth-integrations/'),
    AIRTABLE_OAUTH_GUIDE_URL
  );

  // 1. Predefined local library apps stay local without live AI research
  for (const appName of ['Slack', 'Google Drive', 'HubSpot']) {
    const { data: localRes } = await postJson<LiveGenerationResponse>('/api/generate-guide', { appName });
    assert.equal(localRes.status, 'local_match', `${appName} should resolve from local library`);
    assert.ok(localRes.localGuide, `${appName} should return localGuide`);
  }
  console.log('PASS: Slack, Google Drive, and HubSpot return local_match.');

  // 2. Unfamiliar app live research (Airtable) returns non-local discovery response
  const { data: airtableRes } = await postJson<LiveGenerationResponse>('/api/generate-guide', {
    appName: 'Airtable',
    websiteUrl: AIRTABLE_API_URL
  });
  assert.notEqual(airtableRes.status, 'local_match', 'Airtable must remain an unfamiliar live-research app');
  assert.ok(airtableRes.discovery, 'Airtable live research should return HTTP discovery results');
  console.log(
    `PASS: Airtable live research status=${airtableRes.status}, researchPending=${Boolean(airtableRes.researchPending)}, discoveredLinks=${airtableRes.discovery.discoveredLinks.length}.`
  );

  // 3. Inspect oauth-integrations FIRST (reproduces user's prior session state)
  const { data: guideInspection, headers: guideHeaders } = await postJson<UrlInspectionResult>(
    '/api/inspect-url',
    {
      appName: 'Airtable',
      url: `${AIRTABLE_OAUTH_GUIDE_URL}/#overview`
    }
  );
  assert.match(guideHeaders.get('cache-control') || '', /no-store/i, '/api/inspect-url must disable caching');
  assert.equal(guideInspection.httpStatus, 200);
  assert.equal(guideInspection.inspectedUrl, AIRTABLE_OAUTH_GUIDE_URL);
  assert.ok(guideInspection.charactersParsed > 0);
  assert.equal(
    guideInspection.facts.length,
    0,
    'oauth-integrations glossary/definition text must not mark any claim verified'
  );

  // Even if stored under an unnormalized key or deliberately poisoned key, lookups never cross URLs
  const poisonedMap: Record<string, UrlInspectionResult> = {
    [AIRTABLE_OAUTH_REF_URL]: guideInspection
  };
  assert.equal(
    getInspectionForUrl(poisonedMap, AIRTABLE_OAUTH_REF_URL),
    null,
    'getInspectionForUrl must reject mismatched inspectedUrl stored under another key'
  );
  const mapAfterGuide = normalizeInspectionsMap({
    [`${AIRTABLE_OAUTH_GUIDE_URL}/`]: guideInspection
  });
  assert.equal(
    getInspectionForUrl(mapAfterGuide, AIRTABLE_OAUTH_REF_URL),
    null,
    'Inspecting oauth-integrations must never be reused for oauth-reference'
  );
  const pendingAfterGuide = mergeInspectionsIntoResearchPending({
    appName: 'Airtable',
    existing: airtableRes.researchPending,
    discovery: airtableRes.discovery,
    inspectionsByUrl: mapAfterGuide,
    inspectedUrl: AIRTABLE_OAUTH_GUIDE_URL
  });
  console.log(
    `PASS: oauth-integrations parsed ${guideInspection.charactersParsed} chars with 0 verified claims and normalized strictly to its own URL.`
  );

  // 4. Independently inspect oauth-reference (with trailing slash + fragment) into the SAME session checklist
  const { data: oauthRefInspection, headers: refHeaders } = await postJson<UrlInspectionResult>(
    '/api/inspect-url',
    {
      appName: 'Airtable',
      url: `${AIRTABLE_OAUTH_REF_URL}/#pkce`
    }
  );
  assert.match(refHeaders.get('cache-control') || '', /no-store/i);
  assert.equal(oauthRefInspection.httpStatus, 200);
  assert.equal(oauthRefInspection.inspectedUrl, AIRTABLE_OAUTH_REF_URL);
  assert.equal(oauthRefInspection.facts.length, 14, 'Expected 14 verified facts from Airtable oauth-reference');
  for (const fact of oauthRefInspection.facts) {
    assert.equal(fact.status, 'fact');
    assert.ok(fact.evidenceSnippet?.trim(), `Fact ${fact.claimKey} must have a verbatim quote`);
    assert.ok(fact.evidenceExplanation?.trim(), `Fact ${fact.claimKey} must have an explanation`);
    assert.equal(fact.sourceUrl, AIRTABLE_OAUTH_REF_URL);
  }

  const inspectionsAfterRef = normalizeInspectionsMap({
    ...mapAfterGuide,
    [AIRTABLE_OAUTH_REF_URL]: oauthRefInspection
  });
  assert.equal(Object.keys(inspectionsAfterRef).length, 2);
  assert.equal(getInspectionForUrl(inspectionsAfterRef, AIRTABLE_OAUTH_GUIDE_URL)?.facts.length, 0);
  assert.equal(getInspectionForUrl(inspectionsAfterRef, AIRTABLE_OAUTH_REF_URL)?.facts.length, 14);

  const pendingAfterRef = mergeInspectionsIntoResearchPending({
    appName: 'Airtable',
    existing: pendingAfterGuide,
    discovery: airtableRes.discovery,
    inspectionsByUrl: inspectionsAfterRef,
    inspectedUrl: AIRTABLE_OAUTH_REF_URL
  });
  const summaryAfterRef = computeChecklistSummary(pendingAfterRef.itemsToVerify);
  assert.equal(summaryAfterRef.totalCategories, 6);
  assert.equal(summaryAfterRef.totalClaims, 26);
  assert.equal(summaryAfterRef.verifiedCategories, 0);
  assert.equal(summaryAfterRef.partialCategories, 5);
  assert.equal(summaryAfterRef.unverifiedCategories, 1);
  assert.equal(summaryAfterRef.verifiedClaims, 14);
  assert.equal(summaryAfterRef.unverifiedClaims, 12);
  console.log(
    `PASS: oauth-reference inspected independently into existing checklist (${summaryAfterRef.verifiedCategories} verified, ${summaryAfterRef.partialCategories} partial, ${summaryAfterRef.unverifiedCategories} unverified categories; ${summaryAfterRef.verifiedClaims}/${summaryAfterRef.totalClaims} claims).`
  );

  // 4b. Source-attribution consistency: oauth-reference (14 claims) vs oauth-integrations (0 claims)
  assert.equal(isOAuthReferenceUrl(AIRTABLE_OAUTH_REF_URL), true);
  assert.equal(isOAuthReferenceUrl(AIRTABLE_OAUTH_GUIDE_URL), false);
  assert.equal(
    getSourceAttributionLabel(AIRTABLE_OAUTH_REF_URL, 'Airtable'),
    'Airtable OAuth reference'
  );
  assert.equal(
    getSourceAttributionLabel(AIRTABLE_OAUTH_GUIDE_URL, 'Airtable'),
    'Airtable OAuth integrations guide'
  );

  const staleGuidePending = {
    ...pendingAfterRef,
    documentationUrl: AIRTABLE_OAUTH_REF_URL,
    suggestedDocumentationUrl: AIRTABLE_OAUTH_GUIDE_URL,
    itemsToVerify: pendingAfterRef.itemsToVerify.map((item) => ({
      ...item,
      question: `Verify details in airtable.com/developers/web/guides/oauth-integrations rather than relying on the submitted overview page.`
    }))
  };
  const syncedPending = syncChecklistAttribution(staleGuidePending);
  for (const item of syncedPending.itemsToVerify) {
    assert.equal(
      item.question.includes('airtable.com/developers/web/guides/oauth-integrations'),
      false,
      `Stale oauth-integrations reference should be replaced in "${item.topic}"`
    );
    assert.equal(
      item.question.includes('airtable.com/developers/web/api/oauth-reference'),
      true,
      `Category "${item.topic}" should cite airtable.com/developers/web/api/oauth-reference`
    );
    assert.equal(
      /rather than relying on the submitted overview page/i.test(item.question),
      false,
      `Category "${item.topic}" must not call the OAuth reference a submitted overview page`
    );
  }
  // Claims, quotations, statuses, and source URLs must remain verbatim identical
  assert.deepEqual(
    syncedPending.itemsToVerify.map((i) => ({ status: i.status, claims: i.claims })),
    pendingAfterRef.itemsToVerify.map((i) => ({ status: i.status, claims: i.claims }))
  );
  const syncedClaims = syncedPending.itemsToVerify.flatMap((i) => i.claims);
  assert.equal(
    syncedClaims.filter((c) => c.status === 'fact' && c.sourceUrl === AIRTABLE_OAUTH_REF_URL).length,
    14,
    'oauth-reference must have 14 attributed claims'
  );
  assert.equal(
    syncedClaims.filter((c) => c.status === 'fact' && c.sourceUrl === AIRTABLE_OAUTH_GUIDE_URL).length,
    0,
    'oauth-integrations must have 0 attributed claims'
  );
  const roundTrippedSynced = syncChecklistAttribution(JSON.parse(JSON.stringify(syncedPending)));
  assert.deepEqual(roundTrippedSynced, syncedPending);
  console.log(
    'PASS: Source attribution synced (Airtable OAuth reference: 14 claims, oauth-integrations: 0 claims; all quotes/statuses/sourceUrls preserved verbatim across round-trip).'
  );

  // 5. Additional Airtable support article preserves all 14 oauth-reference facts and adds 4 refresh rotation facts
  const { data: refreshInspection } = await postJson<UrlInspectionResult>('/api/inspect-url', {
    appName: 'Airtable',
    url: AIRTABLE_REFRESH_SUPPORT_URL
  });
  assert.equal(refreshInspection.httpStatus, 200);
  const rotationKeys = new Set(refreshInspection.facts.map((f) => f.claimKey));
  for (const requiredKey of [
    'refresh_rotation',
    'refresh_old_tokens_invalid',
    'refresh_retry_grace_window',
    'refresh_stale_token_failure'
  ]) {
    assert.equal(
      rotationKeys.has(requiredKey),
      true,
      `Support article should extract ${requiredKey}`
    );
  }
  console.log(
    `PASS: Support article extracted ${refreshInspection.facts.length} facts including all 4 refresh rotation claims.`
  );

  const combinedInspections = normalizeInspectionsMap({
    ...inspectionsAfterRef,
    [AIRTABLE_REFRESH_SUPPORT_URL]: refreshInspection
  });
  const pendingAfterSupport = mergeInspectionsIntoResearchPending({
    appName: 'Airtable',
    existing: pendingAfterRef,
    discovery: airtableRes.discovery,
    inspectionsByUrl: combinedInspections,
    inspectedUrl: AIRTABLE_REFRESH_SUPPORT_URL
  });
  const summaryCombined = computeChecklistSummary(pendingAfterSupport.itemsToVerify);
  assert.equal(summaryCombined.verifiedCategories, 1);
  assert.equal(summaryCombined.partialCategories, 4);
  assert.equal(summaryCombined.unverifiedCategories, 1);
  assert.equal(summaryCombined.verifiedClaims, 18);
  assert.equal(summaryCombined.unverifiedClaims, 8);

  const allClaims = pendingAfterSupport.itemsToVerify.flatMap((i) => i.claims);
  const fromRef = allClaims.filter(
    (c) => c.status === 'fact' && c.sourceUrl === AIRTABLE_OAUTH_REF_URL
  );
  const fromSupport = allClaims.filter(
    (c) => c.status === 'fact' && c.sourceUrl === AIRTABLE_REFRESH_SUPPORT_URL
  );
  assert.equal(fromRef.length, 14, 'All 14 original oauth-reference claims must stay attributed to oauth-reference');
  assert.equal(fromSupport.length, 4, 'All 4 refresh rotation claims must be attributed to support article');

  const tokenCategory = pendingAfterSupport.itemsToVerify.find(
    (i) => i.topic === 'Token lifetime & refresh behavior'
  );
  assert.equal(tokenCategory?.status, 'fact');

  // 6. Session persistence round-trip preserves all 3 distinct normalized sources and checklist quotes
  const serialized = JSON.parse(
    JSON.stringify({
      appName: 'Airtable',
      result: { ...airtableRes, researchPending: pendingAfterSupport },
      inspectionsByUrl: combinedInspections
    })
  ) as {
    result: LiveGenerationResponse;
    inspectionsByUrl: Record<string, UrlInspectionResult>;
  };
  const restoredSummary = computeChecklistSummary(serialized.result.researchPending!.itemsToVerify);
  assert.deepEqual(restoredSummary, summaryCombined);
  assert.equal(Object.keys(normalizeInspectionsMap(serialized.inspectionsByUrl)).length, 3);
  console.log(
    `PASS: Combined session preserved (${summaryCombined.verifiedCategories} verified, ${summaryCombined.partialCategories} partial, ${summaryCombined.unverifiedCategories} unverified categories; ${summaryCombined.verifiedClaims}/${summaryCombined.totalClaims} claims; 14 oauth-reference + 4 support article).`
  );
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
