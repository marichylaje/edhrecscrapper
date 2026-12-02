// scripts/compile-standard-synergies.ts
/**
 * Genera data/standard-synergies.json a partir de:
 *  - Scryfall Oracle Cards (bulk): pool estrictamente legalities.standard === "legal"
 *  - data/standard-meta.json (MTGGoldfish) para bonificar cartas realmente jugadas
 *  - data/standard-taxonomy.json (arquetipos x mecanicas)
 *
 * Un registro por (arquetipo, mecanica) mas uno `<arquetipo>__general`.
 */

import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import axios from 'axios';
import { gunzipSync } from 'zlib';
import type { StandardMeta } from './scrapeStandardMeta';
import {
  PoolCard,
  ScoredCard,
  classifyArchetype,
  defaultCopies,
  isSideboardCard,
  scoreForRecord,
  synergyFromScore,
} from './standard/scoring';
import { BASIC_LAND_NAMES, StandardTaxonomy, loadTaxonomy, recordId } from './standard/taxonomy';

const DATA_DIR = path.join(__dirname, '..', 'data');
const META_FILE = path.join(DATA_DIR, 'standard-meta.json');
const OUTPUT_FILE = path.join(DATA_DIR, 'standard-synergies.json');
const SCRYFALL_BULK_INFO_URL = 'https://api.scryfall.com/bulk-data';

const NONLAND_TARGET = 112;
const LAND_TARGET = 22;
const MAX_SIDEBOARD_ROLE = 18;
// Metadata de Pinecone admite 40 KB por vector; dejamos margen
const MAX_CARDS_BYTES = 38_000;
const COLOR_QUOTA = 10;
const COLORLESS_QUOTA = 6;
const MULTICOLOR_QUOTA = 10;
const NON_ASSIGNED_META_FACTOR = 0.35;

type ScryfallFace = {
  name?: string;
  mana_cost?: string;
  type_line?: string;
  oracle_text?: string;
  colors?: string[];
};

type ScryfallOracleCard = {
  id?: string;
  oracle_id?: string;
  name?: string;
  layout?: string;
  mana_cost?: string;
  cmc?: number;
  type_line?: string;
  oracle_text?: string;
  colors?: string[];
  produced_mana?: string[];
  rarity?: string;
  legalities?: Record<string, string>;
  card_faces?: ScryfallFace[];
};

export type OutputCard = {
  name: string;
  scryfallId: string;
  oracleId: string;
  typeLine: string;
  manaCost: string;
  colors: string[];
  isLand: boolean;
  synergy: number;
  avgCopies: number;
  role: 'main' | 'sideboard';
  // Solo tierras: colores de mana que produce (para filtrar por identidad de color en el backend)
  produces?: string[];
};

export type OutputRecord = {
  id: string;
  archetype: string;
  mechanic: string;
  cards: OutputCard[];
};

const EXCLUDED_LAYOUTS = new Set(['token', 'double_faced_token', 'emblem', 'art_series', 'vanguard', 'scheme', 'planar']);

const frontFace = (name: string) => name.split(' // ')[0].trim();

async function loadStandardPool(): Promise<PoolCard[]> {
  const cacheFile = path.join(DATA_DIR, 'scryfall-oracle-cards.cache.jsonl');
  let rawText: string;

  if (existsSync(cacheFile) && process.env.STANDARD_REFRESH_BULK !== 'true') {
    console.log('Usando bulk de Scryfall en cache local');
    rawText = await fs.readFile(cacheFile, 'utf-8');
  } else {
    console.log('Obteniendo URL del Bulk Data de Scryfall...');
    const info = await axios.get<{ data: Array<{ type: string; download_uri?: string; jsonl_download_uri?: string }> }>(
      SCRYFALL_BULK_INFO_URL,
    );
    const oracleBulk = info.data.data.find(item => item.type === 'oracle_cards');
    const url = oracleBulk?.jsonl_download_uri ?? oracleBulk?.download_uri;
    if (!url) throw new Error('No se encontro "oracle_cards" en la metadata de Scryfall.');

    console.log('Descargando Oracle Cards...');
    const bulk = await axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer' });
    const buffer = Buffer.from(bulk.data);
    rawText = url.endsWith('.gz') ? gunzipSync(buffer).toString('utf-8') : buffer.toString('utf-8');
    // El bulk "download_uri" clasico es un unico array JSON; lo normalizamos a una linea por carta
    if (rawText.trimStart().startsWith('[')) {
      const parsed = JSON.parse(rawText) as ScryfallOracleCard[];
      rawText = parsed.map(card => JSON.stringify(card)).join('\n');
    }
    await fs.writeFile(cacheFile, rawText, 'utf-8');
  }

  const pool: PoolCard[] = [];
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const card = JSON.parse(trimmed) as ScryfallOracleCard;
    if (card.legalities?.standard !== 'legal') continue;
    if (!card.id || !card.oracle_id || !card.name) continue;
    if (card.layout && EXCLUDED_LAYOUTS.has(card.layout)) continue;

    const faces = card.card_faces ?? [];
    const front = faces[0];
    const typeLine = front?.type_line ?? card.type_line ?? '';
    if (/\bbasic\b/i.test(typeLine)) continue;

    const name = frontFace(card.name);
    const rawText2 = (faces.length > 0 ? faces.map(f => f.oracle_text ?? '').join('\n') : card.oracle_text ?? '').toLowerCase();
    const escapedName = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const text = rawText2.replace(new RegExp(escapedName, 'g'), '~');

    pool.push({
      name,
      scryfallId: card.id,
      oracleId: card.oracle_id,
      typeLine,
      manaCost: front?.mana_cost ?? card.mana_cost ?? '',
      colors: card.colors ?? front?.colors ?? [],
      isLand: /\bland\b/i.test(typeLine),
      cmc: card.cmc ?? 0,
      text,
      producedMana: card.produced_mana ?? [],
      rarity: card.rarity ?? 'common',
      legendary: /\blegendary\b/i.test(typeLine),
    });
  }
  console.log(`Pool Standard legal: ${pool.length} cartas`);
  return pool;
}

type MetaEntry = {
  percent: number;
  copies: number;
  weight: number;
  sideboardWeight: number;
  mainWeight: number;
};

// metaByArchetype[archSlug].get(oracleId) = datos agregados de mazos reales asignados a ese arquetipo
type MetaIndex = {
  byArchetype: Map<string, Map<string, MetaEntry>>;
  global: Map<string, MetaEntry>;
  assignments: Array<{ name: string; archetype: string }>;
};

function lookupKeys(name: string): string[] {
  const lowered = name.toLowerCase().trim();
  return [lowered, frontFace(lowered)];
}

function buildMetaIndex(meta: StandardMeta | null, pool: PoolCard[], taxonomy: StandardTaxonomy): MetaIndex {
  const index: MetaIndex = { byArchetype: new Map(), global: new Map(), assignments: [] };
  if (!meta) return index;

  const byName = new Map<string, PoolCard>();
  for (const card of pool) byName.set(card.name.toLowerCase(), card);
  const find = (name: string) => lookupKeys(name).map(key => byName.get(key)).find(Boolean);

  const add = (target: Map<string, MetaEntry>, oracleId: string, percent: number, copies: number, weight: number, sideboard: boolean) => {
    const entry = target.get(oracleId) ?? { percent: 0, copies: 0, weight: 0, sideboardWeight: 0, mainWeight: 0 };
    entry.percent = Math.max(entry.percent, percent);
    entry.copies += copies * weight;
    entry.weight += weight;
    if (sideboard) entry.sideboardWeight += weight;
    else entry.mainWeight += weight;
    target.set(oracleId, entry);
  };

  for (const archetype of meta.archetypes) {
    const resolved = archetype.cards
      .map(card => ({ meta: card, pool: find(card.name) }))
      .filter((entry): entry is { meta: typeof entry.meta; pool: PoolCard } => Boolean(entry.pool));
    const mainCards = resolved.filter(entry => !entry.meta.sideboard);
    const total = mainCards.length || 1;
    const stats = {
      avgCmc: mainCards.reduce((sum, entry) => sum + entry.pool.cmc, 0) / total,
      creatureShare: mainCards.filter(entry => /creature/i.test(entry.pool.typeLine)).length / total,
      interactionShare:
        mainCards.filter(entry => /counter target|destroy target|exile target|destroy all/.test(entry.pool.text)).length / total,
    };
    const slug = classifyArchetype(taxonomy, archetype.name, stats);
    index.assignments.push({ name: archetype.name, archetype: slug });

    const weight = Math.max(archetype.metaPercent, 0.5);
    const target = index.byArchetype.get(slug) ?? new Map<string, MetaEntry>();
    index.byArchetype.set(slug, target);
    for (const entry of resolved) {
      add(target, entry.pool.oracleId, entry.meta.percentOfDecks, entry.meta.avgCopies, weight, entry.meta.sideboard);
      add(index.global, entry.pool.oracleId, entry.meta.percentOfDecks, entry.meta.avgCopies, weight, entry.meta.sideboard);
    }
  }
  return index;
}

function metaScore(index: MetaIndex, archetypeSlug: string, oracleId: string): number {
  const own = index.byArchetype.get(archetypeSlug)?.get(oracleId);
  if (own) return Math.min(1, own.percent / 100);
  const global = index.global.get(oracleId);
  return global ? Math.min(1, (global.percent / 100) * NON_ASSIGNED_META_FACTOR) : 0;
}

function metaCopies(index: MetaIndex, archetypeSlug: string, oracleId: string): number | null {
  const entry = index.byArchetype.get(archetypeSlug)?.get(oracleId) ?? index.global.get(oracleId);
  if (!entry || entry.weight === 0) return null;
  return Math.max(1, Math.min(4, Math.round(entry.copies / entry.weight)));
}

function isMetaSideboard(index: MetaIndex, archetypeSlug: string, oracleId: string): boolean {
  const entry = index.byArchetype.get(archetypeSlug)?.get(oracleId) ?? index.global.get(oracleId);
  return Boolean(entry && entry.sideboardWeight > entry.mainWeight);
}

function toOutputCard(scored: ScoredCard, index: MetaIndex, archetypeSlug: string): OutputCard {
  const { card } = scored;
  const sideboard = isMetaSideboard(index, archetypeSlug, card.oracleId) || isSideboardCard(card);
  return {
    name: card.name,
    scryfallId: card.scryfallId,
    oracleId: card.oracleId,
    typeLine: card.typeLine,
    manaCost: card.manaCost,
    colors: card.colors,
    isLand: card.isLand,
    synergy: synergyFromScore(scored.score),
    avgCopies: metaCopies(index, archetypeSlug, card.oracleId) ?? defaultCopies(card),
    role: sideboard ? 'sideboard' : 'main',
    ...(card.isLand ? { produces: card.producedMana } : {}),
  };
}

// Garantiza diversidad de colores para que el filtro por colores del backend no deje el pool vacio
function selectNonLands(sorted: ScoredCard[]): ScoredCard[] {
  const chosen = new Set<ScoredCard>();
  const takeWhere = (predicate: (card: PoolCard) => boolean, quota: number) => {
    let taken = 0;
    for (const scored of sorted) {
      if (taken >= quota) break;
      if (!chosen.has(scored) && predicate(scored.card)) {
        chosen.add(scored);
        taken++;
      }
    }
  };
  for (const color of ['W', 'U', 'B', 'R', 'G']) {
    takeWhere(card => card.colors.length === 1 && card.colors[0] === color, COLOR_QUOTA);
  }
  takeWhere(card => card.colors.length === 0, COLORLESS_QUOTA);
  takeWhere(card => card.colors.length >= 2, MULTICOLOR_QUOTA);
  for (const scored of sorted) {
    if (chosen.size >= NONLAND_TARGET) break;
    chosen.add(scored);
  }

  // Maximo de cartas con rol sideboard para no vaciar el mainboard
  const result = sorted.filter(scored => chosen.has(scored));
  let sideboardSeen = 0;
  return result.filter(scored => {
    if (!isSideboardCard(scored.card)) return true;
    sideboardSeen++;
    return sideboardSeen <= MAX_SIDEBOARD_ROLE;
  });
}

function fitBytes(cards: OutputCard[]): OutputCard[] {
  const list = [...cards];
  const size = () => Buffer.byteLength(JSON.stringify(list), 'utf8');
  while (list.length > 0 && size() > MAX_CARDS_BYTES) {
    const lastNonLand = [...list].reverse().find(card => !card.isLand);
    const target = lastNonLand ?? list[list.length - 1];
    list.splice(list.lastIndexOf(target), 1);
  }
  return list;
}

function buildRecord(params: {
  taxonomy: StandardTaxonomy;
  archetypeSlug: string;
  mechanicSlug: string;
  pool: PoolCard[];
  index: MetaIndex;
}): OutputRecord {
  const { taxonomy, archetypeSlug, mechanicSlug, pool, index } = params;
  const mechanic = taxonomy.mechanics.find(item => item.slug === mechanicSlug) ?? null;

  const scored = pool.map(card =>
    scoreForRecord({ card, archetypeSlug, mechanic, meta: metaScore(index, archetypeSlug, card.oracleId) }),
  );
  const byScore = (a: ScoredCard, b: ScoredCard) => b.score - a.score || a.card.name.localeCompare(b.card.name);

  const nonLands = selectNonLands(scored.filter(item => !item.card.isLand).sort(byScore));
  const lands = scored
    .filter(item => item.card.isLand)
    .sort(byScore)
    .slice(0, LAND_TARGET);

  const cards = [...nonLands, ...lands]
    .sort(byScore)
    .map(item => toOutputCard(item, index, archetypeSlug));

  return {
    id: recordId(taxonomy, archetypeSlug, mechanicSlug),
    archetype: archetypeSlug,
    mechanic: mechanicSlug,
    cards: fitBytes(cards),
  };
}

async function main() {
  const taxonomy = loadTaxonomy();
  const pool = (await loadStandardPool()).filter(card => !BASIC_LAND_NAMES.has(card.name.toLowerCase()));

  let meta: StandardMeta | null = null;
  if (existsSync(META_FILE)) {
    meta = JSON.parse(await fs.readFile(META_FILE, 'utf-8')) as StandardMeta;
  } else {
    console.warn('data/standard-meta.json no existe: se compila solo con heuristicas (ejecuta scrape:standard).');
  }
  const index = buildMetaIndex(meta, pool, taxonomy);
  for (const assignment of index.assignments) {
    console.log(`Meta: ${assignment.name} -> ${assignment.archetype}`);
  }

  const records: OutputRecord[] = [];
  for (const archetype of taxonomy.archetypes) {
    const mechanicSlugs = [...taxonomy.mechanics.map(item => item.slug), taxonomy.generalMechanic];
    for (const mechanicSlug of mechanicSlugs) {
      const record = buildRecord({ taxonomy, archetypeSlug: archetype.slug, mechanicSlug, pool, index });
      records.push(record);
    }
  }

  const tooSmall = records.filter(record => record.cards.length < 100);
  if (tooSmall.length > 0) {
    throw new Error(`Registros con menos de 100 cartas: ${tooSmall.map(r => r.id).join(', ')}`);
  }

  await fs.writeFile(
    OUTPUT_FILE,
    JSON.stringify({ generatedAt: new Date().toISOString(), taxonomyVersion: taxonomy.version, records }),
    'utf-8',
  );
  const sizes = records.map(record => record.cards.length);
  console.log(
    `Guardado ${OUTPUT_FILE}: ${records.length} registros, cartas por registro min=${Math.min(...sizes)} max=${Math.max(...sizes)}`,
  );
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
