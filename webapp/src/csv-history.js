import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';
import { parseCSV, normalizeScanData, parseCardCodeComponents } from './csv-parser.js';
import { parseLocalizedNumber, resolveCardBuyInPrice } from './whatnot-calculator.js';
import { sanitizeCardTagsList, getEffectiveCardTags, parseTagsColumnValue } from './card-tags.js';

const CSV_HISTORY_CARD_ID = '__CSV_HISTORY__';
const CSV_HISTORY_TCG = 'CsvHistory';
const MAX_LOCAL_ENTRIES = 60;
const MAX_CLOUD_ENTRIES = 45;
const MAX_LOCAL_CSV_CHARS = 350_000;
const MAX_CLOUD_TOTAL_CHARS = 480_000;
const MAX_CARDS_PER_ENTRY = 400;

let cachedUserId = null;
let memoryEntries = [];
let memoryDeletedIds = {};
let memoryUpdatedAt = 0;
let cloudWriteChain = Promise.resolve();
let cloudWriteSeq = 0;
const parsedCsvCardsCache = new Map();

function getLocalKey(userId) {
  return `tcg_csv_history_v1_${userId || 'guest'}`;
}

function decodeJwtPayload(token) {
  try {
    const base64Url = token.split('.')[1];
    if (!base64Url) return null;
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(
      atob(base64)
        .split('')
        .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    );
    return JSON.parse(jsonPayload);
  } catch {
    return null;
  }
}

async function getAuthTokens() {
  const tokens = [];
  const nowSec = Math.floor(Date.now() / 1000);

  try {
    const sessionPromise = supabase.auth.getSession();
    const timeoutPromise = new Promise((resolve) =>
      setTimeout(() => resolve({ data: { session: null } }), 1500)
    );
    const {
      data: { session },
    } = await Promise.race([sessionPromise, timeoutPromise]);
    if (session?.access_token) {
      const exp = decodeJwtPayload(session.access_token)?.exp || session.expires_at;
      if (!exp || exp > nowSec + 15) {
        tokens.push(session.access_token);
      }
    }
  } catch {}

  if (tokens.length === 0) {
    try {
      const raw =
        localStorage.getItem('tcg_user_session') ||
        localStorage.getItem('sb-api-supabase-auth-token');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.access_token) {
          const exp = decodeJwtPayload(parsed.access_token)?.exp;
          if (!exp || exp > nowSec + 15) {
            tokens.push(parsed.access_token);
          }
        }
      }
    } catch {}
  }

  if (!tokens.includes(SUPABASE_ANON_KEY)) {
    tokens.push(SUPABASE_ANON_KEY);
  }
  return tokens;
}

async function restFetch(url, options = {}) {
  const tokens = await getAuthTokens();
  let lastResp = null;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs || 10000);
    try {
      const resp = await fetch(url, {
        method: options.method || 'GET',
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${token}`,
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Pragma: 'no-cache',
          ...(options.headers || {}),
        },
        ...(options.body !== undefined ? { body: options.body } : {}),
      });
      clearTimeout(timeoutId);
      lastResp = resp;
      if (resp.ok) return resp;
      if ((resp.status === 401 || resp.status === 403) && i < tokens.length - 1) {
        continue;
      }
      return resp;
    } catch (err) {
      clearTimeout(timeoutId);
      if (i === tokens.length - 1) throw err;
    }
  }
  return lastResp;
}

function sanitizeImageUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:') && trimmed.length > 512) return null;
  return trimmed.slice(0, 420);
}

function sanitizePriceNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const parsed = parseLocalizedNumber(val);
  if (parsed === null || !Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100) / 100;
}

function normalizePriceSource(rawSource, filterInfo = '', lastCheck = '', hasPrice = false) {
  const s = String(rawSource || '').trim().toLowerCase();
  if (s === 'manual' || s === 'manuell') return 'manual';
  if (s === 'cm' || s === 'cardmarket' || s === 'db') return 'cm';
  if (s === 'csv') return 'csv';

  const infoLower = `${filterInfo || ''} ${lastCheck || ''}`.toLowerCase();
  if (infoLower.includes('manuell') || infoLower.includes('manual')) return 'manual';
  if (hasPrice && (infoLower.includes('cm') || infoLower.includes('cardmarket') || infoLower.includes('nm') || infoLower.includes('de'))) {
    return 'cm';
  }
  return hasPrice ? 'csv' : '';
}

function sanitizeCardSnapshot(raw, fallbackIdx = 1) {
  if (!raw || typeof raw !== 'object') return null;

  const idxRaw = Number(raw.idx ?? raw.originalIndex ?? raw.index ?? fallbackIdx);
  const idx = Number.isFinite(idxRaw) && idxRaw > 0 ? Math.round(idxRaw) : fallbackIdx;
  const code = String(raw.code ?? raw.detectedCode ?? raw.rawCode ?? '').trim().slice(0, 64);
  const name =
    String(raw.name ?? raw.nameDe ?? raw.detectedName ?? raw.rawName ?? '')
      .trim()
      .slice(0, 140) || code || 'Karte';
  const rawNameEn = String(raw.nameEn ?? raw.detectedName ?? '').trim().slice(0, 140);
  const nameEn = rawNameEn && rawNameEn.toLowerCase() !== name.toLowerCase() ? rawNameEn : '';
  const set = String(raw.set ?? raw.setNameDe ?? raw.rawSet ?? '').trim().slice(0, 100);
  const tcg = String(raw.tcg ?? raw.detectedTcg ?? 'Pokemon').trim().slice(0, 32) || 'Pokemon';
  const condition = String(raw.condition ?? raw.rawCondition ?? 'NM').trim().slice(0, 20) || 'NM';
  const language = String(raw.language ?? raw.rawLanguage ?? 'EN').trim().slice(0, 16) || 'EN';
  const qtyRaw = parseInt(raw.quantity ?? raw.qty ?? 1, 10);
  const quantity = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;

  const price = sanitizePriceNum(raw.price ?? raw.lastPrice);
  const cmPriceRaw = sanitizePriceNum(raw.cmPrice ?? raw.cardmarketPrice);
  const cmPrice = cmPriceRaw !== null ? cmPriceRaw : price;
  const csvPrice = sanitizePriceNum(raw.csvPrice ?? raw.rawPrice);
  const buyInPrice = sanitizePriceNum(raw.buyInPrice ?? raw.buy_in_price);
  const neededPrice = sanitizePriceNum(raw.neededPrice ?? raw.needed_price);
  const cardTypeId = String(raw.cardTypeId ?? raw.card_type_id ?? '').trim().slice(0, 64);
  const cardTypeName = String(raw.cardTypeName ?? raw.card_type_name ?? raw.cardType ?? '').trim().slice(0, 80);
  const tags = Array.isArray(raw.tags)
    ? sanitizeCardTagsList(raw.tags, { game: tcg })
    : typeof raw.tags === 'string' && raw.tags.trim()
      ? parseTagsColumnValue(raw.tags, { game: tcg })
      : [];
  const tagSource = typeof raw.tagSource === 'string' && raw.tagSource.trim() ? raw.tagSource.trim().slice(0, 16) : null;
  const note = String(raw.note ?? raw.streamNote ?? raw.notiz ?? '').trim().slice(0, 500);
  const soldPrice = sanitizePriceNum(raw.soldPrice);
  const isSold = Boolean(raw.isSold || soldPrice !== null);
  const format = String(raw.format ?? raw.verkaufsformat ?? '').trim().slice(0, 40);
  const filterInfo = String(raw.filterInfo ?? '').trim().slice(0, 60);
  const priceSource = normalizePriceSource(
    raw.priceSource || (raw.isManualPrice ? 'manual' : ''),
    filterInfo,
    raw.lastCheckRelative || raw.lastCheck || '',
    price !== null
  );
  const imageUrl = sanitizeImageUrl(raw.imageUrl);
  const rawCmUrl = String(raw.cmUrl ?? raw.cardmarketUrl ?? raw.cardDetails?.cardmarket_url ?? '').trim();
  const cmUrl = rawCmUrl && !rawCmUrl.includes('/Manual/') ? rawCmUrl.slice(0, 320) : '';

  return {
    idx,
    code,
    name,
    nameEn,
    set,
    tcg,
    condition,
    language,
    quantity,
    price,
    cmPrice,
    priceSource,
    csvPrice,
    buyInPrice,
    neededPrice,
    cardTypeId,
    cardTypeName,
    tags,
    tagSource,
    note,
    soldPrice,
    isSold,
    format,
    filterInfo,
    imageUrl,
    cmUrl,
  };
}

function compactCardForStorage(card, { stripImage = false } = {}) {
  const out = {
    idx: card.idx,
    name: card.name,
  };
  if (card.code) out.code = card.code;
  if (card.nameEn) out.nameEn = card.nameEn;
  if (card.set) out.set = card.set;
  if (card.tcg && card.tcg !== 'Pokemon') out.tcg = card.tcg;
  if (card.condition && card.condition !== 'NM') out.condition = card.condition;
  if (card.language && card.language !== 'EN') out.language = card.language;
  if (card.quantity && card.quantity !== 1) out.quantity = card.quantity;
  if (card.price !== null && card.price !== undefined) out.price = card.price;
  if (card.cmPrice !== null && card.cmPrice !== undefined && card.cmPrice !== card.price) {
    out.cmPrice = card.cmPrice;
  }
  if (card.priceSource) out.priceSource = card.priceSource;
  if (card.csvPrice !== null && card.csvPrice !== undefined && card.csvPrice !== card.price) {
    out.csvPrice = card.csvPrice;
  }
  if (card.buyInPrice !== null && card.buyInPrice !== undefined) out.buyInPrice = card.buyInPrice;
  if (card.neededPrice !== null && card.neededPrice !== undefined) out.neededPrice = card.neededPrice;
  if (card.cardTypeId) out.cardTypeId = card.cardTypeId;
  if (card.cardTypeName) out.cardTypeName = card.cardTypeName;
  if (Array.isArray(card.tags) && card.tags.length > 0) out.tags = card.tags;
  if (card.tagSource) out.tagSource = card.tagSource;
  if (card.note) out.note = card.note;
  if (card.soldPrice !== null && card.soldPrice !== undefined) out.soldPrice = card.soldPrice;
  if (card.isSold) out.isSold = true;
  if (card.format) out.format = card.format;
  if (card.filterInfo) out.filterInfo = card.filterInfo;
  if (!stripImage && card.imageUrl) out.imageUrl = card.imageUrl;
  if (card.cmUrl) out.cmUrl = card.cmUrl;
  return out;
}

/**
 * Converts live Bulk Scan, Set Builder, or Stream Overlay items into compact card history snapshots.
 */
export function buildCardSnapshots(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items
    .slice(0, MAX_CARDS_PER_ENTRY)
    .map((item, i) => {
      if (!item || typeof item !== 'object') return null;

      const rawCsvPrice = sanitizePriceNum(item.whatnot?.preis ?? item.rawPrice);
      const lastPriceNum = sanitizePriceNum(item.lastPrice);
      const effectivePrice = lastPriceNum !== null ? lastPriceNum : rawCsvPrice;
      const buyInNum = resolveCardBuyInPrice(item);

      let priceSource = '';
      if (
        item.isManualPrice ||
        item.priceSource === 'manual' ||
        String(item.filterInfo || '').toLowerCase().includes('manuell') ||
        String(item.lastCheckRelative || '').toLowerCase() === 'manuell'
      ) {
        priceSource = 'manual';
      } else if (lastPriceNum !== null) {
        priceSource = 'cm';
      } else if (rawCsvPrice !== null) {
        priceSource = 'csv';
      }

      return sanitizeCardSnapshot(
        {
          idx: item.originalIndex ?? item.index ?? i + 1,
          code: item.detectedCode || item.rawCode || '',
          name: item.nameDe || item.detectedName || item.rawName || item.whatnot?.titel || '',
          nameEn: item.nameEn || item.detectedName || '',
          set: item.setNameDe || item.rawSet || item.cardDetails?.set_name || '',
          tcg: item.tcg || item.detectedTcg || 'Pokemon',
          condition: item.rawCondition || item.whatnot?.zustand || 'NM',
          language: item.rawLanguage || 'EN',
          quantity: item.quantity ?? item.whatnot?.menge ?? 1,
          price: effectivePrice,
          cmPrice: lastPriceNum !== null ? lastPriceNum : effectivePrice,
          priceSource,
          csvPrice: rawCsvPrice,
          buyInPrice: buyInNum,
          neededPrice: sanitizePriceNum(item.neededPrice),
          cardTypeId: item.cardTypeId || '',
          cardTypeName: item.cardTypeName || '',
          tags: getEffectiveCardTags(item),
          tagSource: item.tagSource || null,
          note: item.note || '',
          soldPrice: sanitizePriceNum(item.soldPrice),
          isSold: Boolean(item.isSold),
          format: item.whatnot?.verkaufsformat || '',
          filterInfo: item.filterInfo || '',
          imageUrl: item.imageUrl || item.cardDetails?.image_url || null,
          cmUrl: item.cardmarketUrl || item.cardDetails?.cardmarket_url || '',
        },
        i + 1
      );
    })
    .filter(Boolean);
}

/**
 * Parses any stored CSV text (Whatnot 21-col, Standard Enriched, Set Enriched, or raw scan upload)
 * into standardized card history snapshots so legacy CSV entries open immediately.
 */
export function parseCardsFromCsvContent(csvContent) {
  if (!csvContent || typeof csvContent !== 'string') return [];
  try {
    const parsed = parseCSV(csvContent);
    if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) return [];
    const normalizedItems = normalizeScanData(parsed);

    return parsed.data
      .slice(0, MAX_CARDS_PER_ENTRY)
      .map((rawRow, i) => {
        const norm = normalizedItems[i] || {};

        const enrichedLastPriceRaw =
          rawRow['last_price'] ??
          rawRow['Last Price (€)'] ??
          rawRow['last_price_eur'] ??
          rawRow['cardmarket'] ??
          rawRow['Cardmarket (€)'] ??
          '';
        const whatnotPriceRaw =
          rawRow['preis'] ??
          rawRow['price'] ??
          rawRow['value'] ??
          rawRow['cardmarket_price'] ??
          '';

        const enrichedPrice = sanitizePriceNum(enrichedLastPriceRaw);
        const csvPrice = sanitizePriceNum(whatnotPriceRaw);
        const effectivePrice = enrichedPrice !== null ? enrichedPrice : csvPrice;

        const filterInfo = String(
          rawRow['filter_info'] || rawRow['Filter Info'] || rawRow['preis_quelle'] || rawRow['Preis-Quelle'] || ''
        ).trim();
        const lastCheck = String(rawRow['last_check'] || rawRow['Last Check'] || '').trim();
        const setFromRow = String(rawRow['set_name'] || rawRow['Set Name'] || rawRow['set'] || rawRow['Set'] || '').trim();
        const origIdxRaw = rawRow['original_csv'] ?? rawRow['pipeline'] ?? rawRow['#'] ?? '';
        const parsedIdx = parseInt(origIdxRaw, 10);

        let priceSource = '';
        if (effectivePrice !== null) {
          const checkLower = `${filterInfo} ${lastCheck}`.toLowerCase();
          if (checkLower.includes('manuell') || checkLower.includes('manual')) {
            priceSource = 'manual';
          } else if (enrichedPrice !== null) {
            priceSource = 'cm';
          } else {
            priceSource = 'csv';
          }
        }

        const soldRaw = rawRow['sold_price'] ?? rawRow['verkauft_preis'] ?? rawRow['verkauft'] ?? rawRow['Verkauft (€)'] ?? '';
        const soldPrice = sanitizePriceNum(soldRaw);
        const neededRaw = rawRow['needed_price'] ?? rawRow['benoetigt'] ?? rawRow['Benötigt (€)'] ?? '';
        const neededPrice = sanitizePriceNum(neededRaw);
        const cardTypeName = String(rawRow['kartentyp'] ?? rawRow['Kartentyp'] ?? rawRow['card_type'] ?? '').trim();
        const rawCsvTags = rawRow['tags'] ?? rawRow['Tags'] ?? rawRow['tag'] ?? rawRow['Tag'] ?? '';
        const parsedTags =
          Array.isArray(norm.tags) && norm.tags.length > 0
            ? norm.tags
            : parseTagsColumnValue(rawCsvTags || cardTypeName, { game: norm.tcg });
        const note = String(rawRow['notiz'] ?? rawRow['Notiz'] ?? rawRow['note'] ?? rawRow['Note'] ?? '').trim();
        const statusStr = String(rawRow['status'] || rawRow['Status'] || '').toLowerCase();

        return sanitizeCardSnapshot(
          {
            idx: Number.isFinite(parsedIdx) && parsedIdx > 0 ? parsedIdx : i + 1,
            code: norm.detectedCode || norm.rawCode || rawRow['card_code'] || rawRow['card_number'] || rawRow['code'] || '',
            name: norm.nameDe || norm.detectedName || norm.rawName || rawRow['name'] || rawRow['titel'] || '',
            nameEn: norm.nameEn || norm.detectedName || '',
            set: setFromRow || norm.setNameDe || norm.rawSet || '',
            tcg: norm.tcg || 'Pokemon',
            condition: norm.rawCondition || 'NM',
            language: norm.rawLanguage || 'EN',
            quantity: norm.quantity || 1,
            price: effectivePrice,
            cmPrice: effectivePrice,
            priceSource,
            csvPrice,
            buyInPrice: norm.buyInPrice ?? null,
            neededPrice,
            cardTypeName,
            tags: parsedTags,
            tagSource: norm.tagSource || (rawCsvTags ? 'column' : null),
            note,
            soldPrice,
            isSold: soldPrice !== null || statusStr === 'verkauft' || statusStr === 'sold',
            format: norm.whatnot?.verkaufsformat || '',
            filterInfo,
            imageUrl: norm.imageUrl || null,
          },
          i + 1
        );
      })
      .filter(Boolean);
  } catch (err) {
    console.warn('[CSV History] Failed to parse csvContent:', err);
    return [];
  }
}

/**
 * Returns the full per-card snapshot array for a CSV history entry,
 * lazily falling back to parsing `entry.csvContent` for older entries.
 */
export function getCardsForCsvHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return [];
  if (Array.isArray(entry.cards) && entry.cards.length > 0) {
    return entry.cards;
  }
  if (!entry.csvContent) return [];

  const cacheKey = `${entry.id}::${entry.updatedAt || ''}::${entry.csvContent.length}`;
  if (parsedCsvCardsCache.has(cacheKey)) {
    return parsedCsvCardsCache.get(cacheKey);
  }
  const parsed = parseCardsFromCsvContent(entry.csvContent);
  if (parsedCsvCardsCache.size > 120) {
    const firstKey = parsedCsvCardsCache.keys().next().value;
    parsedCsvCardsCache.delete(firstKey);
  }
  parsedCsvCardsCache.set(cacheKey, parsed);
  return parsed;
}

function normalizeNameSlug(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Builds a canonical cross-CSV matching key for a card snapshot.
 */
export function normalizeCardHistoryKey(card) {
  if (!card || typeof card !== 'object') return '';
  const rawCode = String(card.code || card.detectedCode || card.rawCode || '').trim();
  const rawName = String(card.name || card.nameDe || card.detectedName || card.rawName || '').trim();
  const rawSet = String(card.set || card.setNameDe || card.rawSet || '').trim();

  if (rawCode && /\d/.test(rawCode)) {
    const parsed = parseCardCodeComponents(rawCode, rawName, rawSet);
    if (parsed?.setCode && (parsed.cardNumPad || parsed.cardNum)) {
      const sCode = parsed.setCode.toUpperCase() === '30THC' ? '30C' : parsed.setCode.toUpperCase();
      const num = (parsed.cardNumPad || parsed.cardNum).toUpperCase();
      return `code:${sCode}_${num}`;
    }
    const compact = rawCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (compact.length >= 3) {
      return `code:${compact}`;
    }
  }

  const slug = normalizeNameSlug(rawName);
  if (!slug || slug === 'karte' || slug === 'sammelkarte' || slug === 'trading-card') {
    return rawCode ? `code:${rawCode.toUpperCase()}` : '';
  }
  return `name:${slug}`;
}

export function getCsvEntryEffectiveIsoDate(entry) {
  if (!entry) return '';
  if (entry.customDate && /^\d{4}-\d{2}-\d{2}$/.test(entry.customDate)) {
    return `${entry.customDate}T12:00:00.000Z`;
  }
  return entry.downloadedAt || entry.uploadedAt || entry.createdAt || '';
}

/**
 * Finds every historical appearance & price of a given card across all saved CSV entries.
 */
export function getCardHistoryAcrossEntries(targetCard, entries = memoryEntries) {
  const targetKey = normalizeCardHistoryKey(targetCard);
  if (!targetKey) return [];

  const list = Array.isArray(entries) ? entries : memoryEntries;
  const results = [];

  for (const entry of list) {
    const cards = getCardsForCsvHistoryEntry(entry);
    if (!cards || cards.length === 0) continue;

    // Collect matches inside this entry (if a card appears multiple times in the same CSV, merge qty or pick priced)
    const matching = cards.filter((c) => normalizeCardHistoryKey(c) === targetKey);
    if (matching.length === 0) continue;

    const best =
      matching.find((m) => m.priceSource === 'manual' && m.price !== null) ||
      matching.find((m) => m.price !== null) ||
      matching[0];
    const totalQty = matching.reduce((sum, m) => sum + (Number(m.quantity) || 1), 0);

    results.push({
      entryId: entry.id,
      displayName: entry.displayName,
      fileName: entry.fileName,
      actionType: entry.actionType,
      sourceType: entry.sourceType,
      customDate: entry.customDate || '',
      effectiveIsoDate: getCsvEntryEffectiveIsoDate(entry),
      downloadedAt: entry.downloadedAt || null,
      uploadedAt: entry.uploadedAt || null,
      createdAt: entry.createdAt || null,
      idx: best.idx,
      price: best.price,
      priceSource: best.priceSource,
      csvPrice: best.csvPrice,
      buyInPrice: best.buyInPrice,
      note: best.note || '',
      soldPrice: best.soldPrice,
      isSold: best.isSold,
      quantity: totalQty,
      condition: best.condition,
      language: best.language,
      filterInfo: best.filterInfo,
    });
  }

  return results.sort((a, b) => {
    const tA = Date.parse(a.effectiveIsoDate || '') || 0;
    const tB = Date.parse(b.effectiveIsoDate || '') || 0;
    return tB - tA;
  });
}

/**
 * Builds an aggregated index of all unique cards across every CSV in history,
 * sorted by most recent stream/CSV appearance.
 */
export function buildAllCardHistoryIndex(entries = memoryEntries) {
  const list = Array.isArray(entries) ? entries : memoryEntries;
  const byKey = new Map();

  for (const entry of list) {
    const cards = getCardsForCsvHistoryEntry(entry);
    if (!cards || cards.length === 0) continue;

    const effectiveIsoDate = getCsvEntryEffectiveIsoDate(entry);
    const entryTs = Date.parse(effectiveIsoDate) || 0;

    // Group duplicates within the same CSV entry so each CSV counts once per card
    const perEntryMap = new Map();
    for (const c of cards) {
      const key = normalizeCardHistoryKey(c);
      if (!key) continue;
      const existingInEntry = perEntryMap.get(key);
      if (!existingInEntry) {
        perEntryMap.set(key, { ...c });
      } else {
        existingInEntry.quantity = (existingInEntry.quantity || 1) + (c.quantity || 1);
        if (
          (existingInEntry.price === null && c.price !== null) ||
          (existingInEntry.priceSource !== 'manual' && c.priceSource === 'manual' && c.price !== null)
        ) {
          existingInEntry.price = c.price;
          existingInEntry.priceSource = c.priceSource;
        }
        if (existingInEntry.buyInPrice === null && c.buyInPrice !== null) {
          existingInEntry.buyInPrice = c.buyInPrice;
        }
        if (!existingInEntry.imageUrl && c.imageUrl) {
          existingInEntry.imageUrl = c.imageUrl;
        }
      }
    }

    for (const [key, c] of perEntryMap.entries()) {
      let bucket = byKey.get(key);
      if (!bucket) {
        bucket = {
          key,
          code: c.code || '',
          name: c.name || 'Karte',
          nameEn: c.nameEn || '',
          set: c.set || '',
          tcg: c.tcg || 'Pokemon',
          imageUrl: c.imageUrl || null,
          cmUrl: c.cmUrl || '',
          latestTs: entryTs,
          latestIsoDate: effectiveIsoDate,
          occurrences: [],
        };
        byKey.set(key, bucket);
      } else {
        if (!bucket.code && c.code) bucket.code = c.code;
        if (!bucket.set && c.set) bucket.set = c.set;
        if (!bucket.nameEn && c.nameEn) bucket.nameEn = c.nameEn;
        if (!bucket.imageUrl && c.imageUrl) bucket.imageUrl = c.imageUrl;
        if (!bucket.cmUrl && c.cmUrl) bucket.cmUrl = c.cmUrl;
        if (entryTs > bucket.latestTs) {
          bucket.latestTs = entryTs;
          bucket.latestIsoDate = effectiveIsoDate;
          if (c.name && c.name !== 'Karte') bucket.name = c.name;
        }
      }

      bucket.occurrences.push({
        entryId: entry.id,
        displayName: entry.displayName,
        fileName: entry.fileName,
        actionType: entry.actionType,
        sourceType: entry.sourceType,
        customDate: entry.customDate || '',
        effectiveIsoDate,
        ts: entryTs,
        idx: c.idx,
        price: c.price,
        priceSource: c.priceSource,
        csvPrice: c.csvPrice,
        buyInPrice: c.buyInPrice,
        note: c.note || '',
        soldPrice: c.soldPrice,
        isSold: c.isSold,
        quantity: c.quantity || 1,
        condition: c.condition,
        language: c.language,
      });
    }
  }

  const aggregated = [];
  for (const bucket of byKey.values()) {
    bucket.occurrences.sort((a, b) => b.ts - a.ts);
    const pricedOccurrences = bucket.occurrences.filter((o) => o.price !== null);
    const prices = pricedOccurrences.map((o) => o.price);
    const latestPriced = pricedOccurrences[0] || null;
    const latestBuyInOcc = bucket.occurrences.find((o) => o.buyInPrice !== null) || null;
    const latestSoldOcc = bucket.occurrences.find((o) => o.soldPrice !== null) || null;

    aggregated.push({
      ...bucket,
      occurrenceCount: bucket.occurrences.length,
      latestPrice: latestPriced ? latestPriced.price : null,
      latestPriceSource: latestPriced ? latestPriced.priceSource : '',
      previousPrice: pricedOccurrences.length > 1 ? pricedOccurrences[1].price : null,
      minPrice: prices.length > 0 ? Math.min(...prices) : null,
      maxPrice: prices.length > 0 ? Math.max(...prices) : null,
      latestBuyIn: latestBuyInOcc ? latestBuyInOcc.buyInPrice : null,
      latestSoldPrice: latestSoldOcc ? latestSoldOcc.soldPrice : null,
      hasManualPrice: bucket.occurrences.some((o) => o.priceSource === 'manual'),
    });
  }

  return aggregated.sort((a, b) => {
    if (b.latestTs !== a.latestTs) return b.latestTs - a.latestTs;
    return b.occurrenceCount - a.occurrenceCount;
  });
}

function sanitizeCsvEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!id) return null;

  const fileName = String(raw.fileName || 'export.csv').trim();
  const fallbackDisplay = fileName.replace(/\.csv$/i, '') || fileName;
  const displayName = String(raw.displayName || fallbackDisplay).trim() || fallbackDisplay;
  const actionType =
    raw.actionType === 'stream'
      ? 'stream'
      : raw.actionType === 'upload'
        ? 'upload'
        : 'download';
  const sourceType = String(
    raw.sourceType ||
      (actionType === 'stream'
        ? 'Stream-Abschluss'
        : actionType === 'upload'
          ? 'Bulk Scan Upload'
          : 'CSV Export')
  ).trim();
  const cards = Array.isArray(raw.cards)
    ? raw.cards
        .slice(0, MAX_CARDS_PER_ENTRY)
        .map((c, idx) => sanitizeCardSnapshot(c, idx + 1))
        .filter(Boolean)
    : null;
  const normalizedCards = cards && cards.length > 0 ? cards : null;

  const rawCount = Number(raw.cardCount);
  const cardCount = Number.isFinite(rawCount) && rawCount > 0
    ? Math.round(rawCount)
    : normalizedCards
      ? normalizedCards.length
      : 0;
  const createdAt = raw.createdAt || new Date().toISOString();
  const updatedAt = raw.updatedAt || createdAt;
  const uploadedAt = raw.uploadedAt || null;
  const downloadedAt = raw.downloadedAt || (actionType === 'download' ? createdAt : null);
  const customDate = typeof raw.customDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.customDate.trim())
    ? raw.customDate.trim()
    : '';
  const previewCards = Array.isArray(raw.previewCards) && raw.previewCards.length > 0
    ? raw.previewCards.map((c) => String(c || '').trim()).filter(Boolean).slice(0, 6)
    : normalizedCards
      ? normalizedCards.slice(0, 5).map((c) => c.name || c.code).filter(Boolean)
      : [];
  const csvContent =
    typeof raw.csvContent === 'string' && raw.csvContent.length > 0 && raw.csvContent.length <= MAX_LOCAL_CSV_CHARS
      ? raw.csvContent
      : null;

  return {
    id,
    displayName,
    fileName,
    actionType,
    sourceType,
    cardCount,
    uploadedAt,
    downloadedAt,
    customDate,
    createdAt,
    updatedAt,
    previewCards,
    csvContent,
    cards: normalizedCards,
    hasContent: Boolean(csvContent),
    hasCards: Boolean(normalizedCards || csvContent),
  };
}

function sortEntries(entries) {
  return [...entries].sort((a, b) => {
    const tA = Date.parse(a.downloadedAt || a.uploadedAt || a.createdAt || '') || 0;
    const tB = Date.parse(b.downloadedAt || b.uploadedAt || b.createdAt || '') || 0;
    return tB - tA;
  });
}

function pruneDeletedIds(deletedMap) {
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const next = {};
  for (const [id, ts] of Object.entries(deletedMap || {})) {
    if (Number(ts) > cutoff) {
      next[id] = Number(ts);
    }
  }
  return next;
}

function serializeEntryForStorage(entry, { includeCsv = true, includeCards = true, stripCardImages = false } = {}) {
  const cards =
    includeCards && Array.isArray(entry.cards) && entry.cards.length > 0
      ? entry.cards.map((c) => compactCardForStorage(c, { stripImage: stripCardImages }))
      : null;
  const csvContent = includeCsv ? entry.csvContent || null : null;
  return {
    id: entry.id,
    displayName: entry.displayName,
    fileName: entry.fileName,
    actionType: entry.actionType,
    sourceType: entry.sourceType,
    cardCount: entry.cardCount,
    uploadedAt: entry.uploadedAt,
    downloadedAt: entry.downloadedAt,
    customDate: entry.customDate,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    previewCards: entry.previewCards,
    csvContent,
    cards,
    hasContent: Boolean(csvContent),
    hasCards: Boolean(cards || csvContent),
  };
}

function persistLocal(userId) {
  const key = getLocalKey(userId);
  const prunedDeleted = pruneDeletedIds(memoryDeletedIds);
  memoryDeletedIds = prunedDeleted;

  const entriesToStore = sortEntries(memoryEntries).slice(0, MAX_LOCAL_ENTRIES);

  const trySave = (list) => {
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 2,
        updatedAt: memoryUpdatedAt,
        entries: list,
        deletedIds: prunedDeleted,
      })
    );
  };

  try {
    trySave(entriesToStore.map((e) => serializeEntryForStorage(e)));
  } catch {
    // Quota fallback 1: strip raw csvContent on older entries while keeping card snapshots intact
    const trimmedCsv = entriesToStore.map((entry, idx) =>
      serializeEntryForStorage(entry, {
        includeCsv: idx < 10,
        includeCards: true,
        stripCardImages: idx >= 15,
      })
    );
    try {
      trySave(trimmedCsv);
    } catch {
      // Quota fallback 2: keep compact card snapshots (no images), drop raw csvContent on all but newest 3
      const cardsOnly = entriesToStore.map((entry, idx) =>
        serializeEntryForStorage(entry, {
          includeCsv: idx < 3,
          includeCards: true,
          stripCardImages: true,
        })
      );
      try {
        trySave(cardsOnly);
      } catch {
        const metaOnly = entriesToStore.map((entry) =>
          serializeEntryForStorage(entry, {
            includeCsv: false,
            includeCards: false,
          })
        );
        try {
          trySave(metaOnly);
        } catch {}
      }
    }
  }
}

export function loadLocalCsvHistory(userId) {
  cachedUserId = userId || cachedUserId || null;
  try {
    const raw = localStorage.getItem(getLocalKey(userId));
    if (!raw) {
      memoryEntries = [];
      memoryDeletedIds = {};
      memoryUpdatedAt = 0;
      return [];
    }
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.entries)
      ? parsed.entries.map(sanitizeCsvEntry).filter(Boolean)
      : [];
    memoryEntries = sortEntries(list);
    memoryDeletedIds = parsed?.deletedIds && typeof parsed.deletedIds === 'object' ? parsed.deletedIds : {};
    memoryUpdatedAt = Number(parsed?.updatedAt) || 0;
    return [...memoryEntries];
  } catch {
    return [...memoryEntries];
  }
}

export function getCsvHistoryEntries() {
  return [...memoryEntries];
}

function buildCloudPayloadEntries(entries) {
  const sorted = sortEntries(entries).slice(0, MAX_CLOUD_ENTRIES);
  let usedChars = 0;

  // Pass 1: prioritize card snapshots (so per-card price history always syncs across devices)
  const prepared = sorted.map((entry, idx) => {
    let cards = null;
    if (Array.isArray(entry.cards) && entry.cards.length > 0) {
      const compact = entry.cards.map((c) => compactCardForStorage(c, { stripImage: idx >= 12 }));
      const compactLen = JSON.stringify(compact).length;
      if (usedChars + compactLen <= MAX_CLOUD_TOTAL_CHARS * 0.6) {
        cards = compact;
        usedChars += compactLen;
      } else {
        const noImg = entry.cards.map((c) => compactCardForStorage(c, { stripImage: true }));
        const noImgLen = JSON.stringify(noImg).length;
        if (usedChars + noImgLen <= MAX_CLOUD_TOTAL_CHARS * 0.7) {
          cards = noImg;
          usedChars += noImgLen;
        }
      }
    }
    return { entry, cards };
  });

  // Pass 2: fill remaining cloud budget with raw csvContent (newest first)
  return prepared.map(({ entry, cards }) => {
    let csvContent = entry.csvContent || null;
    if (csvContent) {
      if (usedChars + csvContent.length <= MAX_CLOUD_TOTAL_CHARS) {
        usedChars += csvContent.length;
      } else {
        csvContent = null;
      }
    }
    return {
      id: entry.id,
      displayName: entry.displayName,
      fileName: entry.fileName,
      actionType: entry.actionType,
      sourceType: entry.sourceType,
      cardCount: entry.cardCount,
      uploadedAt: entry.uploadedAt,
      downloadedAt: entry.downloadedAt,
      customDate: entry.customDate,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      previewCards: entry.previewCards,
      csvContent,
      cards,
      hasContent: Boolean(csvContent),
      hasCards: Boolean(cards || csvContent),
    };
  });
}

export function syncCsvHistoryToCloud(userId) {
  const uid = userId || cachedUserId;
  if (!uid) return Promise.resolve({ ok: false, error: 'Not logged in' });

  const mySeq = ++cloudWriteSeq;
  const payloadObj = {
    version: 2,
    updatedAt: memoryUpdatedAt || Date.now(),
    entries: buildCloudPayloadEntries(memoryEntries),
    deletedIds: pruneDeletedIds(memoryDeletedIds),
  };
  const payloadStr = JSON.stringify(payloadObj);
  const createdAtIso = new Date(payloadObj.updatedAt).toISOString();

  const runWrite = async () => {
    try {
      if (mySeq < cloudWriteSeq) return { ok: true, skipped: true };

      const encUserId = encodeURIComponent(uid);
      const encCardId = encodeURIComponent(CSV_HISTORY_CARD_ID);
      const baseUrl = `${SUPABASE_URL}/rest/v1/marked_cards`;

      const checkResp = await restFetch(
        `${baseUrl}?select=id&user_id=eq.${encUserId}&card_id=eq.${encCardId}&order=created_at.desc`
      );
      if (!checkResp || !checkResp.ok) {
        return { ok: false, error: `Lookup failed (${checkResp?.status || 'net'})` };
      }
      const existingRows = await checkResp.json();

      if (Array.isArray(existingRows) && existingRows.length > 0 && existingRows[0]?.id !== undefined) {
        const primaryId = existingRows[0].id;
        const patchResp = await restFetch(
          `${baseUrl}?id=eq.${encodeURIComponent(primaryId)}`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Prefer: 'return=minimal',
            },
            body: JSON.stringify({
              tcg: CSV_HISTORY_TCG,
              comment: payloadStr,
              created_at: createdAtIso,
            }),
          }
        );
        if (!patchResp || !patchResp.ok) {
          return { ok: false, error: `Update failed (${patchResp?.status || 'net'})` };
        }
        if (existingRows.length > 1) {
          const dupIds = existingRows
            .slice(1)
            .map((r) => r.id)
            .filter((id) => id !== undefined && id !== null);
          if (dupIds.length > 0) {
            await restFetch(
              `${baseUrl}?id=in.(${dupIds.map((id) => encodeURIComponent(id)).join(',')})`,
              { method: 'DELETE' }
            ).catch(() => {});
          }
        }
      } else {
        const insertResp = await restFetch(baseUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          },
          body: JSON.stringify([
            {
              user_id: uid,
              card_id: CSV_HISTORY_CARD_ID,
              tcg: CSV_HISTORY_TCG,
              comment: payloadStr,
              created_at: createdAtIso,
            },
          ]),
        });
        if (!insertResp || !insertResp.ok) {
          return { ok: false, error: `Insert failed (${insertResp?.status || 'net'})` };
        }
      }
      return { ok: true };
    } catch (err) {
      console.warn('[CSV History] Cloud sync failed:', err);
      return { ok: false, error: err?.message || String(err) };
    }
  };

  const resultPromise = cloudWriteChain.then(runWrite, runWrite);
  cloudWriteChain = resultPromise.then(() => {}, () => {});
  return resultPromise;
}

export async function pullCsvHistoryFromCloud(userId) {
  const uid = userId || cachedUserId;
  if (!uid) return [...memoryEntries];
  cachedUserId = uid;

  if (memoryEntries.length === 0) {
    loadLocalCsvHistory(uid);
  }

  try {
    const encUserId = encodeURIComponent(uid);
    const encCardId = encodeURIComponent(CSV_HISTORY_CARD_ID);
    const url = `${SUPABASE_URL}/rest/v1/marked_cards?select=id,comment,created_at&user_id=eq.${encUserId}&card_id=eq.${encCardId}&order=created_at.desc&limit=1`;
    const resp = await restFetch(url);
    if (!resp || !resp.ok) return [...memoryEntries];
    const rows = await resp.json();
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0]?.comment) {
      if (memoryEntries.length > 0) {
        syncCsvHistoryToCloud(uid);
      }
      return [...memoryEntries];
    }

    const parsed = JSON.parse(rows[0].comment);
    const remoteEntries = Array.isArray(parsed?.entries)
      ? parsed.entries.map(sanitizeCsvEntry).filter(Boolean)
      : [];
    const remoteDeleted =
      parsed?.deletedIds && typeof parsed.deletedIds === 'object' ? parsed.deletedIds : {};

    const mergedDeleted = { ...memoryDeletedIds };
    for (const [id, ts] of Object.entries(remoteDeleted)) {
      mergedDeleted[id] = Math.max(Number(mergedDeleted[id]) || 0, Number(ts) || 0);
    }

    const byId = new Map();
    for (const localEntry of memoryEntries) {
      byId.set(localEntry.id, localEntry);
    }

    for (const remoteEntry of remoteEntries) {
      const existing = byId.get(remoteEntry.id);
      if (!existing) {
        byId.set(remoteEntry.id, remoteEntry);
      } else {
        const localUpd = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
        const remoteUpd = Date.parse(remoteEntry.updatedAt || remoteEntry.createdAt || '') || 0;
        const winner = remoteUpd > localUpd ? { ...remoteEntry } : { ...existing };
        // Preserve csvContent & cards snapshot if either copy has them
        if (!winner.csvContent && (existing.csvContent || remoteEntry.csvContent)) {
          winner.csvContent = existing.csvContent || remoteEntry.csvContent;
          winner.hasContent = true;
        }
        if ((!winner.cards || winner.cards.length === 0) && (existing.cards?.length || remoteEntry.cards?.length)) {
          winner.cards = existing.cards?.length ? existing.cards : remoteEntry.cards;
        }
        winner.hasCards = Boolean((winner.cards && winner.cards.length > 0) || winner.csvContent);
        byId.set(remoteEntry.id, winner);
      }
    }

    const finalEntries = [];
    for (const [id, entry] of byId.entries()) {
      const delTs = Number(mergedDeleted[id]) || 0;
      const entryTs = Date.parse(entry.updatedAt || entry.createdAt || '') || 0;
      if (delTs > 0 && delTs >= entryTs) continue;
      finalEntries.push(entry);
    }

    memoryDeletedIds = pruneDeletedIds(mergedDeleted);
    memoryEntries = sortEntries(finalEntries).slice(0, MAX_LOCAL_ENTRIES);
    memoryUpdatedAt = Math.max(memoryUpdatedAt, Number(parsed?.updatedAt) || 0);
    persistLocal(uid);
    return [...memoryEntries];
  } catch (err) {
    console.warn('[CSV History] Cloud pull warning:', err);
    return [...memoryEntries];
  }
}

export function recordCsvHistoryEntry(userId, entryData) {
  const uid = userId || cachedUserId;
  if (uid && uid !== cachedUserId) {
    loadLocalCsvHistory(uid);
  }
  const nowIso = new Date().toISOString();
  const id = `csv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const cardsSnapshot = Array.isArray(entryData.cards)
    ? entryData.cards
    : Array.isArray(entryData.items)
      ? buildCardSnapshots(entryData.items)
      : null;

  const actionType =
    entryData.actionType === 'stream'
      ? 'stream'
      : entryData.actionType === 'upload'
        ? 'upload'
        : 'download';

  const entry = sanitizeCsvEntry({
    id,
    displayName: entryData.displayName || String(entryData.fileName || 'CSV').replace(/\.csv$/i, ''),
    fileName: entryData.fileName || `export_${Date.now()}.csv`,
    actionType,
    sourceType:
      entryData.sourceType ||
      (actionType === 'stream'
        ? 'Stream-Abschluss'
        : actionType === 'upload'
          ? 'Bulk Scan Upload'
          : 'CSV Export'),
    cardCount: entryData.cardCount ?? (cardsSnapshot ? cardsSnapshot.length : 0),
    uploadedAt: entryData.uploadedAt || (actionType === 'upload' ? nowIso : null),
    downloadedAt: entryData.downloadedAt || (actionType === 'download' || actionType === 'stream' ? nowIso : null),
    customDate: entryData.customDate || '',
    createdAt: nowIso,
    updatedAt: nowIso,
    previewCards: entryData.previewCards || [],
    csvContent: entryData.csvContent || null,
    cards: cardsSnapshot,
  });

  if (!entry) return null;

  memoryEntries = sortEntries([entry, ...memoryEntries]).slice(0, MAX_LOCAL_ENTRIES);
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) {
    syncCsvHistoryToCloud(uid);
  }
  return entry;
}

export function updateCsvHistoryEntry(userId, entryId, patch = {}) {
  const uid = userId || cachedUserId;
  const idx = memoryEntries.findIndex((e) => e.id === entryId);
  if (idx === -1) return null;

  const existing = memoryEntries[idx];
  const nextDisplayName =
    patch.displayName !== undefined
      ? String(patch.displayName).trim() || existing.fileName.replace(/\.csv$/i, '')
      : existing.displayName;
  const nextCustomDate =
    patch.customDate !== undefined
      ? typeof patch.customDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(patch.customDate.trim())
        ? patch.customDate.trim()
        : ''
      : existing.customDate;

  let nextCards = existing.cards;
  if (Array.isArray(patch.cards)) {
    const cleaned = patch.cards
      .slice(0, MAX_CARDS_PER_ENTRY)
      .map((c, i) => sanitizeCardSnapshot(c, i + 1))
      .filter(Boolean);
    nextCards = cleaned.length > 0 ? cleaned : existing.cards;
  }

  const nextCsvContent =
    patch.csvContent !== undefined
      ? typeof patch.csvContent === 'string' && patch.csvContent.length > 0 && patch.csvContent.length <= MAX_LOCAL_CSV_CHARS
        ? patch.csvContent
        : existing.csvContent
      : existing.csvContent;

  const updated = {
    ...existing,
    displayName: nextDisplayName,
    customDate: nextCustomDate,
    csvContent: nextCsvContent,
    cards: nextCards,
    cardCount: nextCards && nextCards.length > 0 ? nextCards.length : existing.cardCount,
    hasContent: Boolean(nextCsvContent),
    hasCards: Boolean((nextCards && nextCards.length > 0) || nextCsvContent),
    updatedAt: new Date().toISOString(),
  };

  memoryEntries[idx] = updated;
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) {
    syncCsvHistoryToCloud(uid);
  }
  return updated;
}

/**
 * Updates the stored per-card price/EK/sold snapshot of an active CSV history entry
 * as the user edits prices in Bulk Scan or during a Stream Overlay session.
 */
export function updateCsvHistoryEntryCards(userId, entryId, items) {
  if (!entryId || !Array.isArray(items) || items.length === 0) return null;
  const snapshots = buildCardSnapshots(items);
  if (snapshots.length === 0) return null;
  return updateCsvHistoryEntry(userId, entryId, { cards: snapshots });
}

/**
 * Persists already-sanitized card snapshots (e.g. after assigning Kartentyp / EK / Benötigt in the CSV detail dialog)
 * and regenerates the stored stream summary CSV content when applicable so downloads always include the latest values.
 */
export function updateCsvHistoryCardSnapshots(userId, entryId, snapshots, { getVote = null } = {}) {
  if (!entryId || !Array.isArray(snapshots) || snapshots.length === 0) return null;
  const existing = memoryEntries.find((e) => e.id === entryId);
  if (!existing) return null;
  const patch = { cards: snapshots };
  if (existing.actionType === 'stream') {
    const regenerated = buildStreamSummaryCsv(snapshots, getVote);
    if (regenerated) patch.csvContent = regenerated;
  }
  return updateCsvHistoryEntry(userId, entryId, patch);
}

/**
 * Counts how many cards across all stored CSV history entries currently reference each cardTypeId.
 * @returns {Map<string, number>}
 */
export function countCardTypeUsageAcrossHistory(entries = null) {
  const list = Array.isArray(entries) ? entries : memoryEntries;
  const counts = new Map();
  for (const entry of list) {
    const cards = getCardsForCsvHistoryEntry(entry);
    for (const c of cards) {
      if (c && c.cardTypeId) {
        counts.set(c.cardTypeId, (counts.get(c.cardTypeId) || 0) + 1);
      }
    }
  }
  return counts;
}

function escapeSemicolonCsvCell(val) {
  const str = String(val ?? '');
  if (str.includes(';') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatCsvDecimal(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '';
  return Number(val).toFixed(2).replace('.', ',');
}

/**
 * Generates a full UTF-8 BOM semicolon CSV containing every card's stream result:
 * Sold Price, Needed Price (placeholder), Cardmarket Price, EK, Price Source, Status & Rating.
 */
export function buildStreamSummaryCsv(items, getVoteFn = null) {
  const snapshots = Array.isArray(items) && items.length > 0 && items[0]?.idx !== undefined && items[0]?.cmPrice !== undefined
    ? items
    : buildCardSnapshots(items || []);
  if (snapshots.length === 0) return null;

  const headers = [
    '#',
    'Code',
    'Name',
    'Set',
    'Zustand',
    'Sprache',
    'Menge',
    'Verkauft (€)',
    'Benötigt (€)',
    'Kartentyp',
    'Tags',
    'Cardmarket (€)',
    'EK (€)',
    'Preis-Quelle',
    'Status',
    'Bewertung',
    'Notiz',
  ];

  const rows = snapshots.map((card, i) => {
    const rawItem = Array.isArray(items) ? items[i] : null;
    const vote = typeof getVoteFn === 'function' ? getVoteFn(rawItem || card) : null;
    const voteLabel = vote === 'up' ? 'Gut' : vote === 'down' ? 'Schlecht' : '';
    const sourceLabel =
      card.priceSource === 'manual'
        ? 'Manuell'
        : card.priceSource === 'cm'
          ? 'Cardmarket'
          : card.priceSource === 'csv'
            ? 'CSV'
            : '';
    const statusLabel = card.isSold || card.soldPrice !== null ? 'Verkauft' : 'Offen';

    return [
      card.idx,
      card.code || '',
      card.name || '',
      card.set || '',
      card.condition || 'NM',
      card.language || 'EN',
      card.quantity || 1,
      formatCsvDecimal(card.soldPrice),
      formatCsvDecimal(card.neededPrice),
      card.cardTypeName || '',
      Array.isArray(card.tags) ? card.tags.join(', ') : '',
      formatCsvDecimal(card.cmPrice ?? card.price),
      formatCsvDecimal(card.buyInPrice),
      sourceLabel,
      statusLabel,
      voteLabel,
      card.note || '',
    ]
      .map(escapeSemicolonCsvCell)
      .join(';');
  });

  return '\uFEFF' + [headers.map(escapeSemicolonCsvCell).join(';'), ...rows].join('\r\n');
}

/**
 * Saves (or updates) a completed Stream session into CSV History with full CSV file + per-card snapshots
 * (sold price, Cardmarket price, EK, needed price placeholder).
 */
export function saveCompletedStreamToCsvHistory(
  userId,
  { items = [], displayName = '', customDate = '', existingEntryId = null, getVote = null } = {}
) {
  if (!Array.isArray(items) || items.length === 0) return null;

  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const todayIsoDate = `${yyyy}-${mm}-${dd}`;
  const effectiveCustomDate =
    typeof customDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(customDate.trim())
      ? customDate.trim()
      : todayIsoDate;

  const fallbackTitle = `Stream ${dd}.${mm}.${yyyy}`;
  const cleanTitle = String(displayName || '').trim() || fallbackTitle;
  const slug = cleanTitle
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 48) || `stream_${yyyy}${mm}${dd}`;
  const fileName = `${slug}_${yyyy}${mm}${dd}.csv`;

  const cardsSnapshot = buildCardSnapshots(items);
  const csvContent = buildStreamSummaryCsv(items, getVote);

  if (existingEntryId && memoryEntries.some((e) => e.id === existingEntryId)) {
    return updateCsvHistoryEntry(userId, existingEntryId, {
      displayName: cleanTitle,
      customDate: effectiveCustomDate,
      csvContent,
      cards: cardsSnapshot,
    });
  }

  const previewCards = cardsSnapshot.slice(0, 5).map((c) => c.name || c.code).filter(Boolean);
  return recordCsvHistoryEntry(userId, {
    displayName: cleanTitle,
    fileName,
    actionType: 'stream',
    sourceType: 'Stream-Abschluss',
    cardCount: cardsSnapshot.length,
    uploadedAt: null,
    downloadedAt: now.toISOString(),
    customDate: effectiveCustomDate,
    previewCards,
    csvContent,
    cards: cardsSnapshot,
  });
}

export function deleteCsvHistoryEntry(userId, entryId) {
  const uid = userId || cachedUserId;
  const beforeLen = memoryEntries.length;
  memoryEntries = memoryEntries.filter((e) => e.id !== entryId);
  if (memoryEntries.length === beforeLen) return false;

  memoryDeletedIds[entryId] = Date.now();
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) {
    syncCsvHistoryToCloud(uid);
  }
  return true;
}

export function downloadCsvHistoryEntry(entry) {
  if (!entry || !entry.csvContent) return false;
  const blob = new Blob([entry.csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', entry.fileName || `${entry.displayName || 'export'}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function clearCsvHistoryMemory() {
  cachedUserId = null;
  memoryEntries = [];
  memoryDeletedIds = {};
  memoryUpdatedAt = 0;
  parsedCsvCardsCache.clear();
}
