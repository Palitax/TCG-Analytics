/**
 * Cardmarket S3 Official Price Guide Service
 *
 * Reads the daily Cardmarket S3 base-layer tables (`cm_price_guide` and
 * `cm_price_guide_history`) from Supabase. Degrades silently if the migration
 * has not been applied yet, ensuring zero disruption to existing extension scans.
 */

import { SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';
import { getEnglishPokemonName } from './tcg-translations.js';

const HEADERS = {
  apikey: SUPABASE_ANON_KEY,
  Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
};

// Cached table availability flag so missing migration never spams failed requests
let guideTableAvailable = null;

function normalizeSearchToken(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatProductTypeLabel(productType, isSealed) {
  if (!isSealed) return 'Einzelkarte';
  const labels = {
    display: 'Display',
    case: 'Case',
    etb: 'ETB',
    upc: 'UPC',
    bundle: 'Bundle',
    'promo-box': 'Promo Box',
    tin: 'Tin',
    blister: 'Blister',
    booster: 'Booster',
    deck: 'Deck',
    set: 'Set',
    sealed: 'Sealed',
  };
  return labels[productType] || 'Sealed';
}

export function getPrimaryGuidePrice(row) {
  if (!row) return null;
  const candidates = [row.trend, row.avg7, row.avg30, row.avg, row.low, row.trend_holo, row.low_holo];
  for (const val of candidates) {
    if (val !== null && val !== undefined && !isNaN(parseFloat(val)) && parseFloat(val) > 0) {
      return parseFloat(val);
    }
  }
  return null;
}

export function getCardmarketSearchUrlForGuideItem(item) {
  const gameSlugMap = {
    Pokemon: 'Pokemon',
    OnePiece: 'OnePiece',
    Magic: 'Magic',
    YuGiOh: 'YuGiOh',
    Lorcana: 'Lorcana',
  };
  const gameSlug = gameSlugMap[item?.tcg] || 'Pokemon';
  const searchStr = encodeURIComponent(item?.name || '');
  return `https://www.cardmarket.com/de/${gameSlug}/Products/Search?searchString=${searchStr}`;
}

export function formatGuideItemForUI(row) {
  if (!row) return null;
  return {
    ...row,
    primary_price: getPrimaryGuidePrice(row),
    product_type_label: formatProductTypeLabel(row.product_type, row.is_sealed),
    cardmarket_search_url: getCardmarketSearchUrlForGuideItem(row),
  };
}

async function fetchPostgrest(pathWithQuery, timeoutMs = 5000) {
  if (guideTableAvailable === false) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/${pathWithQuery}`, {
      headers: HEADERS,
      credentials: 'omit',
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (resp.status === 404) {
      // Migration not applied yet -> gracefully disable for this session
      guideTableAvailable = false;
      return null;
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      if (errText.includes('PGRST205') || errText.includes('42P01') || errText.includes('cm_price_guide')) {
        guideTableAvailable = false;
      }
      return null;
    }

    guideTableAvailable = true;
    return await resp.json();
  } catch {
    clearTimeout(timer);
    return null;
  }
}

/**
 * Searches `cm_price_guide` across singles and sealed products (displays, ETBs, boosters, etc.).
 * Automatically translates common German query terms (e.g. "Glurak" -> "Charizard", "Display" -> "Booster Box").
 */
export async function searchCardmarketGuide({
  query = '',
  tcgs = [],
  productType = 'all',
  limit = 36,
} = {}) {
  const cleanQuery = normalizeSearchToken(query);
  if (!cleanQuery || cleanQuery.length < 2) return [];

  // Build alternative normalized query (German -> English Pokémon name & "display" -> "booster box")
  const tokens = cleanQuery.split(' ').filter((t) => t.length >= 2);
  if (tokens.length === 0) return [];

  const altTokens = tokens.map((tok) => {
    if (tok === 'display' || tok === 'displays') return 'booster box';
    if (tok === 'top-trainer-box' || tok === 'ttb') return 'elite trainer box';
    try {
      const en = getEnglishPokemonName(tok);
      if (en && normalizeSearchToken(en) !== tok) {
        return normalizeSearchToken(en);
      }
    } catch {
      // ignore translation lookup failures
    }
    return tok;
  });

  const buildFilterClause = (tokenList) => {
    const flatTokens = tokenList
      .join(' ')
      .split(' ')
      .map((t) => t.trim())
      .filter((t) => t.length >= 2)
      .slice(0, 4);
    if (flatTokens.length === 0) return null;
    if (flatTokens.length === 1) {
      return `name_normalized.ilike.*${flatTokens[0]}*`;
    }
    return `and(${flatTokens.map((t) => `name_normalized.ilike.*${t}*`).join(',')})`;
  };

  const primaryClause = buildFilterClause(tokens);
  const altClause = buildFilterClause(altTokens);

  const params = new URLSearchParams();
  params.set(
    'select',
    'id_product,game_id,tcg,name,is_sealed,category_name,product_type,product_group,trend,low,avg,avg1,avg7,avg30,trend_holo,low_holo,snapshot_date'
  );
  params.set('limit', String(limit));
  params.set('order', 'trend.desc.nullslast,avg.desc.nullslast');

  if (altClause && altClause !== primaryClause) {
    params.set('or', `(${primaryClause},${altClause})`);
  } else if (primaryClause) {
    const flatTokens = tokens.slice(0, 4);
    if (flatTokens.length === 1) {
      params.set('name_normalized', `ilike.*${flatTokens[0]}*`);
    } else {
      params.set('and', `(${flatTokens.map((t) => `name_normalized.ilike.*${t}*`).join(',')})`);
    }
  }

  // Filter by selected TCGs
  const activeTcgs = Array.isArray(tcgs) ? tcgs.filter((t) => t && t !== 'ALL') : [];
  if (activeTcgs.length === 1) {
    params.set('tcg', `eq.${activeTcgs[0]}`);
  } else if (activeTcgs.length > 1) {
    params.set('tcg', `in.(${activeTcgs.join(',')})`);
  }

  // Filter by product type (singles, sealed, display, etb, upc-promo, tin-blister, booster-deck)
  if (productType === 'singles') {
    params.set('is_sealed', 'eq.false');
    params.set('product_group', 'eq.singles');
  } else if (productType === 'sealed') {
    params.set('is_sealed', 'eq.true');
  } else if (productType && productType !== 'all') {
    params.set('is_sealed', 'eq.true');
    params.set('product_group', `eq.${productType}`);
  }

  const rows = await fetchPostgrest(`cm_price_guide?${params.toString()}`);
  if (!Array.isArray(rows)) return [];
  return rows.map(formatGuideItemForUI).filter(Boolean);
}

/**
 * Fetches daily historical snapshots for a single Cardmarket `id_product`.
 */
export async function fetchCardmarketGuideHistory(idProduct, limit = 180) {
  if (!idProduct) return [];
  const params = new URLSearchParams();
  params.set('select', 'snapshot_date,trend,low,avg,avg7,avg30,trend_holo,low_holo');
  params.set('id_product', `eq.${Number(idProduct)}`);
  params.set('order', 'snapshot_date.asc');
  params.set('limit', String(limit));

  const rows = await fetchPostgrest(`cm_price_guide_history?${params.toString()}`);
  return Array.isArray(rows) ? rows : [];
}

/**
 * Conservative base-layer fallback lookup for BulkScanner when no exact extension
 * scan (`price_history`) exists yet. Requires strong token overlap so we never
 * return a misleading price for an unrelated card.
 */
export async function lookupCardmarketGuideFallback({
  nameEn = '',
  nameDe = '',
  code = '',
  tcg = 'Pokemon',
  isSealed = false,
} = {}) {
  const candidateName = normalizeSearchToken(nameEn || getEnglishPokemonName(nameDe) || nameDe);
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!candidateName || candidateName.length < 3) return null;

  // For One Piece codes like OP01-001 or ST01-012, Cardmarket product names include the code directly!
  const isOnePieceCode = /^(OP|ST|EB|PRB|P)\d{0,2}-\d{2,3}/i.test(cleanCode);
  const query = isOnePieceCode ? `${candidateName} ${cleanCode}` : candidateName;

  const hits = await searchCardmarketGuide({
    query,
    tcgs: tcg ? [tcg] : [],
    productType: isSealed ? 'sealed' : 'singles',
    limit: 12,
  });

  if (!hits || hits.length === 0) return null;

  // Prefer exact code match in product name when code is present
  if (cleanCode) {
    const codeNorm = normalizeSearchToken(cleanCode);
    const codeExact = hits.find(
      (h) => normalizeSearchToken(h.name).includes(codeNorm) && getPrimaryGuidePrice(h) !== null
    );
    if (codeExact) return codeExact;
  }

  // If only one strong priced match or exact name match exists, return it
  const exactNameMatch = hits.find((h) => {
    const hNorm = normalizeSearchToken(h.name);
    return (hNorm === candidateName || hNorm.startsWith(`${candidateName} [`)) && getPrimaryGuidePrice(h) !== null;
  });

  if (exactNameMatch) return exactNameMatch;
  if (isSealed && hits.length > 0 && getPrimaryGuidePrice(hits[0]) !== null) {
    return hits[0];
  }

  return null;
}
