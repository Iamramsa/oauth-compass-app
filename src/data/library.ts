import guidesData from '../../data/guides.json';
import type { IntegrationGuide } from '../../shared/types';
import { filterLocalGuides, matchLocalGuide } from '../../shared/lookup';

export const LOCAL_GUIDES: IntegrationGuide[] = guidesData as IntegrationGuide[];

export function findLocalGuide(query: string): IntegrationGuide | null {
  return matchLocalGuide(LOCAL_GUIDES, query);
}

export function searchLocalGuides(query: string): IntegrationGuide[] {
  return filterLocalGuides(LOCAL_GUIDES, query);
}
