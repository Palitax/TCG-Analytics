/**
 * TCGGO Ultra API Service + 24h Supabase/Local Cache
 *
 * Replaces distorted Cardmarket S3 singles `low`/`trend` fallbacks and redundant
 * per-card TCGPlayer/image lookups with clean Near-Mint language-specific pricing
 * (`lowest_near_mint_JP`, `_DE`, `_EU_only`, etc.) routed via `/api/tcggo`.
 */

import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';
import { extractCardCode, parseCardCodeComponents } from './csv-parser.js';
import { getEnglishPokemonName, getGermanCardDetails, translateCardName } from './tcg-translations.js';

export const MAX_TCGGO_CALLS_PER_RUN = 250;
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const LOCAL_CACHE_KEY = 'tcggo_cache_v1';
const LOCAL_CACHE_MAX = 1000;

let cacheTableAvailable = null;

// Known Japanese Pokémon set codes (without relying solely on rawLanguage)
const JP_POKEMON_SET_RE =
  /^(?:sv\d+[a-z]?|sv-?p|s\d+[a-z]|sm\d+[a-z]|m\d+[a-z]|xy\d+[a-z]|bw\d+[a-z]|s8a|s12a|s11a|s10b|s10a|s9a|sv2a|sv4a|sv8a|sv8pt5|m6a)$/i;

const JP_SCRIPT_RE = /[\u3040-\u30ff\u4e00-\u9faf]/;

function normalizeText(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCardNum(raw) {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  const slashPart = str.includes('/') ? str.split('/')[0].trim() : str;
  return slashPart.replace(/^0+(?=\d)/, '').toLowerCase();
}

function isJapaneseHint(item, parsedComp) {
  if (!item) return false;
  if (String(item.rawLanguage || '').toUpperCase() === 'JP') return true;

  const textBlob = `${item.rawName || ''} ${item.detectedName || ''} ${item.rawSet || ''} ${item.setNameDe || ''}`;
  if (JP_SCRIPT_RE.test(textBlob)) return true;

  const code = String(item.detectedCode || item.rawCode || '').trim();
  if (/\/\s*sv-p\b/i.test(code) || /\bsv-p\b/i.test(code)) return true;

  const setCode = String(parsedComp?.setCode || '').trim();
  if (setCode && JP_POKEMON_SET_RE.test(setCode)) return true;

  return false;
}

/**
 * Resolves the TCGGO API game slug (`pokemon`, `pokemon-jp`, `one-piece`, `one-piece-jp`, `lorcana`).
 */
export function resolveTcgGoGame(item, parsedComp = null) {
  const tcg = String(item?.tcg || 'Pokemon').toLowerCase();
  const jp = isJapaneseHint(item, parsedComp);

  if (tcg.includes('one') || tcg === 'op') {
    return jp ? 'one-piece-jp' : 'one-piece';
  }
  if (tcg.includes('lorcana')) {
    return 'lorcana';
  }
  if (tcg.includes('magic') || tcg === 'mtg') {
    return 'magic';
  }
  if (tcg.includes('yugi')) {
    return 'yugioh';
  }
  return jp ? 'pokemon-jp' : 'pokemon';
}

/**
 * Builds a deterministic cache key for a parsed CSV card entry.
 */
export function buildTcgGoLookupKey(game, parsedComp, cleanName, code) {
  const setCode = normalizeText(parsedComp?.setCode || '').replace(/\s+/g, '');
  const cardNum = normalizeCardNum(parsedComp?.cardNum || parsedComp?.cardNumPad || '');
  if (setCode && cardNum) {
    return `${game}|${setCode}|${cardNum}`;
  }
  const numFromCode = code && code.includes('/') ? normalizeCardNum(code.split('/')[0]) : normalizeCardNum(code);
  const nameSlug = normalizeText(cleanName).replace(/\s+/g, '-');
  return `${game}|name:${nameSlug || 'unknown'}|${cardNum || numFromCode || '0'}`;
}

function readLocalCacheMap() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(LOCAL_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalCacheEntries(rows) {
  try {
    if (typeof localStorage === 'undefined' || !Array.isArray(rows) || rows.length === 0) return;
    const map = readLocalCacheMap();
    for (const row of rows) {
      if (row?.lookup_key) {
        map[row.lookup_key] = row;
      }
    }
    const entries = Object.entries(map);
    if (entries.length > LOCAL_CACHE_MAX) {
      entries.sort((a, b) => new Date(b[1]?.fetched_at || 0) - new Date(a[1]?.fetched_at || 0));
      const trimmed = Object.fromEntries(entries.slice(0, LOCAL_CACHE_MAX));
      localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(trimmed));
    } else {
      localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Strictly extracts Near Mint Cardmarket price for the requested language without
 * ever leaking Traditional Chinese (TC) or Korean (KR) lows into Japanese (JP) prices.
 */
export function extractTcgGoPrice(card, { language = 'EN', euOnly = true, variant = null } = {}) {
  if (!card || typeof card !== 'object') return null;

  let activePrices = card.prices || {};
  let variantLabel = null;

  if (variant && Array.isArray(card.variants) && card.variants.length > 0) {
    const normVar = normalizeText(variant);
    const matchedVar = card.variants.find((v) => {
      const hay = normalizeText(`${v?.type || ''} ${v?.label || ''}`);
      return hay && normVar && (hay.includes(normVar) || normVar.includes(hay));
    });
    if (matchedVar?.prices?.cardmarket) {
      activePrices = matchedVar.prices;
      variantLabel = matchedVar.label || matchedVar.type || variant;
    }
  }

  const cm = activePrices.cardmarket || {};
  const lang = String(language || 'EN').toUpperCase();

  const pickPair = (euField, globalField) => {
    const primary = euOnly ? cm[euField] : cm[globalField];
    const secondary = euOnly ? cm[globalField] : cm[euField];
    const val = primary != null ? primary : secondary;
    return val != null && Number.isFinite(Number(val)) ? Number(val) : null;
  };

  let priceEur = null;
  let languageUsed = lang;

  if (lang === 'JP' || lang === 'JA' || lang === 'JPN') {
    priceEur = pickPair('lowest_near_mint_JP_EU_only', 'lowest_near_mint_JP');
    languageUsed = 'JP';
  } else if (lang === 'DE') {
    priceEur = pickPair('lowest_near_mint_DE_EU_only', 'lowest_near_mint_DE');
    if (priceEur == null) {
      priceEur = pickPair('lowest_near_mint_EU_only', 'lowest_near_mint');
    }
  } else if (lang === 'FR' || lang === 'ES' || lang === 'IT') {
    priceEur = pickPair(`lowest_near_mint_${lang}_EU_only`, `lowest_near_mint_${lang}`);
    if (priceEur == null) {
      priceEur = pickPair('lowest_near_mint_EU_only', 'lowest_near_mint');
    }
  } else {
    priceEur = pickPair('lowest_near_mint_EU_only', 'lowest_near_mint');
    if (priceEur == null && String(card.lang || '').toLowerCase() === 'jp') {
      priceEur = pickPair('lowest_near_mint_JP_EU_only', 'lowest_near_mint_JP');
      languageUsed = 'JP';
    }
  }

  const numOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  const tcgplayerEur = numOrNull(activePrices?.tcg_player?.market_price);

  return {
    priceEur,
    avg7: numOrNull(cm['7d_average']),
    avg30: numOrNull(cm['30d_average']),
    availableItems: cm.available_items != null ? Number(cm.available_items) : null,
    languageUsed,
    euOnly,
    variantLabel,
    tcgplayerEur,
    image: card.image || null,
    cardmarketId: card.cardmarket_id != null ? Number(card.cardmarket_id) : null,
    tcggoId: card.id != null ? Number(card.id) : null,
    tcggoUrl: card.tcggo_url || null,
    cardmarketUrl: card.links?.cardmarket || null,
    cardCodeNumber: card.card_code_number || null,
    episodeCode: card.episode?.code || null,
    episodeName: card.episode?.name || null,
    nameEn: card.name_en || card.name || null,
  };
}

/**
 * Bulk-reads cached TCGGO rows from `public.tcggo_cache` (falling back to localStorage).
 */
export async function fetchTcgGoCacheBulk(lookupKeys) {
  const result = new Map();
  const keys = Array.from(new Set((lookupKeys || []).filter(Boolean)));
  if (keys.length === 0) return result;

  const localMap = readLocalCacheMap();
  for (const k of keys) {
    if (localMap[k]) result.set(k, localMap[k]);
  }

  if (cacheTableAvailable === false) return result;

  const CHUNK_SIZE = 70;
  for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
    const chunk = keys.slice(i, i + CHUNK_SIZE);
    const inList = chunk.map((k) => `"${k.replace(/"/g, '')}"`).join(',');
    try {
      const resp = await fetch(
        `${SUPABASE_URL}/rest/v1/tcggo_cache?lookup_key=in.(${encodeURIComponent(inList)})&select=*`,
        {
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          },
          credentials: 'omit',
          signal: AbortSignal.timeout(5000),
        }
      );
      if (resp.status === 404) {
        cacheTableAvailable = false;
        return result;
      }
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        if (txt.includes('PGRST205') || txt.includes('42P01') || txt.includes('tcggo_cache')) {
          cacheTableAvailable = false;
          return result;
        }
        continue;
      }
      cacheTableAvailable = true;
      const rows = await resp.json();
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row?.lookup_key) {
            result.set(row.lookup_key, row);
          }
        }
      }
    } catch {
      // Keep local cache fallback on transient network error
    }
  }

  return result;
}

/**
 * Upserts resolved TCGGO records into `public.tcggo_cache` and mirrors to localStorage.
 */
export async function upsertTcgGoCache(entries, accessToken = null) {
  if (!Array.isArray(entries) || entries.length === 0) return;

  const nowIso = new Date().toISOString();
  const rows = entries.map((e) => ({
    lookup_key: e.lookupKey,
    game: e.game,
    tcggo_id: e.card.id != null ? Number(e.card.id) : null,
    cardmarket_id: e.card.cardmarket_id != null ? Number(e.card.cardmarket_id) : null,
    tcgplayer_id: e.card.tcgplayer_id != null ? Number(e.card.tcgplayer_id) : null,
    name: e.card.name || null,
    name_en: e.card.name_en || e.card.name || null,
    card_number: e.card.card_number != null ? String(e.card.card_number) : null,
    card_code_number: e.card.card_code_number || null,
    episode_code: e.card.episode?.code || null,
    episode_name: e.card.episode?.name || null,
    image_url: e.card.image || null,
    tcggo_url: e.card.tcggo_url || null,
    prices_json: e.card.prices || {},
    variants_json: Array.isArray(e.card.variants) ? e.card.variants : [],
    fetched_at: nowIso,
    updated_at: nowIso,
  }));

  writeLocalCacheEntries(rows);

  if (cacheTableAvailable === false || !accessToken) return;

  const CHUNK_SIZE = 100;
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const batch = rows.slice(i, i + CHUNK_SIZE);
    try {
      const resp = await fetch(`${SUPABASE_URL}/rest/v1/tcggo_cache?on_conflict=lookup_key`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify(batch),
        credentials: 'omit',
        signal: AbortSignal.timeout(8000),
      });
      if (resp.status === 404) {
        cacheTableAvailable = false;
        return;
      }
      if (resp.ok) {
        cacheTableAvailable = true;
      }
    } catch {
      // Non-fatal: localStorage still retains the entry
    }
  }
}

function cacheRowToCard(row) {
  if (!row) return null;
  return {
    id: row.tcggo_id,
    cardmarket_id: row.cardmarket_id,
    tcgplayer_id: row.tcgplayer_id,
    name: row.name,
    name_en: row.name_en,
    card_number: row.card_number,
    card_code_number: row.card_code_number,
    episode: {
      code: row.episode_code,
      name: row.episode_name,
    },
    image: row.image_url,
    tcggo_url: row.tcggo_url,
    prices: row.prices_json || {},
    variants: Array.isArray(row.variants_json) ? row.variants_json : [],
  };
}

function scoreTcgGoCandidate(card, { nameEn, cleanName, cardNum, setCode, rawSet }) {
  let score = 0;
  const candNum = normalizeCardNum(card.card_number);
  const targetNum = normalizeCardNum(cardNum);

  if (targetNum && candNum && candNum === targetNum) score += 60;
  else if (targetNum && candNum && candNum !== targetNum) score -= 40;

  const epCode = normalizeText(card.episode?.code || '').replace(/\s+/g, '');
  const targetSetCode = normalizeText(setCode || '').replace(/\s+/g, '');
  if (targetSetCode && epCode && epCode === targetSetCode) score += 50;
  else if (targetSetCode && epCode && (epCode.includes(targetSetCode) || targetSetCode.includes(epCode))) score += 25;

  const epName = normalizeText(card.episode?.name || '');
  const targetSetName = normalizeText(rawSet || '');
  if (targetSetName && epName && (epName.includes(targetSetName) || targetSetName.includes(epName))) score += 20;

  const candName = normalizeText(card.name_en || card.name || '');
  const normTargetName = normalizeText(nameEn || cleanName || '');
  if (normTargetName && candName === normTargetName) score += 30;
  else if (normTargetName && candName.includes(normTargetName)) score += 15;

  return score;
}

function applyTcgGoCardToItem(item, card, sourceLabel = 'TCGGO NM') {
  const lang = String(item.rawLanguage || (resolveTcgGoGame(item) === 'pokemon-jp' ? 'JP' : 'EN')).toUpperCase();
  const extracted = extractTcgGoPrice(card, {
    language: lang,
    euOnly: true,
    variant: item.variant || null,
  });
  if (!extracted) return false;

  if (extracted.priceEur !== null) {
    item.status = 'matched';
    item.priceSource = 'tcggo';
    item.lastPrice = extracted.priceEur;
    item.lastCheckDate = new Date().toLocaleDateString('de-DE', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
    });
    item.lastCheckRelative = sourceLabel;
    item.filterInfo = `NM, ${extracted.euOnly ? 'EU' : 'Global'}, ${extracted.languageUsed}`;
  } else {
    // Still enrich metadata/image/TCGPlayer even if CM NM price for that exact language is missing
    if (!item.filterInfo) {
      item.filterInfo = `NM, EU, ${extracted.languageUsed}`;
    }
  }

  if (extracted.image && !item.imageUrl) {
    item.imageUrl = extracted.image;
  }

  if (extracted.tcgplayerEur !== null) {
    item.tcgplayerPrice = extracted.tcgplayerEur;
    item.tcgplayerMarketPrice = extracted.tcgplayerEur;
    item.tcgplayerCurrency = 'EUR';
  }

  if (extracted.cardmarketUrl && (!item.cardDetails || !item.cardDetails.cardmarket_url)) {
    item.cardDetails = {
      ...(item.cardDetails || {}),
      cardmarket_url: extracted.cardmarketUrl,
    };
  }

  if (!item.nameEn && extracted.nameEn) {
    item.nameEn = extracted.nameEn;
  }
  if (!item.rawSet && extracted.episodeName) {
    item.rawSet = extracted.episodeName;
  }

  const germanDetails = getGermanCardDetails(item);
  if (germanDetails?.nameDe && (!item.nameDe || item.nameDe.toLowerCase() === 'karte')) {
    item.nameDe = germanDetails.nameDe;
  }
  if (germanDetails?.setNameDe && !item.setNameDe) {
    item.setNameDe = germanDetails.setNameDe;
  }

  item.tcggoData = extracted;
  return extracted.priceEur !== null;
}

async function getSupabaseAccessToken() {
  try {
    const { data } = await supabase.auth.getSession();
    if (data?.session?.access_token) {
      return data.session.access_token;
    }
  } catch {}

  try {
    if (typeof localStorage !== 'undefined') {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.includes('supabase') || key.includes('auth-token') || key.includes('tcg_user_session'))) {
          const val = localStorage.getItem(key);
          if (!val) continue;
          const parsed = JSON.parse(val);
          const token = parsed?.access_token || parsed?.currentSession?.access_token || null;
          if (typeof token === 'string' && token.length >= 20) {
            return token;
          }
        }
      }
    }
  } catch {}

  return null;
}

async function callTcgGoProxy(params, accessToken, fetchFn = fetch) {
  const qs = new URLSearchParams(params);
  const resp = await fetchFn(`/api/tcggo?${qs.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(25000),
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${resp.status}`);
  }
  return resp.json();
}

function prepareItemMeta(item) {
  const code = (
    item.detectedCode ||
    extractCardCode(item.whatnot?.beschreibung) ||
    extractCardCode(item.rawCode || item.rawName || item.rawFile) ||
    ''
  ).trim();
  const rawFullName = item.detectedName || item.rawName || '';
  let cleanName = rawFullName.replace(/\([^)]*\)/g, '').split(/\s+LV\./i)[0].trim();
  if (cleanName.toLowerCase() === 'karte' || cleanName.toLowerCase() === 'sammelkarte') {
    cleanName = '';
  }
  const parsedComp = parseCardCodeComponents(code, rawFullName, item.rawSet || item.setNameDe || '');
  const game = resolveTcgGoGame(item, parsedComp);
  const nameEn = getEnglishPokemonName(cleanName) || translateCardName(cleanName, item.tcg) || cleanName;
  const lookupKey = buildTcgGoLookupKey(game, parsedComp, nameEn || cleanName, code);
  const cardNum = parsedComp?.cardNumPad || parsedComp?.cardNum || (code.includes('/') ? code.split('/')[0].replace(/\D/g, '') : '');

  return {
    item,
    code,
    cleanName,
    nameEn,
    parsedComp,
    game,
    lookupKey,
    cardNum,
    setCode: parsedComp?.setCode || '',
    rawSet: item.rawSet || item.setNameDe || '',
  };
}

/**
 * Batch-enriches items via 24h Supabase/local cache first, then 20-ID batches
 * (`cardmarket_ids`), and finally targeted `name + card_number` searches within
 * the hard per-run call cap.
 */
export async function batchEnrichItemsWithTcgGo(items, options = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length === 0) {
    return { callsUsed: 0, cacheHits: 0, matched: 0, total: 0, lastError: null };
  }

  const maxCalls = Number.isFinite(options.maxCalls) ? options.maxCalls : MAX_TCGGO_CALLS_PER_RUN;
  const forceRefresh = options.forceRefresh === true;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const fetchFn = options.fetchFn || fetch;
  const budget = { used: 0 };

  const metas = list.map(prepareItemMeta);
  const cacheMap = await fetchTcgGoCacheBulk(metas.map((m) => m.lookupKey));

  const now = Date.now();
  let cacheHits = 0;
  let matched = 0;
  let lastError = null;
  const staleWithCmId = [];
  const unseenNeedsSearch = [];

  for (const m of metas) {
    const cachedRow = cacheMap.get(m.lookupKey);
    const fetchedMs = cachedRow?.fetched_at ? new Date(cachedRow.fetched_at).getTime() : 0;
    const isFresh =
      !forceRefresh && Boolean(cachedRow && Number.isFinite(fetchedMs) && now - fetchedMs < CACHE_TTL_MS);

    if (isFresh) {
      const card = cacheRowToCard(cachedRow);
      if (applyTcgGoCardToItem(m.item, card, 'TCGGO Cache')) {
        matched++;
      }
      cacheHits++;
      continue;
    }

    const knownCmId =
      cachedRow?.cardmarket_id ||
      m.item.cardmarketId ||
      m.item.cmGuideProduct?.id_product ||
      null;

    if (knownCmId && /^\d+$/.test(String(knownCmId))) {
      staleWithCmId.push({ ...m, cmId: Number(knownCmId) });
    } else {
      unseenNeedsSearch.push(m);
    }
  }

  const accessToken =
    options.accessToken !== undefined ? options.accessToken : await getSupabaseAccessToken();

  if (staleWithCmId.length === 0 && unseenNeedsSearch.length === 0) {
    return { callsUsed: budget.used, cacheHits, matched, total: list.length, lastError };
  }

  if (!accessToken) {
    return {
      callsUsed: budget.used,
      cacheHits,
      matched,
      total: list.length,
      lastError: 'Nicht eingeloggt (kein Supabase-Token)',
    };
  }

  const toPersist = [];

  // Phase B: 20-ID batches grouped by game
  const byGameBatch = new Map();
  for (const m of staleWithCmId) {
    if (!byGameBatch.has(m.game)) byGameBatch.set(m.game, []);
    byGameBatch.get(m.game).push(m);
  }

  for (const [game, gameMetas] of byGameBatch.entries()) {
    for (let i = 0; i < gameMetas.length; i += 20) {
      if (budget.used >= maxCalls) break;
      const chunk = gameMetas.slice(i, i + 20);
      const ids = Array.from(new Set(chunk.map((m) => m.cmId)));
      budget.used++;

      try {
        const resp = await callTcgGoProxy(
          { action: 'batch', game, cardmarket_ids: ids.join(','), include_variants: '1' },
          accessToken,
          fetchFn
        );
        const cardsByCmId = new Map();
        for (const c of resp?.data || []) {
          if (c?.cardmarket_id != null) {
            cardsByCmId.set(Number(c.cardmarket_id), c);
          }
        }
        for (const m of chunk) {
          const card = cardsByCmId.get(m.cmId);
          if (card) {
            if (applyTcgGoCardToItem(m.item, card, 'TCGGO NM')) matched++;
            toPersist.push({ lookupKey: m.lookupKey, game: m.game, card });
          } else {
            unseenNeedsSearch.push(m);
          }
        }
      } catch (err) {
        lastError = err?.message || 'TCGGO Batch-Fehler';
        console.warn('[TCGGO batch] warning:', lastError);
      }

      if (onProgress) {
        onProgress(cacheHits + i + chunk.length, metas.length, `TCGGO Batch (${game})`);
      }
    }
  }

  // Phase C: Targeted searches for unseen cards (concurrency 4)
  let searchIdx = 0;
  const CONCURRENCY = 4;

  const searchWorker = async () => {
    while (searchIdx < unseenNeedsSearch.length && budget.used < maxCalls) {
      const idx = searchIdx++;
      const m = unseenNeedsSearch[idx];
      const searchName = m.nameEn || m.cleanName;
      if (!searchName && !m.cardNum) continue;

      const trySearch = async (numQuery) => {
        if (budget.used >= maxCalls) return [];
        budget.used++;
        const params = { action: 'search', game: m.game, include_variants: '1' };
        if (searchName) params.name = searchName;
        if (numQuery) params.card_number = numQuery;
        const resp = await callTcgGoProxy(params, accessToken, fetchFn);
        return Array.isArray(resp?.data) ? resp.data : [];
      };

      try {
        let candidates = await trySearch(m.cardNum);
        const unpaddedNum = normalizeCardNum(m.cardNum);
        if (candidates.length === 0 && m.cardNum && unpaddedNum && unpaddedNum !== m.cardNum) {
          candidates = await trySearch(unpaddedNum);
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => scoreTcgGoCandidate(b, m) - scoreTcgGoCandidate(a, m));
          const best = candidates[0];
          if (applyTcgGoCardToItem(m.item, best, 'TCGGO NM')) matched++;
          toPersist.push({ lookupKey: m.lookupKey, game: m.game, card: best });
        }
      } catch (err) {
        lastError = err?.message || 'TCGGO Suchfehler';
        console.warn('[TCGGO search] warning:', searchName, m.cardNum, lastError);
      }

      if (onProgress) {
        onProgress(
          Math.min(metas.length, cacheHits + staleWithCmId.length + idx + 1),
          metas.length,
          m.item.nameDe || searchName || m.code
        );
      }
    }
  };

  if (unseenNeedsSearch.length > 0 && budget.used < maxCalls) {
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, unseenNeedsSearch.length) }, () => searchWorker())
    );
  }

  if (toPersist.length > 0) {
    await upsertTcgGoCache(toPersist, accessToken);
  }

  return { callsUsed: budget.used, cacheHits, matched, total: list.length, lastError };
}

/**
 * Convenience helper for refreshing a single item via TCGGO (cache + max 3 API calls).
 */
export async function enrichSingleItemWithTcgGo(item) {
  if (!item) return null;
  return batchEnrichItemsWithTcgGo([item], { maxCalls: 3 });
}
