// scripts/standard/scoring.ts
/**
 * Heuristicas puras (sin red) para puntuar cartas de Standard por arquetipo y mecanica.
 * Las usa compile-standard-synergies.ts y se pueden probar de forma aislada.
 */

import type { StandardTaxonomy, TaxonomyMechanic } from './taxonomy';

export type PoolCard = {
  name: string;
  scryfallId: string;
  oracleId: string;
  typeLine: string;
  manaCost: string;
  colors: string[];
  isLand: boolean;
  cmc: number;
  text: string;
  producedMana: string[];
  rarity: string;
  legendary: boolean;
};

const regexCache = new Map<string, RegExp>();

function re(source: string): RegExp {
  let cached = regexCache.get(source);
  if (!cached) {
    cached = new RegExp(source, 'i');
    regexCache.set(source, cached);
  }
  return cached;
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

const REMOVAL = /(destroy|exile) target|deals? (x|\d+) damage to (target|any target)|target creature gets -\d+\/-\d+|\bfights?\b/;
const DAMAGE = /deals? (x|\d+) damage to (any target|target|each opponent)/;
const COUNTER = /counter target/;
const WRATH = /(destroy|exile) all|deals? (x|\d+) damage to each creature|all creatures get -/;
const DRAW = /draw (a|two|three|x|\d+) cards?|\bscry\b|investigate|connive|rummage|loot/;
const MANA = /add (\{|one|two|three|x|an amount)|treasure token|search your library for (a|up to [^.]{0,20}) (basic )?land/;
const LAND_SEARCH = /search your library for (a|up to [^.]{0,20}) (basic )?land|put (a|up to [^.]{0,15}) land cards? [^.]{0,30}onto the battlefield/;
const TUTOR = /search your library for (a|an|up to [^.]{0,15}) (?!basic land)(?!land)[^.]{0,40}card/;
const REANIMATE = /return (target|up to [^.]{0,10}target) [^.]{0,30}creature card[^.]{0,30}(from (your|a) graveyard )?to the battlefield|from (a|your) graveyard to the battlefield/;
const BOUNCE = /return (target|another target|up to [^.]{0,15}target) [^.]{0,40}to (its|their) owner'?s? hand/;
const TAP_STUN = /tap target|doesn'?t untap|stun counter/;
const EVASION = /\b(haste|menace|prowess|trample|flying|first strike|double strike)\b/;
const PUMP = /gets? \+\d+\/\+\d+|put (a|two|three|x|\d+) \+1\/\+1 counters?/;
const ETB = /(when|whenever) (~|this creature|another creature|a creature|another)[^.]{0,20} enters/;

const SIDEBOARD_HINTS: RegExp[] = [
  /(destroy|exile) target (artifact|enchantment|artifact or enchantment|nonbasic land)/,
  /counter target (noncreature|creature) spell/,
  /(artifact|enchantment) (you don't control|an opponent controls)/,
  /your opponents? can'?t gain life|players can'?t gain life/,
  /target (player|opponent) discards? (their hand|a card)|exile target card from a graveyard/,
];

export function isSideboardCard(card: PoolCard): boolean {
  return SIDEBOARD_HINTS.some(pattern => pattern.test(card.text));
}

export function archetypeScore(card: PoolCard, archetypeSlug: string): number {
  const type = card.typeLine.toLowerCase();
  const text = card.text;
  const isCreature = type.includes('creature');
  const isPlaneswalker = type.includes('planeswalker');
  const isInstantLike = /\b(instant|sorcery)\b/.test(type);
  const cmc = card.cmc;
  const candidates: number[] = [0.05];

  switch (archetypeSlug) {
    case 'aggro': {
      if (isCreature) {
        const base = cmc <= 2 ? 0.9 : cmc <= 3 ? 0.75 : cmc === 4 ? 0.4 : 0.1;
        candidates.push(base + (EVASION.test(text) ? 0.1 : 0));
      }
      if (DAMAGE.test(text)) candidates.push(0.65);
      if (PUMP.test(text) && cmc <= 3) candidates.push(0.5);
      if (cmc <= 2 && isInstantLike) candidates.push(0.35);
      if (isPlaneswalker) candidates.push(0.2);
      break;
    }
    case 'midrange': {
      if (isCreature && cmc >= 2 && cmc <= 5) candidates.push(ETB.test(text) ? 0.9 : 0.75);
      if (REMOVAL.test(text)) candidates.push(0.85);
      if (isPlaneswalker) candidates.push(0.8);
      if (DRAW.test(text)) candidates.push(0.5);
      if (cmc >= 2 && cmc <= 5) candidates.push(0.3);
      break;
    }
    case 'control': {
      if (COUNTER.test(text)) candidates.push(1);
      if (WRATH.test(text)) candidates.push(1);
      if (REMOVAL.test(text)) candidates.push(0.85);
      if (DRAW.test(text) && isInstantLike) candidates.push(0.8);
      if (DRAW.test(text)) candidates.push(0.65);
      if (isPlaneswalker) candidates.push(0.6);
      if (isCreature && cmc >= 5) candidates.push(0.6);
      if (isCreature && /\bflash\b/.test(text)) candidates.push(0.5);
      if (isInstantLike) candidates.push(0.4);
      break;
    }
    case 'combo': {
      if (TUTOR.test(text)) candidates.push(0.8);
      if (REANIMATE.test(text)) candidates.push(0.85);
      if (DRAW.test(text) && cmc <= 2) candidates.push(0.6);
      if (MANA.test(text) && cmc <= 2) candidates.push(0.6);
      if (/\bsacrifice\b/.test(text)) candidates.push(0.45);
      if (/\b(untap|copy target|copy it)\b/.test(text)) candidates.push(0.5);
      if (/^whenever|\bwhenever you\b/.test(text)) candidates.push(0.35);
      if (cmc <= 2) candidates.push(0.3);
      break;
    }
    case 'tempo': {
      if (isCreature && /\bflash\b/.test(text)) candidates.push(1);
      if (BOUNCE.test(text)) candidates.push(0.9);
      if (COUNTER.test(text) && cmc <= 3) candidates.push(0.9);
      if (isCreature && cmc <= 3 && (/\b(flying|flash)\b/.test(text) || ETB.test(text))) candidates.push(0.7);
      if (TAP_STUN.test(text)) candidates.push(0.55);
      if (DRAW.test(text) && cmc <= 2) candidates.push(0.4);
      if (cmc <= 3) candidates.push(0.3);
      break;
    }
    case 'ramp': {
      if (MANA.test(text) && cmc <= 3 && !card.isLand) candidates.push(1);
      if (LAND_SEARCH.test(text)) candidates.push(1);
      if (isCreature && cmc >= 5) candidates.push(0.75);
      if (/\blandfall\b|land enters|play an additional land/.test(text)) candidates.push(0.6);
      if (DRAW.test(text)) candidates.push(0.3);
      if (cmc >= 4) candidates.push(0.35);
      break;
    }
    default:
      break;
  }

  return clamp01(Math.max(...candidates));
}

export function mechanicScore(card: PoolCard, mechanic: TaxonomyMechanic): number {
  let total = 0;
  for (const pattern of mechanic.patterns) {
    if (re(pattern.re).test(card.text)) total += pattern.w;
  }
  if (mechanic.typeMatch && re(mechanic.typeMatch.re).test(card.typeLine.toLowerCase())) {
    total += mechanic.typeMatch.w;
  }
  if (mechanic.colorCountMin && card.colors.length >= mechanic.colorCountMin) {
    total += 0.4;
  }
  return clamp01(total);
}

export function fixingScore(card: PoolCard): number {
  const produced = card.producedMana.filter(symbol => 'WUBRG'.includes(symbol)).length;
  return clamp01(produced >= 2 ? 0.5 + produced * 0.15 : produced === 1 ? 0.2 : 0);
}

export function defaultCopies(card: PoolCard): number {
  const type = card.typeLine.toLowerCase();
  if (card.isLand) return fixingScore(card) >= 0.5 ? 4 : 2;
  if (card.legendary && !type.includes('planeswalker')) return 1;
  if (type.includes('planeswalker')) return 2;
  let copies = card.cmc <= 3 ? 4 : card.cmc <= 5 ? 3 : 2;
  if (card.rarity === 'mythic') copies = Math.min(copies, 3);
  return copies;
}

export type ScoredCard = { card: PoolCard; score: number; mechanic: number };

export function scoreForRecord(params: {
  card: PoolCard;
  archetypeSlug: string;
  mechanic: TaxonomyMechanic | null;
  meta: number;
}): ScoredCard {
  const { card, archetypeSlug, mechanic, meta } = params;
  const arch = archetypeScore(card, archetypeSlug);
  if (card.isLand) {
    const mech = mechanic ? mechanicScore(card, mechanic) : 0;
    const score = 0.35 * meta + 0.3 * mech + 0.35 * fixingScore(card);
    return { card, score, mechanic: mech };
  }
  if (!mechanic) {
    // Sin mecanica el ranking lo manda el meta real; la heuristica solo desempata
    return { card, score: 0.45 * arch + 0.55 * meta, mechanic: 0 };
  }
  const mech = mechanicScore(card, mechanic);
  let score = 0.45 * mech + 0.3 * arch + 0.25 * meta;
  if (mech < 0.25) score *= 0.5;
  return { card, score, mechanic: mech };
}

export function synergyFromScore(score: number): number {
  return Math.max(1, Math.min(100, Math.round((score / 0.9) * 100)));
}

export function classifyArchetype(
  taxonomy: StandardTaxonomy,
  name: string,
  stats: { avgCmc: number; creatureShare: number; interactionShare: number },
): string {
  const lowered = name.toLowerCase();
  let best: { slug: string; hits: number } | null = null;
  for (const archetype of taxonomy.archetypes) {
    const hits = archetype.metaKeywords.filter(keyword => lowered.includes(keyword)).length;
    if (hits > 0 && (!best || hits > best.hits)) best = { slug: archetype.slug, hits };
  }
  if (best) return best.slug;
  if (stats.interactionShare >= 0.3 && stats.creatureShare < 0.35) return 'control';
  if (stats.avgCmc <= 2.6 && stats.creatureShare >= 0.45) return 'aggro';
  return 'midrange';
}
