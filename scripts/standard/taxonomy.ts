// scripts/standard/taxonomy.ts
/**
 * Carga tipada de data/standard-taxonomy.json (catalogo cerrado de arquetipos y mecanicas de Standard).
 * Es la fuente de verdad del formato de registro: std__<archetypeSlug>__<mechanicSlug>.
 */

import fs from 'fs';
import path from 'path';

export type TaxonomyArchetype = {
  slug: string;
  name: string;
  description: string;
  metaKeywords: string[];
};

export type MechanicPattern = { re: string; w: number };

export type TaxonomyMechanic = {
  slug: string;
  name: string;
  patterns: MechanicPattern[];
  typeMatch?: MechanicPattern;
  colorCountMin?: number;
};

export type StandardTaxonomy = {
  version: number;
  format: 'standard';
  recordIdPrefix: string;
  generalMechanic: string;
  archetypes: TaxonomyArchetype[];
  mechanics: TaxonomyMechanic[];
};

export const TAXONOMY_FILE = path.join(__dirname, '..', '..', 'data', 'standard-taxonomy.json');

export function loadTaxonomy(): StandardTaxonomy {
  return JSON.parse(fs.readFileSync(TAXONOMY_FILE, 'utf8')) as StandardTaxonomy;
}

export function recordId(taxonomy: StandardTaxonomy, archetypeSlug: string, mechanicSlug: string): string {
  return `${taxonomy.recordIdPrefix}__${archetypeSlug}__${mechanicSlug}`;
}

export const BASIC_LAND_NAMES = new Set([
  'plains',
  'island',
  'swamp',
  'mountain',
  'forest',
  'wastes',
  'snow-covered plains',
  'snow-covered island',
  'snow-covered swamp',
  'snow-covered mountain',
  'snow-covered forest',
]);
