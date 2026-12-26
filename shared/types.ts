export type EpistemicStatus =
  | 'fact'
  | 'navigation_link'
  | 'example_value'
  | 'recommendation'
  | 'estimate'
  | 'conflicting'
  | 'unverified';

export type DifficultyLevel = 'Low' | 'Moderate' | 'High';

export type SourceDocType =
  | 'Official Docs'
  | 'API Reference'
  | 'Policy / Verification'
  | 'Developer Console';

export interface GuideItem {
  text: string;
  detail?: string;
  status: EpistemicStatus;
  sourceIds?: string[];
  sourceNote?: string;
}

export interface ConfigurationStep {
  step: number;
  title: string;
  instruction: string;
  endpointOrSetting?: string;
  status: EpistemicStatus;
  sourceIds?: string[];
  sourceNote?: string;
}

export interface ScopeRequirement {
  scope: string;
  purpose: string;
  classification: string;
  status: EpistemicStatus;
  sourceIds?: string[];
  sourceNote?: string;
}

export interface ApprovalRequirement {
  requirement: string;
  processType?: string;
  appliesWhen: string;
  timelineOrCost: string;
  status: EpistemicStatus;
  sourceIds?: string[];
  sourceNote?: string;
}

export interface BlockerItem {
  title: string;
  severity: 'high' | 'medium' | 'low';
  impact: string;
  mitigation: string;
  status: EpistemicStatus;
  sourceIds?: string[];
  sourceNote?: string;
}

export interface OfficialLink {
  id: string;
  title: string;
  url: string;
  docType: SourceDocType;
  whyItMatters: string;
  lastChecked?: string;
}

export interface IntegrationGuide {
  slug: string;
  name: string;
  aliases?: string[];
  category: string;
  tagline: string;
  featured: boolean;
  difficulty: DifficultyLevel;
  estimatedEffort: {
    summary: string;
    breakdown: string;
    status: EpistemicStatus;
    sourceIds?: string[];
    sourceNote?: string;
  };
  oauthModel: {
    grantType: string;
    authorizeEndpoint: string;
    tokenEndpoint: string;
    pkceSupport: string;
    tokenLifecycle: string;
    status: EpistemicStatus;
    sourceIds?: string[];
    sourceNote?: string;
  };
  prerequisites: GuideItem[];
  steps: ConfigurationStep[];
  redirectUriRules: GuideItem[];
  scopes: ScopeRequirement[];
  verificationRequirements: ApprovalRequirement[];
  blockers: BlockerItem[];
  agentVsHuman: {
    agentCanPrepare: string[];
    humanMustExecute: string[];
  };
  officialLinks: OfficialLink[];
  lastVerifiedDate?: string;
  confidence: 'High' | 'Medium' | 'Low';
  verificationNotes: string;
}

export type SourceRelevanceLevel = 'high' | 'medium' | 'low';

export type SourcePageCategory =
  | 'developer_docs'
  | 'support_page'
  | 'marketing_or_home'
  | 'unknown';

export type SuggestedDocKind =
  | 'oauth_docs'
  | 'oauth_example_repo'
  | 'oauth_overview'
  | 'general_api_docs';

export interface SuggestedOfficialDoc {
  title: string;
  url: string;
  reason: string;
  kind?: SuggestedDocKind;
  kindLabel?: string;
  discoveredVia?: string;
  coveredTopics?: string[];
  unverifiedNote?: string;
  inspectedContent?: boolean;
}

export interface SourceRelevanceAssessment {
  level: SourceRelevanceLevel;
  label: string;
  pageCategory: SourcePageCategory;
  categoryLabel: string;
  pageTitle?: string;
  explanation: string;
  matchedSignals: string[];
  relevantHeadings?: string[];
  strongSignalCount: number;
  suggestedOfficialDocs: SuggestedOfficialDoc[];
}

export interface DiscoveryResult {
  checkedUrl: string;
  pageRetrieved?: boolean;
  retrievedStatus?: number;
  wellKnownOAuthUrl?: string;
  wellKnownOidcUrl?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  scopesSupported?: string[];
  sourceRelevance?: SourceRelevanceAssessment;
  discoveredLinks: Array<{
    title: string;
    url: string;
    relevanceReason?: string;
  }>;
  notes: string[];
}

export interface AgentTraceEntry {
  step: number;
  tool: string;
  target?: string;
  status: 'verified' | 'observed' | 'blocked';
  summary: string;
  timestamp: string;
}

export interface LiveGeneratedGuide {
  appName: string;
  websiteUrl?: string;
  generatedAt: string;
  researchMode?: 'Live AI Agent' | 'Deterministic Fallback';
  immediateNextAction?: string;
  estimatedEffort: {
    difficulty: DifficultyLevel | 'Easy' | 'Hard' | 'Unknown';
    reasoning?: string;
    summary: string;
    approvalWaitTime?: string;
    status: EpistemicStatus;
  };
  oauthConfigurationSteps: Array<{
    step: number;
    title: string;
    instruction: string;
    status: EpistemicStatus;
    sourceUrl?: string;
    evidenceSnippet?: string;
  }>;
  requiredScopes: Array<{
    scope: string;
    purpose: string;
    requirementType?: 'mandatory' | 'available' | 'example' | 'unverified';
    scopeCategory?: 'oauth_scope' | 'api_capability' | 'example_identifier';
    sourceUrl?: string;
    evidenceSnippet?: string;
    status: EpistemicStatus;
  }>;
  approvalRequirements: Array<{
    gate?: 'app_registration' | 'production_access' | 'marketplace_approval' | 'admin_consent';
    requirement: string;
    detail: string;
    sourceUrl?: string;
    evidenceSnippet?: string;
    status: EpistemicStatus;
  }>;
  blockers?: string[];
  agentAccomplishments?: string[];
  manualDeveloperActions?: string[];
  agentTrace?: AgentTraceEntry[];
  sources: Array<{
    title: string;
    url: string;
    origin:
      | 'HTTP Discovery'
      | 'Search Grounding'
      | 'User Provided Docs'
      | 'Live Doc Inspection'
      | 'Web Discovery';
  }>;
  uncertainties: string[];
}

export type VerificationStatus = 'fact' | 'partial' | 'conflicting' | 'unverified';

export type InspectionCategory =
  | 'grant_type'
  | 'endpoints'
  | 'pkce'
  | 'redirect_uri'
  | 'scopes'
  | 'verification_review'
  | 'token_lifecycle';

export interface ConflictingEvidenceEntry {
  value: string;
  evidenceQuote: string;
  sourceUrl: string;
  contentUrl?: string;
  checkedAt?: string;
}

export interface ClaimVerification {
  key: string;
  label: string;
  status: 'fact' | 'conflicting' | 'unverified';
  value?: string;
  evidenceQuote?: string;
  evidenceExplanation?: string;
  sourceUrl?: string;
  contentUrl?: string;
  checkedAt?: string;
  conflicts?: ConflictingEvidenceEntry[];
}

export interface ScopeEvidenceEntry {
  scope: string;
  evidenceSnippet: string;
  sourceUrl: string;
  contentUrl?: string;
  evidenceKind?: 'requirement' | 'example_value';
  scopeCategory?: 'oauth_scope' | 'api_capability' | 'example_identifier';
}

export interface ExtractedOAuthFact {
  id: string;
  claimKey: string;
  category: InspectionCategory;
  label: string;
  value: string;
  evidenceSnippet: string;
  evidenceExplanation: string;
  sourceUrl: string;
  contentUrl?: string;
  sourceFormat: 'html' | 'markdown' | 'markdown_companion' | 'text';
  status: 'fact' | 'unverified';
  evidenceKind?: 'requirement' | 'example_value';
  scopeEvidence?: ScopeEvidenceEntry[];
}

export interface InspectionDebugInfo {
  requestId: string | null;
  requestedUrl: string | null;
  fetchedUrl: string | null;
  responseUrl: string | null;
  activeTabUrl: string | null;
  cacheStatus: 'hit' | 'miss' | 'none';
  requestedAt: string | null;
  respondedAt: string | null;
  status: 'idle' | 'loading' | 'success' | 'error' | 'cancelled' | 'cached';
  note?: string;
}

export interface DocumentedNavigationLink {
  label: string;
  url: string;
  kind: 'developer_portal' | 'app_registration';
  status: 'documented_navigation_link';
  note: string;
  sourceUrl: string;
  evidenceSnippet?: string;
}

export interface StartHereLinkRef {
  label: string;
  url?: string;
  status: 'fact' | 'navigation_link' | 'unverified';
  note: string;
  sourceUrl?: string;
  evidenceQuote?: string;
  nextAction?: string;
}

export interface GuideStartHere {
  developerPortal: StartHereLinkRef;
  appRegistrationLink: StartHereLinkRef;
  prerequisites: Array<{
    text: string;
    status: EpistemicStatus;
    sourceUrl?: string;
    evidenceQuote?: string;
  }>;
  firstAction: string;
  recommendedSequence: Array<{
    step: number;
    title: string;
    detail: string;
    status: EpistemicStatus;
  }>;
}

export interface UrlInspectionResult {
  appName: string;
  requestId?: string;
  requestedUrl?: string;
  fetchedUrl?: string;
  responseUrl?: string;
  requestedAt?: string;
  respondedAt?: string;
  inspectedUrl: string;
  contentUrl?: string;
  sourceFormat: 'html' | 'markdown' | 'markdown_companion' | 'text';
  pageTitle?: string;
  httpStatus: number;
  inspectedAt: string;
  charactersParsed: number;
  facts: ExtractedOAuthFact[];
  documentedNavigationLinks?: DocumentedNavigationLink[];
  missingCategories: InspectionCategory[];
  summary: string;
  notes: string[];
}

export interface ResearchPendingGuide {
  appName: string;
  documentationUrl: string;
  suggestedDocumentationUrl?: string;
  suggestedDocumentationTitle?: string;
  createdAt: string;
  statusLabel: 'Research Pending';
  notice: string;
  itemsToVerify: Array<{
    topic: string;
    question: string;
    status: VerificationStatus;
    claims: ClaimVerification[];
    evidenceSummary?: string;
    evidenceSnippet?: string;
    sourceUrl?: string;
    checkedAt?: string;
  }>;
  discoveredMetadataAvailable: boolean;
}

export interface FallbackGuideItem {
  key: string;
  label: string;
  value: string;
  status: EpistemicStatus;
  sourceUrl?: string;
  contentUrl?: string;
  evidenceQuote?: string;
  note?: string;
  evidenceKind?: 'requirement' | 'example_value';
  nextAction?: string;
  suggestedUrl?: string;
  scopeEvidence?: ScopeEvidenceEntry[];
  conflicts?: ConflictingEvidenceEntry[];
  minDays?: number;
  maxDays?: number;
}

export interface FallbackGuideSource {
  requestedUrl?: string;
  inspectedUrl: string;
  contentUrl?: string;
  pageTitle?: string;
  httpStatus: number;
  sourceFormat: UrlInspectionResult['sourceFormat'];
  factsCount: number;
  attributedClaimsCount: number;
}

export interface EvidenceBasedFallbackGuide {
  appName: string;
  submittedUrl: string;
  generatedAt: string;
  label: 'Evidence-Based Fallback Guide (Not AI-Generated)';
  disclaimer: string;
  startHere: GuideStartHere;
  documentedNavigationLinks: DocumentedNavigationLink[];
  pagesInspectedCount: number;
  additionalPagesInspectedCount: number;
  maxAdditionalPages: number;
  pagesAttempted: string[];
  pagesFailed: Array<{ url: string; error: string }>;
  uniqueClaimsVerified: number;
  totalChecklistClaims: number;
  conflictingClaimsCount?: number;
  exampleOnlyClaimsCount?: number;
  sections: {
    appRegistration: FallbackGuideItem[];
    oauthConfiguration: FallbackGuideItem[];
    permissions: FallbackGuideItem[];
    productionAccess: FallbackGuideItem[];
    approvalRequirements: FallbackGuideItem[];
    effortEstimates: FallbackGuideItem[];
    blockers: FallbackGuideItem[];
  };
  sources: FallbackGuideSource[];
  missingItems: string[];
}

export interface LiveGenerationResponse {
  status:
    | 'success'
    | 'local_match'
    | 'discovery_only'
    | 'research_pending'
    | 'unavailable'
    | 'error';
  aiConfigured: boolean;
  message: string;
  errorReason?:
    | 'quota_exceeded'
    | 'credentials_missing'
    | 'credentials_invalid'
    | 'timeout'
    | 'network_error'
    | 'cancelled'
    | 'provider_error';
  discovery: DiscoveryResult | null;
  guide: LiveGeneratedGuide | null;
  localGuide?: IntegrationGuide | null;
  researchPending?: ResearchPendingGuide | null;
  fallbackGuide?: EvidenceBasedFallbackGuide | null;
  inspectionsByUrl?: Record<string, UrlInspectionResult>;
}

export interface FallbackGuideResponse extends LiveGenerationResponse {
  inspectionsByUrl: Record<string, UrlInspectionResult>;
  inspectionErrorsByUrl: Record<string, string>;
}

export interface HealthStatus {
  ok: boolean;
  aiConfigured: boolean;
  curatedGuideCount: number;
}
