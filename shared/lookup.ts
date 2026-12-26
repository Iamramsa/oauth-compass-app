import type { IntegrationGuide } from './types.ts';

const STRIP_WORDS = new Set([
  'oauth',
  'api',
  'integration',
  'integrations',
  'guide',
  'app',
  'apps',
  'connect',
  'connector'
]);

export function normalizeAppQuery(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/[^a-z0-9.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripNoiseWords(normalized: string): string {
  const parts = normalized.split(' ').filter((token) => token && !STRIP_WORDS.has(token));
  return parts.join(' ').trim();
}

export function matchLocalGuide(
  guides: IntegrationGuide[],
  rawQuery: string
): IntegrationGuide | null {
  const normalized = normalizeAppQuery(rawQuery);
  if (!normalized) return null;

  const core = stripNoiseWords(normalized);
  const candidates = core && core !== normalized ? [normalized, core] : [normalized];

  for (const candidate of candidates) {
    for (const guide of guides) {
      const slugNorm = normalizeAppQuery(guide.slug);
      const nameNorm = normalizeAppQuery(guide.name);
      const aliasNorms = (guide.aliases ?? []).map(normalizeAppQuery);

      if (
        candidate === slugNorm ||
        candidate === nameNorm ||
        aliasNorms.includes(candidate)
      ) {
        return guide;
      }
    }
  }

  return null;
}

export function filterLocalGuides(
  guides: IntegrationGuide[],
  rawQuery: string
): IntegrationGuide[] {
  const q = normalizeAppQuery(rawQuery);
  if (!q) return guides;

  const core = stripNoiseWords(q);
  const exactTerm = core || q;

  return guides.filter((g) => {
    const searchable = [
      g.name,
      g.slug,
      ...(g.aliases ?? []),
      g.category,
      g.tagline,
      g.difficulty,
      ...g.scopes.map((s) => s.scope),
      ...g.scopes.map((s) => s.purpose),
      ...g.blockers.map((b) => b.title)
    ]
      .join(' ')
      .toLowerCase();

    return searchable.includes(q) || searchable.includes(exactTerm);
  });
}
