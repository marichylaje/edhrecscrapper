// scripts/scrapeStandardMeta.ts
/**
 * Scrapea el metagame de Standard en MTGGoldfish:
 *  1. https://www.mtggoldfish.com/metagame/standard#paper -> lista de arquetipos (nombre, slug, colores, META%)
 *  2. /archetype/<slug> -> "Card Breakdown": cartas populares con copias medias y % de mazos, mainboard y sideboard
 * Guarda data/standard-meta.json, que consume compile-standard-synergies.ts.
 */

import fs from 'fs/promises';
import path from 'path';
import axios from 'axios';
import * as cheerio from 'cheerio';

const BASE_URL = 'https://www.mtggoldfish.com';
const METAGAME_URL = `${BASE_URL}/metagame/standard#paper`;
const OUTPUT_FILE = path.resolve(__dirname, '../data/standard-meta.json');

const DELAY_MS = Number(process.env.SCRAPE_DELAY_MS || 1200);
const MAX_ARCHETYPES = Number(process.env.STANDARD_MAX_ARCHETYPES || 40);
const MIN_META_PERCENT = Number(process.env.STANDARD_MIN_META_PERCENT || 0.4);
const MAX_RETRIES = 5;

const REQUEST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; EDHRECScrapper/1.0)',
  Accept: 'text/html,application/xhtml+xml',
};

const COLOR_BY_LABEL: Record<string, string> = {
  white: 'W',
  blue: 'U',
  black: 'B',
  red: 'R',
  green: 'G',
};

export type MetaCard = {
  name: string;
  avgCopies: number;
  percentOfDecks: number;
  section: string;
  sideboard: boolean;
};

export type MetaArchetype = {
  slug: string;
  name: string;
  colors: string[];
  metaPercent: number;
  cards: MetaCard[];
};

export type StandardMeta = {
  source: string;
  scrapedAt: string;
  archetypes: MetaArchetype[];
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// 429/5xx se reintentan con backoff exponencial respetando Retry-After
async function fetchHtml(url: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await axios.get<string>(url, {
        headers: REQUEST_HEADERS,
        timeout: 30_000,
        responseType: 'text',
        validateStatus: () => true,
      });
      if (res.status === 200) return res.data;
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers['retry-after']);
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt;
        console.warn(`HTTP ${res.status} en ${url}; reintento ${attempt + 1}/${MAX_RETRIES} en ${wait} ms`);
        await sleep(wait);
        continue;
      }
      throw new Error(`HTTP ${res.status} en ${url}`);
    } catch (error) {
      lastError = error;
      if (attempt === MAX_RETRIES) break;
      await sleep(2000 * 2 ** attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`No se pudo descargar ${url}`);
}

function parseMetagame(html: string): Array<Omit<MetaArchetype, 'cards'>> {
  const $ = cheerio.load(html);
  const result: Array<Omit<MetaArchetype, 'cards'>> = [];
  const seen = new Set<string>();

  $('.archetype-tile').each((_, tile) => {
    const href = $(tile).find('.archetype-tile-title a').first().attr('href') ?? '';
    const match = href.match(/\/archetype\/([^#?]+)/);
    if (!match) return;
    const slug = match[1];
    if (seen.has(slug)) return;
    seen.add(slug);

    const name = $(tile).find('.archetype-tile-title a').first().text().trim();
    const percentText = $(tile).find('.metagame-percentage .archetype-tile-statistic-value').first().clone().children().remove().end().text();
    const metaPercent = parseFloat(percentText.replace('%', '').trim());
    const colorLabel = $(tile).find('.manacost').first().attr('aria-label') ?? '';
    const colors = colorLabel
      .replace(/^colors:\s*/i, '')
      .split(/\s+/)
      .map(label => COLOR_BY_LABEL[label.toLowerCase()])
      .filter(Boolean);

    result.push({ slug, name, colors, metaPercent: Number.isFinite(metaPercent) ? metaPercent : 0 });
  });

  return result;
}

function parseArchetypeCards(html: string): MetaCard[] {
  const $ = cheerio.load(html);
  const cards: MetaCard[] = [];

  $('.deck-archetype-breakdown .spoiler-card-container').each((_, container) => {
    $(container)
      .children('h3')
      .each((__, heading) => {
        const section = $(heading).text().trim();
        const sideboard = /sideboard/i.test(section);
        // Las cartas de cada seccion son los .spoiler-card hasta el siguiente h3
        $(heading)
          .nextUntil('h3', '.spoiler-card')
          .each((___, cardEl) => {
            const name = $(cardEl).find('.price-card-invisible-label').first().text().trim();
            const text = $(cardEl).find('.archetype-breakdown-featured-card-text').first().text();
            const stats = text.match(/([\d.]+)\s+in\s+(\d+)%\s+of decks/i);
            if (!name || !stats) return;
            cards.push({
              name,
              avgCopies: parseFloat(stats[1]),
              percentOfDecks: parseInt(stats[2], 10),
              section,
              sideboard,
            });
          });
      });
  });

  return cards;
}

async function main() {
  console.log(`Descargando metagame de Standard: ${METAGAME_URL}`);
  const metagameHtml = await fetchHtml(METAGAME_URL);
  const tiles = parseMetagame(metagameHtml)
    .filter(a => a.metaPercent >= MIN_META_PERCENT)
    .sort((a, b) => b.metaPercent - a.metaPercent)
    .slice(0, MAX_ARCHETYPES);

  if (tiles.length === 0) {
    throw new Error('No se encontraron arquetipos en MTGGoldfish (cambio de estructura o bloqueo).');
  }
  console.log(`${tiles.length} arquetipos a scrapear`);

  const archetypes: MetaArchetype[] = [];
  for (const tile of tiles) {
    await sleep(DELAY_MS);
    try {
      const html = await fetchHtml(`${BASE_URL}/archetype/${tile.slug}`);
      const cards = parseArchetypeCards(html);
      console.log(`- ${tile.name} (${tile.metaPercent}%): ${cards.length} cartas`);
      if (cards.length > 0) archetypes.push({ ...tile, cards });
    } catch (error) {
      console.warn(`No se pudo scrapear ${tile.slug}:`, error instanceof Error ? error.message : error);
    }
  }

  if (archetypes.length === 0) {
    throw new Error('No se pudo extraer ninguna carta de los arquetipos.');
  }

  const output: StandardMeta = {
    source: METAGAME_URL,
    scrapedAt: new Date().toISOString(),
    archetypes,
  };
  await fs.mkdir(path.dirname(OUTPUT_FILE), { recursive: true });
  await fs.writeFile(OUTPUT_FILE, JSON.stringify(output, null, 2), 'utf8');
  console.log(`Guardado ${OUTPUT_FILE} (${archetypes.length} arquetipos)`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
