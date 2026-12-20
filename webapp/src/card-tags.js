/**
 * Canonical Card Tag catalog, SKU encoder/decoder, and UI pill renderer
 * Shared protocol with ScanConverter3000 (`src/shared/cardTags.ts`).
 */

export const CARD_TAG_DEFINITIONS = [
  // === VALUE / COST TIER STATUS ===
  { tag: 'High-Value', label: 'High-Value (EK-Stufe)', tier: 'value', category: 'value', priority: 1 },

  // === CHASE / TOP-TIER RARITIES ===
  { tag: 'SAR', label: 'Special Art Rare (SAR)', tier: 'chase', category: 'rarity', priority: 10 },
  { tag: 'SIR', label: 'Special Illustration Rare (SIR)', tier: 'chase', category: 'rarity', priority: 11 },
  { tag: 'UR', label: 'Ultra Rare / Gold (UR)', tier: 'chase', category: 'rarity', priority: 12 },
  { tag: 'MUR', label: 'Mega Ultra Rare (MUR)', tier: 'chase', category: 'rarity', priority: 13 },
  { tag: 'BWR', label: 'Black White Rare (BWR)', tier: 'chase', category: 'rarity', priority: 14 },
  { tag: 'HR', label: 'Hyper Rare / Rainbow (HR)', tier: 'chase', category: 'rarity', priority: 15 },
  { tag: 'CSR', label: 'Character Super Rare (CSR)', tier: 'chase', category: 'rarity', priority: 16 },
  { tag: 'SSR', label: 'Shiny Super Rare (SSR)', tier: 'chase', category: 'rarity', priority: 17 },
  { tag: 'MA', label: 'Mega Art Rare (MA)', tier: 'chase', category: 'rarity', priority: 18 },
  { tag: 'Manga', label: 'Manga Rare (One Piece)', tier: 'chase', category: 'game_special', priority: 19 },
  { tag: 'SEC', label: 'Secret Rare (SEC)', tier: 'chase', category: 'rarity', priority: 20 },
  { tag: 'SP', label: 'Special Card (SP)', tier: 'chase', category: 'rarity', priority: 21 },
  { tag: 'Alt Art', label: 'Alternate Art / Parallel', tier: 'chase', category: 'game_special', priority: 22 },
  { tag: 'Enchanted', label: 'Enchanted (Lorcana)', tier: 'chase', category: 'rarity', priority: 23 },
  { tag: 'Gold Star', label: 'Pokémon ☆ / Gold Star', tier: 'chase', category: 'vintage', priority: 24 },
  { tag: 'Shining', label: 'Shining Pokémon', tier: 'chase', category: 'vintage', priority: 25 },
  { tag: 'Crystal', label: 'Crystal Pokémon', tier: 'chase', category: 'vintage', priority: 26 },
  { tag: 'Masterball', label: 'Masterball Reverse', tier: 'chase', category: 'foil', priority: 27 },

  // === SPECIAL / MID-TIER RARITIES ===
  { tag: 'SR', label: 'Super Rare (SR)', tier: 'special', category: 'rarity', priority: 30 },
  { tag: 'RR Tag Team', label: 'Tag Team GX Double Rare (RR Tag Team)', tier: 'special', category: 'rarity', priority: 30.5 },
  { tag: 'AR', label: 'Art Rare (AR)', tier: 'special', category: 'rarity', priority: 31 },
  { tag: 'IR', label: 'Illustration Rare (IR)', tier: 'special', category: 'rarity', priority: 32 },
  { tag: 'CHR', label: 'Character Rare (CHR)', tier: 'special', category: 'rarity', priority: 33 },
  { tag: 'ACE', label: 'ACE SPEC', tier: 'special', category: 'rarity', priority: 34 },
  { tag: 'S', label: 'Shiny Rare (S)', tier: 'special', category: 'rarity', priority: 35 },
  { tag: 'K', label: 'Radiant / Kagayaku (K)', tier: 'special', category: 'rarity', priority: 36 },
  { tag: 'A', label: 'Amazing Rare (A)', tier: 'special', category: 'rarity', priority: 37 },
  { tag: 'PR', label: 'Prism Star (PR)', tier: 'special', category: 'rarity', priority: 38 },
  { tag: 'TR', label: 'Trainer / Treasure Rare (TR)', tier: 'special', category: 'rarity', priority: 39 },
  { tag: 'L', label: 'Leader / Legendary (L)', tier: 'special', category: 'rarity', priority: 40 },
  { tag: 'Pokéball', label: 'Pokéball Reverse', tier: 'special', category: 'foil', priority: 41 },
  { tag: 'Promo', label: 'Promo', tier: 'special', category: 'game_special', priority: 42 },

  // === VINTAGE, ERA & CLASSIC MECHANICS ===
  { tag: 'Vintage', label: 'Vintage (vor Schwert & Schild)', tier: 'vintage', category: 'vintage', priority: 50 },
  { tag: 'Old Back', label: 'Old Back (旧裏 1996–2001)', tier: 'vintage', category: 'vintage', priority: 51 },
  { tag: '1st Ed', label: '1st Edition (1ED)', tier: 'vintage', category: 'vintage', priority: 52 },
  { tag: 'No Rarity', label: 'No Rarity Symbol', tier: 'vintage', category: 'vintage', priority: 53 },
  { tag: 'Holo', label: 'Holo Foil', tier: 'vintage', category: 'foil', priority: 54 },
  { tag: 'Reverse Holo', label: 'Reverse Holo', tier: 'vintage', category: 'foil', priority: 55 },
  { tag: 'Non-Holo', label: 'Non-Holo', tier: 'standard', category: 'foil', priority: 56 },
  { tag: 'Old ex', label: 'Classic ex (ADV/PCG)', tier: 'vintage', category: 'vintage', priority: 57 },
  { tag: 'LV.X', label: 'LV.X (DP/DPt)', tier: 'vintage', category: 'vintage', priority: 58 },
  { tag: 'Prime', label: 'Prime (Legend)', tier: 'vintage', category: 'vintage', priority: 59 },
  { tag: 'LEGEND', label: 'LEGEND Half', tier: 'vintage', category: 'vintage', priority: 60 },
  { tag: 'Delta', label: 'Delta Species (δ)', tier: 'vintage', category: 'vintage', priority: 61 },
  { tag: 'EX', label: 'EX (BW/XY)', tier: 'vintage', category: 'vintage', priority: 62 },
  { tag: 'BREAK', label: 'BREAK (XY)', tier: 'vintage', category: 'vintage', priority: 63 },
  { tag: 'Tag Team', label: 'Tag Team GX (SM)', tier: 'vintage', category: 'vintage', priority: 63.5 },
  { tag: 'GX', label: 'GX (SM)', tier: 'vintage', category: 'vintage', priority: 64 },

  // === STANDARD RARITIES ===
  { tag: 'RRR', label: 'Triple Rare (RRR)', tier: 'standard', category: 'rarity', priority: 70 },
  { tag: 'RR', label: 'Double Rare (RR)', tier: 'standard', category: 'rarity', priority: 71 },
  { tag: 'R', label: 'Rare (R / ★)', tier: 'standard', category: 'rarity', priority: 72 },
  { tag: 'UC', label: 'Uncommon (UC)', tier: 'standard', category: 'rarity', priority: 73 },
  { tag: 'U', label: 'Uncommon (U / ◆)', tier: 'standard', category: 'rarity', priority: 74 },
  { tag: 'C', label: 'Common (C / ●)', tier: 'standard', category: 'rarity', priority: 75 },
];

const CARD_TAG_MAP = new Map(
  CARD_TAG_DEFINITIONS.map((def) => [def.tag.toLowerCase(), def])
);

const TAG_ALIAS_MAP = {
  'high-value': 'High-Value',
  'high value': 'High-Value',
  highvalue: 'High-Value',
  sar: 'SAR',
  'special art rare': 'SAR',
  'special art': 'SAR',
  sir: 'SIR',
  'special illustration rare': 'SIR',
  sr: 'SR',
  'super rare': 'SR',
  'full art': 'SR',
  ar: 'AR',
  'art rare': 'AR',
  ir: 'IR',
  'illustration rare': 'IR',
  ur: 'UR',
  'ultra rare': 'UR',
  'gold rare': 'UR',
  hr: 'HR',
  'hyper rare': 'HR',
  'rainbow rare': 'HR',
  mur: 'MUR',
  'mega ultra rare': 'MUR',
  bwr: 'BWR',
  'black white rare': 'BWR',
  ma: 'MA',
  'mega art rare': 'MA',
  'mega attack rare': 'MA',
  csr: 'CSR',
  'character super rare': 'CSR',
  chr: 'CHR',
  'character rare': 'CHR',
  ssr: 'SSR',
  'shiny super rare': 'SSR',
  'shiny rare': 'S',
  'baby shiny': 'S',
  s: 'S',
  radiant: 'K',
  kagayaku: 'K',
  k: 'K',
  'amazing rare': 'A',
  a: 'A',
  ace: 'ACE',
  'ace spec': 'ACE',
  acespec: 'ACE',
  pr: 'PR',
  'prism star': 'PR',
  tr: 'TR',
  'treasure rare': 'TR',
  'trainer rare': 'TR',
  rrr: 'RRR',
  'triple rare': 'RRR',
  rr: 'RR',
  'double rare': 'RR',
  r: 'R',
  rare: 'R',
  '★': 'R',
  '⭐': 'R',
  u: 'U',
  uncommon: 'U',
  '◆': 'U',
  '♦': 'U',
  uc: 'UC',
  c: 'C',
  common: 'C',
  '●': 'C',
  '•': 'C',
  masterball: 'Masterball',
  'master ball': 'Masterball',
  'masterball reverse': 'Masterball',
  'master ball reverse': 'Masterball',
  'masterball holo': 'Masterball',
  mb: 'Masterball',
  pokeball: 'Pokéball',
  'pokéball': 'Pokéball',
  'poke ball': 'Pokéball',
  'poké ball': 'Pokéball',
  'pokeball reverse': 'Pokéball',
  'pokéball reverse': 'Pokéball',
  holo: 'Holo',
  'holo rare': 'Holo',
  holographic: 'Holo',
  'non-holo': 'Non-Holo',
  'non holo': 'Non-Holo',
  nonholo: 'Non-Holo',
  'reverse holo': 'Reverse Holo',
  'reverse-holo': 'Reverse Holo',
  reverse: 'Reverse Holo',
  rh: 'Reverse Holo',
  promo: 'Promo',
  'sv-p': 'Promo',
  's-p': 'Promo',
  'm-p': 'Promo',
  'sm-p': 'Promo',
  'xy-p': 'Promo',
  'bw-p': 'Promo',
  'dp-p': 'Promo',
  'l-p': 'Promo',
  'pcg-p': 'Promo',
  'adv-p': 'Promo',
  vintage: 'Vintage',
  classic: 'Vintage',
  'old back': 'Old Back',
  oldback: 'Old Back',
  '旧裏': 'Old Back',
  '1st ed': '1st Ed',
  '1st edition': '1st Ed',
  '1ed': '1st Ed',
  'first edition': '1st Ed',
  'no rarity': 'No Rarity',
  'no rarity symbol': 'No Rarity',
  shining: 'Shining',
  'ひかる': 'Shining',
  '★★★': 'Shining',
  'gold star': 'Gold Star',
  goldstar: 'Gold Star',
  '☆': 'Gold Star',
  crystal: 'Crystal',
  'old ex': 'Old ex',
  'classic ex': 'Old ex',
  'lv.x': 'LV.X',
  'lv x': 'LV.X',
  lvx: 'LV.X',
  prime: 'Prime',
  legend: 'LEGEND',
  delta: 'Delta',
  'delta species': 'Delta',
  'δ': 'Delta',
  ex: 'EX',
  break: 'BREAK',
  gx: 'GX',
  'tag team': 'Tag Team',
  'tag-team': 'Tag Team',
  tagteam: 'Tag Team',
  'rr tag team': 'RR Tag Team',
  'tag team rr': 'RR Tag Team',
  'rr tag-team': 'RR Tag Team',
  sec: 'SEC',
  secret: 'SEC',
  'secret rare': 'SEC',
  sp: 'SP',
  special: 'SP',
  manga: 'Manga',
  'manga rare': 'Manga',
  'alt art': 'Alt Art',
  'alternate art': 'Alt Art',
  parallel: 'Alt Art',
  aa: 'Alt Art',
  l: 'L',
  leader: 'L',
  legendary: 'L',
  enchanted: 'Enchanted',
};

export function getCardTagDefinition(tag) {
  const clean = String(tag || '').trim();
  const lower = clean.toLowerCase();
  const found = CARD_TAG_MAP.get(lower);
  if (found) return found;

  if (/\bhigh[\s-]?value\b/i.test(clean)) {
    return {
      tag: clean,
      label: `${clean} (EK-Stufe)`,
      tier: 'value',
      category: 'value',
      priority: 2,
    };
  }

  return {
    tag: clean,
    label: clean,
    tier: 'custom',
    category: 'custom',
    priority: 99,
  };
}

export function normalizeCardTag(raw, { allowCustom = false, game = '' } = {}) {
  const cleaned = String(raw || '')
    .replace(/^[\[\(\s#]+|[\]\)\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || /^(n\/?a|na|none|null|undefined|-|\?)$/i.test(cleaned)) {
    return null;
  }

  const lower = cleaned.toLowerCase();
  if (TAG_ALIAS_MAP[lower]) {
    const mapped = TAG_ALIAS_MAP[lower];
    const gameLower = String(game || '').toLowerCase();
    if (mapped === 'U' && (gameLower.includes('one-piece') || gameLower.includes('onepiece') || gameLower.includes('one piece'))) {
      return 'UC';
    }
    return mapped;
  }

  if (allowCustom) {
    return cleaned.slice(0, 64);
  }

  return null;
}

export function sortCardTags(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  const uniqueMap = new Map();
  for (const t of tags) {
    const clean = String(t || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, clean);
    }
  }
  return Array.from(uniqueMap.values()).sort((a, b) => {
    const defA = getCardTagDefinition(a);
    const defB = getCardTagDefinition(b);
    if (defA.priority !== defB.priority) return defA.priority - defB.priority;
    return a.localeCompare(b, 'de');
  });
}

function dedupeTagsPreserveOrder(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const clean = String(t || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function sanitizeCardTagsList(rawTags, { game = '' } = {}) {
  if (!Array.isArray(rawTags) || rawTags.length === 0) return [];
  const out = [];
  for (const t of rawTags) {
    const norm = normalizeCardTag(t, { allowCustom: true, game });
    if (norm) out.push(norm);
  }
  return dedupeTagsPreserveOrder(out).slice(0, 12);
}

export function encodeTagForSku(tag) {
  return String(tag || '')
    .trim()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/Ä/g, 'Ae')
    .replace(/Ö/g, 'Oe')
    .replace(/Ü/g, 'Ue')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function stripTagsFromSku(sku) {
  const raw = String(sku || '').trim();
  if (!raw) return '';
  const sepIdx = raw.indexOf('__');
  return sepIdx === -1 ? raw : raw.slice(0, sepIdx).trim();
}

export function encodeTagsIntoSku(baseSku, tags, fallbackBaseSku = '') {
  const cleanBase = stripTagsFromSku(baseSku);
  if (!Array.isArray(tags) || tags.length === 0) {
    return cleanBase;
  }

  const ordered = dedupeTagsPreserveOrder(tags);
  const seen = new Set();
  const encodedTokens = [];

  for (const tag of ordered) {
    const token = encodeTagForSku(tag);
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    encodedTokens.push(token);
  }

  if (encodedTokens.length === 0) {
    return cleanBase;
  }

  const prefix = cleanBase || stripTagsFromSku(fallbackBaseSku) || 'CARD';
  return `${prefix}__${encodedTokens.join('__')}`;
}

export function decodeTagsFromSku(sku, { game = '' } = {}) {
  const raw = String(sku || '').trim();
  if (!raw) return { baseSku: '', tags: [] };

  const parts = raw.split('__');
  if (parts.length < 2) {
    return { baseSku: raw, tags: [] };
  }

  const baseSku = parts[0].trim();
  const decoded = [];

  for (let i = 1; i < parts.length; i++) {
    const token = parts[i].replace(/_/g, ' ').trim();
    if (!token) continue;
    const norm = normalizeCardTag(token, { allowCustom: true, game });
    if (norm) decoded.push(norm);
  }

  return {
    baseSku,
    tags: dedupeTagsPreserveOrder(decoded),
  };
}

export function parseRarityStringToTags(raw, game = '') {
  const text = String(raw || '').trim();
  if (!text) return [];

  const direct = normalizeCardTag(text, { allowCustom: false, game });
  if (direct) return [direct];

  const found = [];
  const multiWordPatterns = [
    [/\bspecial\s+illustration\s+rare\b/i, 'SIR'],
    [/\bspecial\s+art\s+rare\b/i, 'SAR'],
    [/\billustration\s+rare\b/i, 'IR'],
    [/\bart\s+rare\b/i, 'AR'],
    [/\bcharacter\s+super\s+rare\b/i, 'CSR'],
    [/\bcharacter\s+rare\b/i, 'CHR'],
    [/\bshiny\s+super\s+rare\b/i, 'SSR'],
    [/\bshiny\s+rare\b/i, 'S'],
    [/\bsuper\s+rare\b/i, 'SR'],
    [/\bultra\s+rare\b/i, 'UR'],
    [/\bhyper\s+rare\b/i, 'HR'],
    [/\bsecret\s+rare\b/i, 'SEC'],
    [/\bdouble\s+rare\b/i, 'RR'],
    [/\btriple\s+rare\b/i, 'RRR'],
    [/\brr\s+tag[\s-]?team\b|\btag[\s-]?team\s+rr\b/i, 'RR Tag Team'],
    [/\btag[\s-]?team\b/i, 'Tag Team'],
    [/\bace\s*spec\b/i, 'ACE'],
    [/\bmaster\s*ball\b/i, 'Masterball'],
    [/\bpok[eé]\s*ball\b/i, 'Pokéball'],
    [/\breverse\s+holo\b/i, 'Reverse Holo'],
    [/\bnon[-\s]?holo\b/i, 'Non-Holo'],
    [/\bold\s*back\b|旧裏/i, 'Old Back'],
    [/\b1st\s*ed(?:ition)?\b|\b1ED\b/i, '1st Ed'],
    [/\bno\s+rarity(?:\s+symbol)?\b/i, 'No Rarity'],
    [/\bgold\s*star\b/i, 'Gold Star'],
    [/\bold\s+ex\b/i, 'Old ex'],
    [/\bdelta\s+species\b|δ/i, 'Delta'],
    [/\balt(?:ernate)?\s+art\b/i, 'Alt Art'],
    [/\bmanga\s+rare\b/i, 'Manga'],
    [/\blv\.?\s*x\b/i, 'LV.X'],
  ];

  let remainder = text;
  for (const [re, tag] of multiWordPatterns) {
    if (re.test(remainder)) {
      found.push(tag);
      remainder = remainder.replace(re, ' ');
    }
  }

  if (remainder.includes('★★★')) {
    found.push('Shining');
    remainder = remainder.replace(/★★★/g, ' ');
  }
  if (remainder.includes('★') || remainder.includes('⭐')) found.push('R');
  if (remainder.includes('◆') || remainder.includes('♦')) found.push('U');
  if (remainder.includes('●')) found.push('C');
  if (remainder.includes('☆')) found.push('Gold Star');

  const tokens = remainder
    .replace(/[★⭐◆♦●☆\[\]\(\),|/]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  for (const tok of tokens) {
    if (tok.toLowerCase() === 'holo' && (found.includes('Reverse Holo') || found.includes('Non-Holo'))) {
      continue;
    }
    const norm = normalizeCardTag(tok, { allowCustom: false, game });
    if (norm) found.push(norm);
  }

  return sortCardTags(found);
}

export function extractTagsFromTitle(title, game = '') {
  const rawTitle = String(title || '').trim();
  if (!rawTitle) return [];

  const tags = [];
  const cleaned = rawTitle
    .replace(/^#\s*\d+\s*(?:⚡️|⚡)?\s*/i, '')
    .replace(/[⚡️⚡]/g, ' ')
    .replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, ' ')
    .replace(/\((?:Japanese|German|English|Chinese|Korean|French|Italian|Spanish)\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return [];

  for (const m of cleaned.matchAll(/\[([^\]]{1,24})\]/g)) {
    tags.push(...parseRarityStringToTags(m[1], game));
  }

  const withoutBrackets = cleaned.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  const unambiguousPatterns = [
    [/\bspecial\s+illustration\s+rare\b/i, 'SIR'],
    [/\bspecial\s+art\s+rare\b/i, 'SAR'],
    [/\billustration\s+rare\b/i, 'IR'],
    [/\bart\s+rare\b/i, 'AR'],
    [/\bcharacter\s+super\s+rare\b/i, 'CSR'],
    [/\bcharacter\s+rare\b/i, 'CHR'],
    [/\bshiny\s+super\s+rare\b/i, 'SSR'],
    [/\bace\s*spec\b/i, 'ACE'],
    [/\bmaster\s*ball\b/i, 'Masterball'],
    [/\bpok[eé]\s*ball\b/i, 'Pokéball'],
    [/\breverse\s+holo\b/i, 'Reverse Holo'],
    [/\bnon[-\s]?holo\b/i, 'Non-Holo'],
    [/\bold\s*back\b|旧裏/i, 'Old Back'],
    [/\b1st\s*ed(?:ition)?\b|\b1ED\b/i, '1st Ed'],
    [/\bno\s+rarity(?:\s+symbol)?\b/i, 'No Rarity'],
    [/\bgold\s*star\b/i, 'Gold Star'],
    [/\bshining\b|ひかる/i, 'Shining'],
    [/\bvintage\b/i, 'Vintage'],
    [/\bold\s+ex\b/i, 'Old ex'],
    [/\blv\.?\s*x\b/i, 'LV.X'],
    [/\bdelta\s+species\b|δ/i, 'Delta'],
    [/\balt(?:ernate)?\s+art\b/i, 'Alt Art'],
    [/\bmanga\s+rare\b/i, 'Manga'],
    [/\benchanted\b/i, 'Enchanted'],
    [/\brr\s+tag[\s-]?team\b|\btag[\s-]?team\s+rr\b/i, 'RR Tag Team'],
    [/\btag[\s-]?team\b/i, 'Tag Team'],
    [/\bpromo\b/i, 'Promo'],
    [/\bholo\b/i, 'Holo'],
  ];

  for (const [re, tag] of unambiguousPatterns) {
    if (re.test(withoutBrackets)) {
      if (tag === 'Holo' && (tags.includes('Reverse Holo') || tags.includes('Non-Holo'))) {
        continue;
      }
      tags.push(tag);
    }
  }

  if (/\b\d{1,4}\/[A-Za-z0-9]{1,4}-P\b/i.test(withoutBrackets)) {
    tags.push('Promo');
  }

  const MULTI_CHAR_CODES = new Set([
    'SAR', 'SIR', 'SR', 'AR', 'IR', 'UR', 'HR', 'MUR', 'BWR', 'MA',
    'CSR', 'CHR', 'SSR', 'RRR', 'RR', 'ACE', 'PR', 'TR', 'SEC', 'SP', 'UC',
  ]);
  const SINGLE_CHAR_CODES = new Set(['C', 'U', 'R', 'S', 'K', 'A', 'L']);

  const rawTokens = withoutBrackets.split(/\s+/).filter(Boolean);
  let numberTokenIdx = -1;
  for (let i = 0; i < rawTokens.length; i++) {
    const cleanTok = rawTokens[i].replace(/^#+/, '');
    if (
      /^\d{1,4}\/[A-Za-z0-9-]+$/i.test(cleanTok) ||
      /^(?:OP|ST|EB|PRB)\d{2}-\d{3,4}$/i.test(cleanTok)
    ) {
      numberTokenIdx = i;
    }
  }

  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i].replace(/^[,.;:()-]+|[,.;:()-]+$/g, '');
    if (!tok) continue;
    if (MULTI_CHAR_CODES.has(tok)) {
      if (tok === 'MA' && i < rawTokens.length - 2 && (numberTokenIdx === -1 || i <= numberTokenIdx)) {
        continue;
      }
      tags.push(tok);
      continue;
    }
    if (SINGLE_CHAR_CODES.has(tok)) {
      const isAfterNumber = numberTokenIdx !== -1 && i > numberTokenIdx;
      const isLastToken = i === rawTokens.length - 1 && rawTokens.length >= 2;
      if (isAfterNumber || isLastToken) {
        const mapped = normalizeCardTag(tok, { allowCustom: false, game });
        if (mapped) tags.push(mapped);
      }
    }
  }

  if (rawTokens.length >= 2) {
    const lastTok = rawTokens[rawTokens.length - 1].replace(/^[,.;:()-]+|[,.;:()-]+$/g, '');
    const upperLast = lastTok.toUpperCase();
    const SAFE_TRAILING = new Set([
      'SAR', 'SIR', 'SR', 'AR', 'UR', 'HR', 'MUR', 'BWR', 'CSR', 'CHR', 'SSR', 'RRR', 'RR', 'SEC', 'ACE',
    ]);
    if (SAFE_TRAILING.has(upperLast)) {
      tags.push(upperLast);
    }
  }

  const hasTagTeamSignal =
    tags.includes('RR Tag Team') ||
    tags.includes('Tag Team') ||
    (/\bGX\b/i.test(withoutBrackets) && /&/.test(withoutBrackets));

  const finalTags = hasTagTeamSignal
    ? tags.map((t) => (t === 'RR' ? 'RR Tag Team' : t))
    : tags;

  return sortCardTags(finalTags);
}

export function parseTagsColumnValue(rawValue, { game = '' } = {}) {
  const str = String(rawValue || '').trim();
  if (!str) return [];
  const parts = str.split(/__|[,|;]+/).map((p) => p.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const norm = normalizeCardTag(part, { allowCustom: true, game });
    if (norm) out.push(norm);
  }
  return sortCardTags(out);
}

/**
 * Resolves card tags for a CSV row with strict ScanConverter3000 authority:
 * 1. Encoded tags in `Artikelnummer` (SKU, e.g. `CARD-0001__AR_High_Value__AR`) -> exact ScanConverter3000 tags
 * 2. Explicit `Tags` / `Tag` / `Kartentyp` column -> exact column tags
 * 3. Fallback extraction from `Titel` + bracketed `[RARITY]` in `Beschreibung` (for legacy CSVs)
 */
export function resolveCardTagsFromCsvRow({
  artikelnummer = '',
  tagsColumn = '',
  title = '',
  description = '',
  game = '',
  isBooster = false,
} = {}) {
  const skuDecoded = decodeTagsFromSku(artikelnummer, { game });
  if (isBooster) {
    return { baseSku: skuDecoded.baseSku, tags: [], tagSource: null };
  }

  if (skuDecoded.tags.length > 0) {
    return {
      baseSku: skuDecoded.baseSku,
      tags: skuDecoded.tags,
      tagSource: 'sku',
    };
  }

  const colTags = parseTagsColumnValue(tagsColumn, { game });
  if (colTags.length > 0) {
    return {
      baseSku: skuDecoded.baseSku,
      tags: colTags,
      tagSource: 'column',
    };
  }

  const fallback = [...extractTagsFromTitle(title, game)];
  if (description) {
    for (const m of String(description).matchAll(/\[([A-Za-z0-9\s.+\-★◆●☆]{1,20})\]/g)) {
      fallback.push(...parseRarityStringToTags(m[1], game));
    }
  }
  const sortedFallback = sortCardTags(fallback);
  return {
    baseSku: skuDecoded.baseSku,
    tags: sortedFallback,
    tagSource: sortedFallback.length > 0 ? 'title' : null,
  };
}

/**
 * Resolves display tags for any card object (handles live items, synced queue items, and legacy CSV history snapshots).
 */
export function getEffectiveCardTags(card) {
  if (!card || typeof card !== 'object') return [];
  const game = card.tcg || card.detectedTcg || card.whatnot?.unterkategorie || '';

  if (Array.isArray(card.tags) && card.tags.length > 0) {
    return sanitizeCardTagsList(card.tags, { game });
  }

  const sku = card.whatnot?.artikelnummer || '';
  if (sku && sku.includes('__')) {
    const decoded = decodeTagsFromSku(sku, { game });
    if (decoded.tags.length > 0) return decoded.tags;
  }

  if (card.cardTypeName && String(card.cardTypeName).trim()) {
    return parseTagsColumnValue(card.cardTypeName, { game });
  }

  const title = card.whatnot?.titel || card.rawName || '';
  const desc = card.whatnot?.beschreibung || '';
  if (title || desc) {
    const resolved = resolveCardTagsFromCsvRow({ title, description: desc, game });
    return resolved.tags;
  }

  return [];
}

/**
 * Fallback for legacy CSVs (exported without SKU tags): infers a configured Kartentyp tag
 * (e.g. "AR High Value") by matching the CSV Stückpreis (buyInPrice) + title base tag against saved Kartentypen.
 */
export function inferCardTypeTagFromBuyIn(buyInPrice, baseTags = [], configuredCardTypes = []) {
  const ek = Number(buyInPrice);
  if (!Number.isFinite(ek) || ek <= 0 || !Array.isArray(configuredCardTypes) || configuredCardTypes.length === 0) {
    return null;
  }

  const matches = configuredCardTypes.filter(
    (ct) => ct && typeof ct.name === 'string' && Number.isFinite(Number(ct.ekNet)) && Math.abs(Number(ct.ekNet) - ek) <= 0.02
  );
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0].name.trim();

  // Multiple Kartentypen share the same EK (e.g. "AR High Value" & "R Holo High Value" both 8,68 €):
  // disambiguate using base tags detected from title/description.
  const baseLower = (Array.isArray(baseTags) ? baseTags : []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);
  let best = null;
  let bestScore = 0;

  for (const ct of matches) {
    const nameLower = ct.name.trim().toLowerCase();
    const tokens = nameLower.split(/[\s\-_/]+/).filter(Boolean);
    let score = 0;
    for (const bt of baseLower) {
      if (nameLower === bt) score += 10;
      else if (tokens[0] === bt) score += 6;
      else if (tokens.includes(bt)) score += 3;
    }
    if (score > bestScore) {
      bestScore = score;
      best = ct.name.trim();
    }
  }

  return bestScore > 0 ? best : null;
}

/**
 * Prepares tags for clean UI display:
 * - Preserves authoritative ScanConverter3000 tag order (with Value / High-Value tags always first)
 * - Suppresses redundant plain base tags when a more specific compound tag is present
 *   (e.g. "AR High Value" suppresses plain "AR"; "R Holo High Value" suppresses "R" & "Holo"; "RR High" suppresses "RR")
 */
export function getDisplayCardTags(tags) {
  const deduped = dedupeTagsPreserveOrder(tags);
  if (deduped.length <= 1) return deduped;

  // Hoist any Value / High-Value tier tags to the very front while preserving relative order of all other tags
  const valueTier = [];
  const otherTier = [];
  for (const t of deduped) {
    if (getCardTagDefinition(t).tier === 'value') valueTier.push(t);
    else otherTier.push(t);
  }
  const ordered = [...valueTier, ...otherTier];

  const suppressed = new Set();
  for (const tag of ordered) {
    const clean = tag.trim();
    const lower = clean.toLowerCase();

    // 1. "<Prefix> High Value" -> suppress exact "<Prefix>" and its individual base rarity/foil tokens
    const hvMatch = clean.match(/^(.+?)\s+high[\s-]?value$/i);
    if (hvMatch) {
      const prefix = hvMatch[1].trim();
      suppressed.add(prefix.toLowerCase());
      for (const part of prefix.split(/\s+/)) {
        const normPart = normalizeCardTag(part, { allowCustom: false });
        if (normPart) suppressed.add(normPart.toLowerCase());
        else suppressed.add(part.toLowerCase());
      }
      if (/\btag[\s-]?team\b/i.test(prefix)) {
        suppressed.add('rr');
        suppressed.add('rr tag team');
      }
      continue;
    }

    // 2. "RR Tag Team" -> suppress plain "RR"
    if (lower === 'rr tag team') {
      suppressed.add('rr');
      continue;
    }

    // 3. Multi-word custom EK/card-type tag starting with a known base tag (e.g. "RR High", "R Holo", "AR 1500 Yen")
    const parts = clean.split(/\s+/);
    if (parts.length >= 2 && getCardTagDefinition(clean).tier === 'custom') {
      const firstNorm = normalizeCardTag(parts[0], { allowCustom: false });
      if (firstNorm) suppressed.add(firstNorm.toLowerCase());
      for (let i = 1; i < parts.length; i++) {
        const partNorm = normalizeCardTag(parts[i], { allowCustom: false });
        if (partNorm && (partNorm === 'Holo' || partNorm === 'GX' || partNorm === 'EX')) {
          suppressed.add(partNorm.toLowerCase());
        }
      }
    }
  }

  return ordered.filter((t) => {
    const key = t.toLowerCase();
    // Never suppress a value/High-Value tag itself
    if (getCardTagDefinition(t).tier === 'value') return true;
    return !suppressed.has(key);
  });
}

function escapeTagHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const VALUE_GEM_ICON_SVG = `<svg class="tcg-tag-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12l4 6-10 13L2 9Z"/><path d="M11 3 8 9l4 13 4-13-3-6"/><path d="M2 9h20"/></svg>`;

/**
 * Renders color-coded ScanConverter3000 tag pills as safe HTML.
 * @param {string[]} tags
 * @param {{ size?: 'sm' | 'md' | 'lg', maxVisible?: number, tagSource?: string | null, wrapperClass?: string }} [options]
 */
export function renderCardTagPillsHtml(tags, options = {}) {
  const displayTags = getDisplayCardTags(tags);
  if (displayTags.length === 0) return '';

  const {
    size = 'sm',
    maxVisible = 4,
    tagSource = null,
    wrapperClass = '',
  } = options;

  const visible = displayTags.slice(0, maxVisible);
  const hidden = displayTags.slice(maxVisible);
  const sourceSuffix =
    tagSource === 'sku'
      ? ' · ScanConverter Tag'
      : tagSource === 'column'
        ? ' · CSV Tag'
        : '';

  const pillsHtml = visible
    .map((tag) => {
      const def = getCardTagDefinition(tag);
      const tooltip = `${def.label}${sourceSuffix}`;
      const iconHtml = def.tier === 'value' ? VALUE_GEM_ICON_SVG : '';
      return `<span class="tcg-tag-pill is-tier-${def.tier} is-size-${size}" title="${escapeTagHtml(tooltip)}">${iconHtml}<span>${escapeTagHtml(tag)}</span></span>`;
    })
    .join('');

  const overflowHtml =
    hidden.length > 0
      ? `<span class="tcg-tag-pill is-tier-overflow is-size-${size}" title="${escapeTagHtml(`Weitere Tags: ${hidden.join(', ')}`)}">+${hidden.length}</span>`
      : '';

  return `<span class="tcg-tag-pills-row is-size-${size}${wrapperClass ? ` ${escapeTagHtml(wrapperClass)}` : ''}" aria-label="Karten-Tags">${pillsHtml}${overflowHtml}</span>`;
}
