// scripts/upload-standard-pinecone.ts
/**
 * Sube data/standard-synergies.json a Pinecone.
 * - Namespace: PINECONE_STANDARD_NAMESPACE (por defecto "standard"); IDs std__<arquetipo>__<mecanica>.
 * - Embedding: multilingual-e5-large sobre un texto descriptivo del registro.
 * - Metadata: { kind, archetype, mechanic, cards (JSON string), cardCount, schema, updatedAt }.
 * - Con PINECONE_FULL_REFRESH=true elimina los registros std__ que ya no existen (solo tras subir todo OK).
 */

import fs from 'fs/promises';
import path from 'path';
import 'dotenv/config';
import { pinecone } from './pinecone';
import type { OutputRecord } from './compile-standard-synergies';
import { loadTaxonomy } from './standard/taxonomy';

const INPUT_FILE = path.join(__dirname, '..', 'data', 'standard-synergies.json');
const INDEX_NAME = process.env.PINECONE_INDEX_NAME;
const INDEX_HOST = process.env.PINECONE_INDEX_HOST;
const NAMESPACE = process.env.PINECONE_STANDARD_NAMESPACE || 'standard';
const FULL_REFRESH = String(process.env.PINECONE_FULL_REFRESH || 'false').toLowerCase() === 'true';
const BATCH_SIZE = 96;
const MAX_BATCH_RETRIES = Number(process.env.MAX_BATCH_RETRIES || 3);
const SCHEMA_VERSION = 1;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function isRateLimit(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /429|rate limit|too many requests/i.test(message);
}

async function withRetries<T>(label: string, task: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_BATCH_RETRIES; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      const wait = isRateLimit(error) ? 60_000 : 5_000;
      console.warn(`${label} fallo (intento ${attempt}/${MAX_BATCH_RETRIES}); reintento en ${wait / 1000}s`);
      if (attempt < MAX_BATCH_RETRIES) await sleep(wait);
    }
  }
  throw lastError;
}

function chunkText(record: OutputRecord, archetypeName: string, mechanicName: string): string {
  const names = record.cards
    .filter(card => !card.isLand)
    .slice(0, 40)
    .map(card => card.name)
    .join(', ');
  return `Magic: The Gathering Standard deck. Archetype: ${archetypeName}. Mechanic: ${mechanicName}. Key cards: ${names}`;
}

async function main() {
  if (!process.env.PINECONE_API_KEY || !INDEX_NAME) {
    throw new Error('Faltan PINECONE_API_KEY y/o PINECONE_INDEX_NAME.');
  }

  const taxonomy = loadTaxonomy();
  const file = JSON.parse(await fs.readFile(INPUT_FILE, 'utf-8')) as { records: OutputRecord[] };
  const records = file.records;
  if (!records?.length) throw new Error('standard-synergies.json no tiene registros.');

  const archetypeNames = new Map(taxonomy.archetypes.map(item => [item.slug, item.name]));
  const mechanicNames = new Map(taxonomy.mechanics.map(item => [item.slug, item.name]));
  mechanicNames.set(taxonomy.generalMechanic, 'General');

  const index = INDEX_HOST ? pinecone.index(INDEX_NAME, INDEX_HOST) : pinecone.index(INDEX_NAME);
  const ns = index.namespace(NAMESPACE);
  console.log(`Subiendo ${records.length} registros a "${INDEX_NAME}" namespace "${NAMESPACE}"`);

  const updatedAt = new Date().toISOString();
  const uploadedIds = new Set<string>();
  const batches = chunk(records, BATCH_SIZE);

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const inputs = batch.map(record =>
      chunkText(
        record,
        archetypeNames.get(record.archetype) ?? record.archetype,
        mechanicNames.get(record.mechanic) ?? record.mechanic,
      ),
    );

    await withRetries(`Lote ${i + 1}/${batches.length}`, async () => {
      const embeddings = await pinecone.inference.embed('multilingual-e5-large', inputs, {
        input_type: 'passage',
        truncate: 'END',
      });
      const vectors = batch.map((record, position) => {
        const embedding = embeddings.data[position] as { values?: number[] } | undefined;
        if (!embedding?.values) throw new Error(`Embedding vacio para ${record.id}`);
        return {
          id: record.id,
          values: embedding.values,
          metadata: {
            kind: 'standard',
            archetype: record.archetype,
            mechanic: record.mechanic,
            cards: JSON.stringify(record.cards),
            cardCount: record.cards.length,
            schema: SCHEMA_VERSION,
            updatedAt,
          },
        };
      });
      await ns.upsert(vectors);
    });

    batch.forEach(record => uploadedIds.add(record.id));
    console.log(`Lote ${i + 1}/${batches.length} subido (${uploadedIds.size}/${records.length})`);
    if (i < batches.length - 1) await sleep(3_000);
  }

  if (FULL_REFRESH) {
    const stale: string[] = [];
    let token: string | undefined;
    do {
      const page = await ns.listPaginated({ prefix: `${taxonomy.recordIdPrefix}__`, paginationToken: token });
      for (const vector of page.vectors ?? []) {
        if (vector.id && !uploadedIds.has(vector.id)) stale.push(vector.id);
      }
      token = page.pagination?.next;
    } while (token);

    if (stale.length > 0) {
      console.log(`Eliminando ${stale.length} registros obsoletos`);
      for (const ids of chunk(stale, 1000)) await ns.deleteMany(ids);
    }
  }

  console.log('Subida de Standard completada.');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
