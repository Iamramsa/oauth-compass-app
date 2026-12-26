import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import type { IntegrationGuide } from './shared/types.ts';
import { filterLocalGuides, matchLocalGuide } from './shared/lookup.ts';
import { classifyLiveResearchError } from './shared/errors.ts';
import { createResearchPendingGuide, generateLiveGuide } from './server/generator.ts';
import {
  runStageDiscoverDocs,
  runStageRetrieveEvidence,
  runStageSynthesizeGuide
} from './server/stages.ts';
import { generateEvidenceBasedFallbackGuide } from './server/fallbackGuide.ts';
import { inspectDocumentationUrl } from './server/inspector.ts';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

async function loadGuides(): Promise<IntegrationGuide[]> {
  const dataPath = path.resolve(process.cwd(), 'data/guides.json');
  const raw = await fs.readFile(dataPath, 'utf8');
  return JSON.parse(raw) as IntegrationGuide[];
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '512kb' }));

  app.get('/api/health', async (_req, res) => {
    try {
      const guides = await loadGuides();
      res.json({
        ok: true,
        aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        curatedGuideCount: guides.length
      });
    } catch {
      res.status(500).json({ ok: false, aiConfigured: false, curatedGuideCount: 0 });
    }
  });

  app.get('/api/guides', async (req, res) => {
    try {
      const guides = await loadGuides();
      const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
      return res.json(filterLocalGuides(guides, q));
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load integration guides.'
      });
    }
  });

  app.get('/api/guides/:slug', async (req, res) => {
    const slug = typeof req.params.slug === 'string' ? req.params.slug.trim() : '';
    if (!slug || !/^[a-z0-9-]+$/i.test(slug)) {
      return res.status(400).json({ error: 'Invalid guide identifier.' });
    }
    try {
      const guides = await loadGuides();
      const guide = guides.find((g) => g.slug === slug);
      if (!guide) {
        return res.status(404).json({ error: `Guide "${slug}" not found.` });
      }
      return res.json(guide);
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load guide.'
      });
    }
  });

  // Reserved strictly for applications NOT present in the local integration library.
  app.post('/api/generate-guide', async (req, res) => {
    const rawName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const rawWebsite =
      typeof req.body?.websiteUrl === 'string' ? req.body.websiteUrl.trim() : undefined;

    if (!rawName || rawName.length > 120) {
      return res.status(400).json({ error: 'Please provide an application name (up to 120 characters).' });
    }

    if (rawWebsite && rawWebsite.length > 500) {
      return res.status(400).json({ error: 'Website URL must be 500 characters or fewer.' });
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.on('aborted', onClose);
    res.on('close', onClose);

    try {
      const guides = await loadGuides();
      const matched = matchLocalGuide(guides, rawName);
      if (matched) {
        return res.json({
          status: 'local_match',
          aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
          message: `Loaded the ${matched.name} guide directly from the local library without calling external AI services.`,
          discovery: null,
          guide: null,
          localGuide: matched
        });
      }

      const result = await generateLiveGuide(rawName, rawWebsite, {
        signal: abortController.signal
      });
      if (res.writableEnded || req.aborted) return;
      return res.json(result);
    } catch (err) {
      if (res.writableEnded || req.aborted) return;
      const classified = classifyLiveResearchError(err);
      return res.json({
        status: 'unavailable',
        aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        errorReason: classified.reason,
        message: classified.message,
        discovery: null,
        guide: null
      });
    } finally {
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  });

  // Stage 1: Documentation Discovery (name-only candidate hypothesis + live HTTP verification + doc link ranking)
  app.post('/api/research/discover', async (req, res) => {
    const rawName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const rawWebsite =
      typeof req.body?.websiteUrl === 'string' ? req.body.websiteUrl.trim() : undefined;

    if (!rawName || rawName.length > 120) {
      return res.status(400).json({ error: 'Please provide an application name (up to 120 characters).' });
    }
    if (rawWebsite && rawWebsite.length > 500) {
      return res.status(400).json({ error: 'Website URL must be 500 characters or fewer.' });
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.on('aborted', onClose);
    res.on('close', onClose);

    try {
      const guides = await loadGuides();
      const matched = matchLocalGuide(guides, rawName);
      if (matched) {
        return res.json({
          status: 'local_match',
          appName: matched.name,
          aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
          message: `Loaded the ${matched.name} guide directly from the local library without calling external AI services.`,
          discovery: null,
          docUrlsToInspect: [],
          verifiedUrls: [],
          trace: [],
          localGuide: matched
        });
      }

      const stage1 = await runStageDiscoverDocs(rawName, rawWebsite, {
        signal: abortController.signal
      });
      if (res.writableEnded || req.aborted) return;
      return res.json(stage1);
    } catch (err) {
      if (res.writableEnded || req.aborted) return;
      const classified = classifyLiveResearchError(err);
      return res.json({
        status: 'unavailable',
        appName: rawName,
        aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        errorReason: classified.reason,
        message: classified.message,
        discovery: null,
        docUrlsToInspect: [],
        verifiedUrls: [],
        trace: []
      });
    } finally {
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  });

  // Stage 2: Parallel HTTP Evidence Retrieval & Setup Capability Probing
  app.post('/api/research/retrieve', async (req, res) => {
    const rawName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const rawWebsite =
      typeof req.body?.websiteUrl === 'string' ? req.body.websiteUrl.trim() : undefined;

    if (!rawName || rawName.length > 120) {
      return res.status(400).json({ error: 'Please provide an application name (up to 120 characters).' });
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.on('aborted', onClose);
    res.on('close', onClose);

    try {
      const stage2 = await runStageRetrieveEvidence(
        {
          appName: rawName,
          websiteUrl: rawWebsite,
          discovery: req.body?.discovery ?? null,
          docUrlsToInspect: Array.isArray(req.body?.docUrlsToInspect)
            ? req.body.docUrlsToInspect
            : [],
          verifiedUrls: Array.isArray(req.body?.verifiedUrls) ? req.body.verifiedUrls : [],
          trace: Array.isArray(req.body?.trace) ? req.body.trace : []
        },
        { signal: abortController.signal }
      );
      if (res.writableEnded || req.aborted) return;
      return res.json(stage2);
    } catch (err) {
      if (res.writableEnded || req.aborted) return;
      const classified = classifyLiveResearchError(err);
      return res.status(classified.statusCode ?? 500).json({
        error: classified.message,
        errorReason: classified.reason
      });
    } finally {
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  });

  // Stage 3: Single-Shot Grounded Guide Synthesis
  app.post('/api/research/synthesize', async (req, res) => {
    const rawName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const rawWebsite =
      typeof req.body?.websiteUrl === 'string' ? req.body.websiteUrl.trim() : undefined;

    if (!rawName || rawName.length > 120) {
      return res.status(400).json({ error: 'Please provide an application name (up to 120 characters).' });
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.on('aborted', onClose);
    res.on('close', onClose);

    try {
      const stage3 = await runStageSynthesizeGuide(
        {
          appName: rawName,
          websiteUrl: rawWebsite,
          discovery: req.body?.discovery ?? null,
          inspectionsByUrl: req.body?.inspectionsByUrl ?? {},
          setupProbe: req.body?.setupProbe ?? null,
          verifiedUrls: Array.isArray(req.body?.verifiedUrls) ? req.body.verifiedUrls : [],
          trace: Array.isArray(req.body?.trace) ? req.body.trace : []
        },
        { signal: abortController.signal }
      );
      if (res.writableEnded || req.aborted) return;
      return res.json(stage3);
    } catch (err) {
      if (res.writableEnded || req.aborted) return;
      const classified = classifyLiveResearchError(err);
      return res.json({
        status: req.body?.discovery ? 'discovery_only' : 'unavailable',
        aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        errorReason: classified.reason,
        message: classified.message,
        discovery: req.body?.discovery ?? null,
        guide: null,
        ...(req.body?.inspectionsByUrl ? { inspectionsByUrl: req.body.inspectionsByUrl } : {})
      });
    } finally {
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  });

  // No-AI fallback: save an official documentation URL as a clearly labelled research-pending reference.
  app.post('/api/research-pending', async (req, res) => {
    const rawName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const rawDocsUrl =
      typeof req.body?.documentationUrl === 'string' ? req.body.documentationUrl.trim() : '';

    if (!rawName || rawName.length > 120) {
      return res.status(400).json({ error: 'Please provide an application name (up to 120 characters).' });
    }

    if (!rawDocsUrl || rawDocsUrl.length > 500) {
      return res.status(400).json({ error: 'Please enter a valid official documentation URL (up to 500 characters).' });
    }

    try {
      const result = await createResearchPendingGuide(rawName, rawDocsUrl);
      return res.json(result);
    } catch (err) {
      return res.status(400).json({
        error:
          err instanceof Error
            ? err.message
            : 'Please enter a valid public http:// or https:// documentation URL.'
      });
    }
  });

  // No-AI evidence-based fallback: automatically inspect the supplied URL plus up to 5 additional
  // relevant official documentation pages and return a deterministic onboarding guide.
  app.post('/api/fallback-guide', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    const rawName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const rawDocsUrl =
      typeof req.body?.documentationUrl === 'string' ? req.body.documentationUrl.trim() : '';

    if (!rawName || rawName.length > 120) {
      return res.status(400).json({ error: 'Please provide an application name (up to 120 characters).' });
    }

    if (!rawDocsUrl || rawDocsUrl.length > 500) {
      return res.status(400).json({ error: 'Please enter a valid official documentation URL (up to 500 characters).' });
    }

    try {
      const result = await generateEvidenceBasedFallbackGuide(rawName, rawDocsUrl);
      if (res.writableEnded || req.aborted) return;
      return res.json(result);
    } catch (err) {
      if (res.writableEnded || req.aborted) return;
      const message =
        err instanceof Error
          ? err.message
          : 'Please enter a valid public http:// or https:// documentation URL.';
      const status = /private|local|embedded|only http|invalid url|resolved host/i.test(message)
        ? 400
        : 422;
      return res.status(status).json({ error: message });
    }
  });

  // Retrieve and parse a specific documentation URL to extract evidence-backed OAuth facts.
  app.post('/api/inspect-url', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    const rawName = typeof req.body?.appName === 'string' ? req.body.appName.trim() : '';
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const rawRequestId =
      typeof req.body?.requestId === 'string' && req.body.requestId.trim()
        ? req.body.requestId.trim().slice(0, 80)
        : undefined;
    if (rawRequestId) {
      res.setHeader('X-Request-Id', rawRequestId);
    }

    if (!rawName || rawName.length > 120) {
      return res.status(400).json({ error: 'Please specify an application name before inspecting a URL.' });
    }

    if (!rawUrl || rawUrl.length > 500) {
      return res.status(400).json({ error: 'Please provide a valid public documentation URL (up to 500 characters).' });
    }

    try {
      const result = await inspectDocumentationUrl(rawName, rawUrl, rawRequestId);
      return res.json(result);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Unable to retrieve or parse that documentation URL.';
      const status = /private|local|embedded|only http|invalid url/i.test(message) ? 400 : 422;
      return res.status(status).json({ error: message });
    }
  });

  if (IS_PROD) {
    const clientDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(clientDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(clientDir, 'index.html'));
    });
  } else {
    const allowedHosts = ['.run.app', 'localhost', '127.0.0.1'];
    if (process.env.APP_URL) {
      try {
        const appHost = new URL(process.env.APP_URL).hostname;
        if (appHost && !allowedHosts.includes(appHost)) {
          allowedHosts.push(appHost);
        }
      } catch {
        // Ignore malformed APP_URL
      }
    }

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts
      },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`OAuth Compass running at http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start OAuth Compass server:', err);
  process.exit(1);
});
