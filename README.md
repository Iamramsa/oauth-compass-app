# OAuth Compass

**Navigate OAuth with AI.**

Discover what it takes to integrate any application. OAuth Compass investigates official documentation, explores setup requirements, identifies approval timelines and blockers, and creates an actionable onboarding guide before you write integration code.

## Problem Statement & Product Overview

Integrating third-party OAuth 2.0 APIs often breaks down mid-build when teams discover hidden prerequisites: one-way PKCE or client-type toggles, restricted scopes requiring security assessments, separate marketplace review queues, or customer workspace administrator consent requirements.

OAuth Compass gives developers and integration engineers:

- **Built-in reference library** for **Slack**, **Google Drive**, and **HubSpot** (`data/guides.json`), served immediately with no database or external AI call.
- **Single-input live AI research** accepting an application name or website URL, discovering and inspecting official documentation, and producing a grounded OAuth onboarding guide.
- **Actionable guidance first**, placing **Start Here**, difficulty with reasoning, engineering effort estimates, separate external approval waiting times, and setup steps at the top of the guide—with **Copy Guide** and **Export Markdown** exports using the same underlying data.
- **Evidence-based deterministic fallback** that inspects a supplied official documentation URL (and up to 5 related official docs pages) without calling Gemini, producing a structured checklist and guide when AI credentials are missing, quota-limited, or unavailable.
- **Epistemic transparency** separating verified facts, documented navigation links, example values, recommendations, estimates, unknowns, and conflicting evidence—and separating what an automated agent can check from what requires manual human action.

## Local Setup & Run Instructions

### Prerequisites

- **Node.js 22+** (required for TypeScript execution and the current Vite/Express toolchain)
- **npm** (or **bun**)
- Optional: a **Google Gemini API key** (`GEMINI_API_KEY`) for live AI research synthesis. Without it, the built-in reference library, HTTP discovery, URL inspection, and deterministic documentation fallback continue to work.

### Environment Configuration

Copy `.env.example` to `.env` and fill in values as needed:

```bash
cp .env.example .env
```

Variables in `.env.example`:

- `GEMINI_API_KEY` *(optional for local fallback; required for live AI research)* — server-side only; never expose this with a `VITE_` prefix.
- `APP_URL` *(optional)* — hosted origin added to Vite's allowed hosts during development.

Additional optional runtime variables read by the server/tests:

- `PORT` — defaults to `3000`.
- `NODE_ENV` — set to `production` to serve static built assets from `dist/`.
- `DISABLE_HMR` — set to `true` to disable Vite HMR/watching.
- `TEST_BASE_URL` — defaults to `http://localhost:3000` for `tests/research-workflow-regression.ts`.

### Run Locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

### Build, Typecheck & Production Start

```bash
npm run build   # Builds the Vite frontend into dist/
npm run lint    # Runs TypeScript typecheck (tsc --noEmit)
npm start       # Starts Express with node server.ts
```

### Regression Tests

Run the offline/unit and SSR regression checks:

```bash
npx tsx tests/agentic-research-regression.ts
npx tsx tests/fallback-guide-regression.ts
npx tsx tests/inspect-url-workflow-regression.ts
npx tsx tests/notion-enhancements-regression.ts
```

With the local server running on port 3000, run the end-to-end research & inspection test:

```bash
npx tsx tests/research-workflow-regression.ts
```

## Research Workflow & Architecture

### Repository Structure

- `server.ts` — Express server serving API routes, Vite middleware in development, and `dist/` in production.
- `server/stages.ts` — Three-stage live research orchestration using `gemini-3.5-flash-lite` with bounded per-stage timeouts (`20s` discover, `22s` retrieve, `25s` synthesize).
- `server/discovery.ts` — Public URL safety validation, redirect-checked HTTP fetching, `.well-known` metadata discovery, sitemap / `llms.txt` candidate discovery, and link ranking.
- `server/inspector.ts` — HTML/Markdown/OpenAPI/text parser that extracts evidence-quoted OAuth facts, scopes (categorized as `oauth_scope`, `api_capability`, or `example_identifier`), approval timelines, and documented navigation links (excluding static/image/CDN assets).
- `server/agentTools.ts` — Read-only research tools and HTTP endpoint reachability probes (explicitly labelled as reachability checks, not completed OAuth transactions).
- `server/generator.ts` — Grounded guide synthesis, post-synthesis cross-checking against retrieved sources, approval gate separation, and quota/timeout fallback handling.
- `server/fallbackGuide.ts` — Deterministic no-AI fallback guide builder across inspected official documentation pages.
- `shared/` — Shared types, URL normalization, checklist/claim registry (`checklist.ts`), dynamic effort summing and Markdown export formatting (`fallbackGuide.ts`), evidence classification (`evidence.ts`), lookup matching (`lookup.ts`), and error classification (`errors.ts`).
- `src/` — React 19 + Vite + Tailwind CSS SPA (`LiveGeneratorView.tsx`, `FallbackGuideView.tsx`, `StartHereSection.tsx`, `InspectionOutcomePanel.tsx`, `GuideDetailView.tsx`, `HomeView.tsx`, `EpistemicBadge.tsx`).
- `data/guides.json` — Curated reference library (Slack, Google Drive, HubSpot).
- `tests/` — Regression test suites.

### API Endpoints

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/health` | `GET` | Server health, `aiConfigured` boolean, and curated guide count |
| `/api/guides` | `GET` | List or search curated guides from `data/guides.json` |
| `/api/guides/:slug` | `GET` | Fetch a single curated guide |
| `/api/research/discover` | `POST` | Stage 1: discover official docs, `.well-known` metadata, and ranked links |
| `/api/research/retrieve` | `POST` | Stage 2: parallel HTTP evidence retrieval and endpoint reachability probing |
| `/api/research/synthesize` | `POST` | Stage 3: grounded guide generation and claim cross-checking |
| `/api/generate-guide` | `POST` | Combined multi-turn agentic live research endpoint |
| `/api/fallback-guide` | `POST` | Deterministic no-AI fallback inspecting supplied URL + up to 5 docs pages |
| `/api/inspect-url` | `POST` | Live inspection of a single public documentation URL |
| `/api/research-pending` | `POST` | Creates an unverified research-pending checklist from a docs URL |

### Three-Stage Live Research Flow

1. **Discover (`/api/research/discover`)**: Resolves candidate official domains and docs from an app name or website URL, verifies live HTTP reachability, inspects `.well-known` metadata where available, and ranks OAuth/public-integration docs above unrelated quickstarts, personal access tokens, or MCP pages. Falls back to asking the user for an official website URL only when automatic discovery fails or identity is ambiguous.
2. **Retrieve (`/api/research/retrieve`)**: Fetches top candidate documentation pages in parallel (with bounded follow-up sitemap/`llms.txt` discovery when initial evidence is thin), extracts verbatim evidence snippets, and performs read-only reachability probes on discovered endpoints.
3. **Synthesize (`/api/research/synthesize`)**: Generates the structured onboarding guide, cross-checks every `fact` claim (steps, scopes, approval gates) against retrieved evidence URLs, downgrades unsupported claims to `unverified`, and separates mandatory approval gates from optional marketplace review windows.

## Key Product Decisions

- **Actionable guidance first**: Generated guides render immediately at the top with **Start Here**, a prominent three-column summary (**Difficulty & Reasoning**, **Estimated Engineering Effort**, and **External Approval Waiting Time (Separate)**), and setup instructions with inline source citations.
- **Progressive disclosure**: Detailed HTTP discovery results, raw page inspection panels, verification checklists, and the agent tool execution log are placed below the actionable guide and collapsed by default (`<details>` without `open`). Temporary debug traces stay collapsed inside diagnostics.
- **Single-input onboarding**: One input accepts either an application name or a website URL and starts live research automatically without forcing URL confirmation upfront. An official website URL prompt appears only when automatic discovery fails or the identity is ambiguous.
- **Evidence-based deterministic fallback**: When Gemini is unavailable, hits quota limits, or times out, users can supply an official documentation URL to build a reproducible, evidence-quoted guide without LLM calls.
- **Strict verification honesty**: Claims without retrieved supporting URLs/evidence are downgraded rather than labelled verified; engineering build effort is summed dynamically from individual task estimates and separated from external provider review timelines; HTTP probes are reported strictly as network reachability checks rather than completed OAuth flows.
- **Consistent single source of truth**: The UI guide, Copy Guide action, and Markdown export all render from the same current guide object.

## Validation Results

### Live Staged Pipeline Runs (Observed on 2026-12-26)

Actual end-to-end runs executed against the local server (`POST /api/research/discover` -> `/retrieve` -> `/synthesize`) using only the application name:

| App | Status | Duration (Discover / Retrieve / Synthesize) | Pages Inspected | Extracted Facts | Key Observations (Actual) |
| --- | --- | --- | --- | --- | --- |
| **Notion** | `success` | **10.7s** (5.7s / 2.2s / 2.9s) | 9 (`developers.notion.com` OAuth, public integration, token, rotation, credential security, marketplace pages) | 14 | Separated mandatory OAuth approval (`None`) from optional marketplace listing review (`5-10 business days`). Returned 4 steps, 3 scopes, 23 sources, 4 approval gates, 2 uncertainties. |
| **Linear** | `success` | **15.7s** (9.2s / 3.3s / 3.2s) | 5 (`linear.app/developers/oauth-2-0-authentication`, `oauth-actor-authorization`, `oauth-app-manifests`, `graphql`, plus 1 unrelated URL `www.ll.mit.edu/...`) | 12 | Discovered core OAuth docs and returned 3 steps, 13 scopes, 15 sources, 4 approval gates, 3 uncertainties. One off-domain link (`ll.mit.edu`) leaked into the retrieved set. |
| **Dropbox** | `success` | **19.7s** (12.1s / 4.1s / 3.6s) | 5 (`/da_DK/developers`, `/en_GB/developers`, `/es/developers`, `/de/developers`, `/replay`) | 0 | **Incomplete evidence coverage.** Discovery selected localized developer landing/marketing pages instead of deep OAuth documentation, extracting 0 verified facts and producing 2 uncertainties while reporting `status: "success"`. Providing a direct official docs URL is needed for verified extraction on Dropbox. |

> **Note on assumptions vs. verified tests**: The timings, page counts, and extracted fact counts above are exact measurements from the live runs executed during preparation. Effort estimates (e.g. `1-2 engineering days`) and difficulty ratings generated by the model are **estimates**, not verified vendor commitments.

### Curated Reference Library (`data/guides.json`)

| App | Difficulty | Last Verified | Confidence | Official Links | Documented Scopes | Setup Steps |
| --- | --- | --- | --- | --- | --- | --- |
| **Slack** | Moderate | `2026-12-24` | High | 14 | 5 | 6 |
| **Google Drive** | High | `2026-12-24` | High | 9 | 4 | 6 |
| **HubSpot** | Moderate | `2026-12-25` | High | 15 | 4 | 5 |

*(Slack's guide explicitly documents an unresolved policy ambiguity between its Marketplace review guide and November 2026 changelog regarding eligibility thresholds.)*

### Automated Regression Suites

All 5 suites in `tests/` ran and exited with code `0` against the current codebase:

- `tests/agentic-research-regression.ts` — Multi-turn agent tool loop, grounding downgrade when unverified, quota error handling, Markdown export parity, and SSR layout assertions.
- `tests/fallback-guide-regression.ts` — Deterministic fallback inspection, Start Here parity, dynamic effort bound summing, and guide-above-audit rendering.
- `tests/inspect-url-workflow-regression.ts` — 12 provider-agnostic URL inspection workflow assertions.
- `tests/research-workflow-regression.ts` — Live local server regression covering curated local matches, independent URL inspection, checklist attribution, and stale-state protection.
- `tests/notion-enhancements-regression.ts` — Follow-up OAuth discovery scoring, claim cross-checking, approval gate separation, static-asset link exclusion, scope categorization, and reachability-check wording.

## Known Limitations

- **Incomplete evidence coverage on name-only discovery**: As observed in the **Dropbox** run (5 localized landing/marketing pages inspected, 0 extracted facts) and **Linear** run (1 off-domain URL included), name-only discovery can miss deep OAuth reference pages when vendors serve regionalized paths, JavaScript-rendered docs, or ambiguous search results.
- **No authenticated OAuth setup automation**: OAuth Compass inspects public documentation and performs read-only endpoint reachability checks only. Creating developer accounts, registering OAuth apps, configuring redirect URIs, obtaining `client_id` / `client_secret`, submitting marketplace reviews, and approving workspace admin consent all require human intervention.
- **No live OAuth transactions or token storage**: Endpoint probes verify network reachability only; the app does not initiate authorization redirects, exchange authorization codes, or manage customer tokens.
- **No persistent database**: Curated guides are read from `data/guides.json`, and live research sessions live in browser `sessionStorage`.
- **Bot protection & JS-rendered docs**: Static HTTP fetching cannot execute client-side JavaScript or bypass login walls/bot challenges; such pages are flagged as navigation links or unverified rather than scraped or invented.
- **Vendor policy drift**: Official documentation and review timelines change frequently; always confirm final scopes, pricing tiers, and review requirements directly in the vendor's developer portal.

## Security Notes

- **Secrets stay server-side**: `GEMINI_API_KEY` is read only via `process.env.GEMINI_API_KEY` on the Express server (`server.ts`, `server/stages.ts`, `server/generator.ts`, `server/fallbackGuide.ts`). No secrets are prefixed with `VITE_` or exposed to the browser.
- **Git hygiene**: `.gitignore` excludes `.env*` while keeping `.env.example` tracked; only `.env.example` (with placeholder values) is present in the project root.
- **Outbound URL validation**: Server-side fetching validates URLs via `validateSafePublicUrl` in `server/discovery.ts`, restricting schemes to `http:` / `https:` and blocking loopback, localhost, link-local, and private IP ranges (including across redirects).
- **Safe rendering**: UI external links pass through `safeExternalHref`, and the codebase uses React bindings with no `dangerouslySetInnerHTML`, `innerHTML`, `eval`, or shell execution.
- **Dependency audit**: `bun audit` checked 258 packages and reported 0 vulnerabilities.
