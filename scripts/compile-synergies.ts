// scripts/compile-synergies.ts
/**
 * Lee JSONs de data/commanders y genera data/commander-synergies.json
 * Resolviendo IDs mediante la descarga inicial del Bulk Data para evitar Rate Limits (429).
 */

import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import axios from 'axios';
import { gunzipSync } from 'zlib';

const COMMANDERS_DIR = path.join(__dirname, '..', 'data', 'commanders');
const OUTPUT_FILE = path.join(__dirname, '..', 'data', 'commander-synergies.json');
const SCRYFALL_BULK_INFO_URL = 'https://api.scryfall.com/bulk-data';

type CardEntry = {
  name: string;
  synergy: number | null;
  deckCount: number | null;
  percent?: number | null;
  lift?: number | null;
  category?: string | null;
};

type InputData = {
  slug: string;
  cards: CardEntry[];
};

type OutputCard = {
  name: string;
  synergy: number;
  deckCount: number;
  inclusion?: number; // % de mazos del comandante que juegan la carta
  lift?: number;
  cat?: string; // código de categoría EDHREC (ma, ul, cr, ...)
  staple?: true; // viene del grupo de alta inclusión, no del de sinergia
};

type OutputRow = {
  id: string;
  commander: string;
  partner: string | null;
  cards: OutputCard[];
};

const SYNERGY_POOL_SIZE = 100;
const STAPLE_POOL_SIZE = 30;
const STAPLE_MIN_INCLUSION = 30;
const MIN_DECKS_FOR_SYNERGY = 3;
const BASIC_LANDS = new Set(['plains', 'island', 'swamp', 'mountain', 'forest', 'wastes']);

const frontFace = (name: string) => name.split(' // ')[0].trim();

// Sinergia ponderada por confianza: un synergy alto con pocos mazos es ruido.
const confidence = (c: CardEntry) => (c.synergy ?? 0) * Math.log10(2 + (c.deckCount ?? 0));

function toOutputCard(c: CardEntry, staple = false): OutputCard {
  const out: OutputCard = {
    name: frontFace(c.name),
    synergy: c.synergy as number,
    deckCount: c.deckCount ?? 0,
  };
  if (typeof c.percent === 'number') out.inclusion = c.percent;
  if (typeof c.lift === 'number') out.lift = c.lift;
  if (c.category) out.cat = c.category;
  if (staple) out.staple = true;
  return out;
}

/**
 * Selecciona hasta 100 cartas de sinergia (synergy > 0, ponderadas por nº de mazos)
 * más hasta 30 "staples" por inclusión que no entraron en el primer grupo.
 * Deduplica por cara frontal (EDHREC mezcla "A" y "A // B").
 */
function selectCards(allCards: CardEntry[]): OutputCard[] {
  const byFront = new Map<string, CardEntry>();
  for (const c of allCards) {
    if (!c?.name || typeof c.synergy !== 'number') continue;
    const key = frontFace(c.name).toLowerCase();
    const prev = byFront.get(key);
    if (!prev || (c.synergy ?? -Infinity) > (prev.synergy ?? -Infinity)) byFront.set(key, c);
  }
  const unique = [...byFront.values()];

  const positive = unique.filter((c) => (c.synergy ?? 0) > 0);
  const confident = positive.filter((c) => (c.deckCount ?? 0) >= MIN_DECKS_FOR_SYNERGY);
  // Comandantes de nicho: si casi no hay cartas con mazos suficientes, no exigir el mínimo
  const synergyBase = confident.length >= 8 ? confident : positive;
  const synergyPick = synergyBase.sort((a, b) => confidence(b) - confidence(a)).slice(0, SYNERGY_POOL_SIZE);

  const picked = new Set(synergyPick.map((c) => frontFace(c.name).toLowerCase()));
  const staplePick = unique
    .filter((c) => !picked.has(frontFace(c.name).toLowerCase()))
    .filter((c) => !BASIC_LANDS.has(frontFace(c.name).toLowerCase()))
    .filter((c) => (c.percent ?? 0) >= STAPLE_MIN_INCLUSION)
    .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))
    .slice(0, STAPLE_POOL_SIZE);

  return [...synergyPick.map((c) => toOutputCard(c)), ...staplePick.map((c) => toOutputCard(c, true))];
}

type ScryfallBulkInfoItem = {
  type: string;
  name?: string;
  download_uri?: string;
  jsonl_download_uri?: string;
};

type ScryfallOracleCard = {
  name?: string;
  id?: string;
  oracle_id?: string;
  card_faces?: { oracle_id?: string }[];
};

// Mapa en memoria: Nombre de la carta (minúsculas) -> Scryfall oracle_id.
// Se usa oracle_id (estable entre impresiones y entre versiones del bulk) y no `id`,
// que es el de una impresión arbitraria y puede cambiar de un bulk a otro.
const scryfallIdMap = new Map<string, string>();

/**
 * Descarga el Bulk Data de "Oracle Cards" de Scryfall y mapea todos los IDs en memoria.
 * Soporta tanto el esquema antiguo con download_uri como el actual con jsonl_download_uri.
 */
async function loadScryfallIdMapInMemory() {
  console.log('🔍 Obteniendo URL del Bulk Data de Scryfall...');
  const infoRes = await axios.get<{ data: ScryfallBulkInfoItem[] }>(SCRYFALL_BULK_INFO_URL);
  const oracleBulk = infoRes.data.data.find(
    (item) => item.type === 'oracle_cards' || item.name?.toLowerCase() === 'oracle cards'
  );
  const downloadUrl = oracleBulk?.jsonl_download_uri ?? oracleBulk?.download_uri;

  if (!downloadUrl) {
    throw new Error('No se pudo encontrar el archivo "oracle_cards" en la metadata de Scryfall.');
  }

  console.log(`📥 Descargando catálogo completo de Scryfall (Oracle Cards)...`);
  const bulkRes = await axios.get<ArrayBuffer>(downloadUrl, { responseType: 'arraybuffer' });

  const rawText = downloadUrl.endsWith('.gz')
    ? gunzipSync(Buffer.from(bulkRes.data)).toString('utf-8')
    : Buffer.from(bulkRes.data).toString('utf-8');

  const bulkCards: ScryfallOracleCard[] = rawText
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  console.log(`⚙️ Mapeando ${bulkCards.length} cartas en memoria...`);
  for (const card of bulkCards) {
    const oracleId = card.oracle_id ?? card.card_faces?.[0]?.oracle_id;
    if (card.name && oracleId) {
      const lowerName = card.name.toLowerCase().trim();
      
      // Guardar el nombre tal y como viene en Scryfall (ej: "A // B")
      scryfallIdMap.set(lowerName, oracleId);

      // NUEVO: Si es una carta de doble cara, guardar también solo la cara frontal (ej: "A")
      if (lowerName.includes(' // ')) {
        const frontalName = lowerName.split(' // ')[0].trim();
        scryfallIdMap.set(frontalName, oracleId);
      }
    }
  }
  console.log('✅ Catálogo de IDs cargado perfectamente con soporte para cartas de doble cara.');
}

async function compileSynergies() {
  // 1. Cargar catálogo completo para no hacer llamadas individuales por red
  await loadScryfallIdMapInMemory();

  const files = await fs.readdir(COMMANDERS_DIR);
  const rowsById = new Map<string, OutputRow>();
  let duplicates = 0;
  let processed = 0;
  let skipped = 0;

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    try {
      const filePath = path.join(COMMANDERS_DIR, file);
      const content = await fs.readFile(filePath, 'utf-8');
      const json: InputData = JSON.parse(content);

      const commanderCard = json.cards?.[0];
      if (!commanderCard?.name) {
        skipped++;
        continue;
      }

      // Detectar partner si viene "A // B" en la 1ª carta
      const [rawCommander, rawPartner] = commanderCard.name.split(' // ');
      const commander = rawCommander?.trim();
      const partner = rawPartner ? rawPartner.trim() : null;

      // Grupo de sinergia (top 100 ponderado) + grupo de staples por inclusión
      const topCards = selectCards(json.cards.slice(1));

      if (topCards.length === 0) {
        skipped++;
        continue;
      }

      // Búsqueda instantánea en el mapa local (Cero latencia, cero error 429)
      const commanderId = scryfallIdMap.get(commander.toLowerCase());
      const partnerId = partner ? scryfallIdMap.get(partner.toLowerCase()) : null;

      if (!commanderId) {
        console.warn(`⚠️ No se encontró ID en Scryfall para el comandante: "${commander}" (Omitiendo)`);
        skipped++;
        continue;
      }

      if (partner && !partnerId) {
        console.warn(`⚠️ No se encontró ID en Scryfall para el partner: "${partner}" (Omitiendo)`);
        skipped++;
        continue;
      }

      // ID canónico: oracle_ids ordenados, así el orden del partner no importa y las dos
      // páginas de EDHREC de una misma pareja (A-B y B-A) caen en el mismo registro.
      const id = partnerId ? [commanderId, partnerId].sort().join('__') : commanderId;

      const row: OutputRow = { id, commander, partner, cards: topCards };

      // Si ya hay una fila con ese id, se conserva la más completa (más cartas; empate: más mazos)
      const existing = rowsById.get(id);
      if (existing) {
        duplicates++;
        const total = (r: OutputRow) => r.cards.reduce((s, c) => s + c.deckCount, 0);
        const better =
          row.cards.length > existing.cards.length ||
          (row.cards.length === existing.cards.length && total(row) > total(existing));
        if (better) rowsById.set(id, row);
      } else {
        rowsById.set(id, row);
      }

      processed++;
      if (processed % 500 === 0) {
        console.log(`…progreso: ${processed} procesados (${skipped} omitidos)`);
      }
    } catch (error: any) {
      console.warn(`⚠️ Error procesando "${file}":`, error.message || error);
      skipped++;
      continue;
    }
  }

  const output = [...rowsById.values()];
  await fs.mkdir(path.dirname(OUTPUT_FILE), { recursive: true });
  await fs.writeFile(OUTPUT_FILE, JSON.stringify(output, null, 2), 'utf-8');

  console.log(`\n✅ Archivo de sinergias generado con éxito: ${OUTPUT_FILE}`);
  console.log(`   Registros únicos: ${output.length} | Procesados: ${processed} | Duplicados fusionados: ${duplicates} | Omitidos: ${skipped}`);
}

compileSynergies().catch((e) => {
  console.error('❌ compileSynergies failed:', e);
  process.exit(1);
});