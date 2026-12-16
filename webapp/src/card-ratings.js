import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';
import { extractCardCode, parseCardCodeComponents } from './csv-parser.js';
import {
  resolveOverlayNames,
  cleanBaseCardName,
  getEnglishPokemonName,
  translateCardName,
} from './tcg-translations.js';

export const CARD_RATINGS_CARD_ID = '__CARD_RATINGS__';
export const CARD_RATINGS_TCG = 'CardRatings';

let cachedUserId = null;
let memoryRatings = [];
let memoryDeletedIds = {};
let memoryUpdatedAt = 0;
let cloudWriteChain = Promise.resolve();
let cloudWriteSeq = 0;

function getLocalKey(userId) {
  return `tcg_card_ratings_v1_${userId || 'guest'}`;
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

function normalizeNameSlug(str) {
  if (!str || typeof str !== 'string') return '';
  const cleaned = cleanBaseCardName(str) || str;
  return cleaned
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeSetCode(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

function normalizeCardNumber(str) {
  if (str === null || str === undefined) return '';
  const raw = String(str).trim().split('/')[0].trim().toUpperCase();
  if (!raw) return '';
  if (/^\d+$/.test(raw)) {
    return String(parseInt(raw, 10));
  }
  const leadDigits = raw.match(/^0+(\d+[A-Z]*)$/);
  return leadDigits ? leadDigits[1] : raw;
}

function normalizeCmPath(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('/Manual/') || trimmed.includes('/Manual/')) return '';
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return new URL(trimmed).pathname.replace(/\/+$/, '').toLowerCase();
    }
  } catch {}
  return (trimmed.startsWith('/') ? trimmed : `/${trimmed}`).replace(/\/+$/, '').toLowerCase();
}

function compactAlnum(str) {
  return String(str || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

/**
 * Extracts normalized identity & metadata from any card object (Stream Overlay, Bulk Scanner, or stored rating).
 */
export function extractCardRatingDescriptor(card) {
  if (!card || typeof card !== 'object') return null;

  // Already a stored rating entry
  const isStoredEntry =
    typeof card.id === 'string' &&
    (card.vote === 'up' || card.vote === 'down') &&
    (card.nameDe !== undefined || card.nameEn !== undefined);

  const resolved = isStoredEntry
    ? {
        nameDe: card.nameDe || card.rawName || 'Karte',
        nameEn: card.nameEn || '',
        setNameDe: card.setName || '',
        cardCode: card.cardCode || '',
      }
    : resolveOverlayNames(card);

  const rawFullName = String(
    card.rawName || card.detectedName || resolved.nameEn || resolved.nameDe || ''
  ).trim();
  const rawSet = String(
    card.setName ||
      card.rawSet ||
      resolved.setNameDe ||
      card.cardDetails?.set_name ||
      card.cardDetails?.expansion ||
      ''
  ).trim();

  let rawCode = String(
    card.cardCode || resolved.cardCode || card.detectedCode || card.rawCode || ''
  ).trim();
  if (!rawCode && rawFullName) {
    rawCode = extractCardCode(rawFullName) || '';
  }
  if (rawCode.toLowerCase() === 'code k.a.' || rawCode === '—') {
    rawCode = '';
  }

  const parsedComp = parseCardCodeComponents(rawCode, rawFullName, rawSet);

  let setCode = normalizeSetCode(card.setCode || parsedComp?.setCode || '');
  let cardNumber = normalizeCardNumber(
    card.cardNumber || parsedComp?.cardNum || parsedComp?.cardNumPad || ''
  );

  // Fallback setCode extraction from rawCode or rawSet/rawFullName (e.g. "Pikachu S12a" or "S12a")
  if (!setCode && rawCode) {
    const m = rawCode.match(/^([A-Za-z]{1,5}\d{0,3}[A-Za-z]?)\s*[-\s]\s*(\d{1,4})/);
    if (m) {
      setCode = normalizeSetCode(m[1]);
      if (!cardNumber) cardNumber = normalizeCardNumber(m[2]);
    }
  }
  if (!setCode) {
    const setTokenSource = `${rawCode} ${rawSet} ${rawFullName}`;
    const mSet = setTokenSource.match(
      /\b((?:SV|SWSH|SM|XY|BW|DP|OP|ST|EB|PRB|FB|FS|BT|CBB|CS|S|M)[0-9]{1,2}[A-Za-z]?|S12A|SV2A|SV4A|SV8A|SV10|151)\b/i
    );
    if (mSet) {
      setCode = normalizeSetCode(mSet[1]);
    }
  }

  if (!cardNumber && rawCode) {
    const mNum = rawCode.match(/\b(\d{1,4})\s*(?:\/\s*\d{1,4})?\b/);
    if (mNum) {
      cardNumber = normalizeCardNumber(mNum[1]);
    }
  }

  let nameDe = String(resolved.nameDe || '').trim();
  let nameEn = String(resolved.nameEn || '').trim();

  if (!nameEn && nameDe) {
    const enTry = getEnglishPokemonName(nameDe);
    if (enTry && enTry.toLowerCase() !== nameDe.toLowerCase()) {
      nameEn = enTry;
    }
  }
  if (!nameDe && nameEn) {
    nameDe = translateCardName(nameEn, card.tcg || 'Pokemon') || nameEn;
  }
  if (!nameDe) nameDe = rawFullName || rawCode || 'Karte';

  const nameSlugs = Array.from(
    new Set(
      [nameEn, nameDe, rawFullName]
        .map((n) => normalizeNameSlug(n))
        .filter((s) => s && s !== 'karte' && s !== 'sammelkarte' && s !== 'trading-card')
    )
  );
  const primaryNameSlug = nameSlugs[0] || '';

  const cardmarketUrl =
    card.cardmarketUrl ||
    (card.cardDetails?.cardmarket_url &&
    !String(card.cardDetails.cardmarket_url).includes('/Manual/')
      ? card.cardDetails.cardmarket_url
      : '') ||
    '';
  const cmPath = normalizeCmPath(cardmarketUrl);

  const formattedCode =
    rawCode ||
    (setCode && cardNumber
      ? /^(OP|ST|EB|PRB|FB|FS|BT)\d/i.test(setCode)
        ? `${setCode}-${cardNumber.padStart(3, '0')}`
        : `${setCode} ${cardNumber.padStart(3, '0')}`
      : setCode || '');

  // Canonical deduplication key
  let canonicalId = '';
  if (setCode && cardNumber) {
    canonicalId = `CODE::${setCode}::${cardNumber}`;
  } else if (primaryNameSlug && setCode) {
    canonicalId = `NAMESET::${primaryNameSlug}::${setCode}`;
  } else if (primaryNameSlug && cardNumber) {
    canonicalId = `NAMENUM::${primaryNameSlug}::${cardNumber}`;
  } else if (cmPath) {
    canonicalId = `CM::${cmPath}`;
  } else if (formattedCode) {
    canonicalId = `RAWCODE::${compactAlnum(formattedCode)}`;
  } else if (primaryNameSlug) {
    canonicalId = `NAME::${primaryNameSlug}`;
  } else {
    canonicalId = `ITEM::${card.id || Date.now()}`;
  }

  const imageUrl =
    card.imageUrl || card.cardDetails?.image_url || card.image_url || null;

  const tcg = String(card.detectedTcg || card.tcg || 'Pokemon').trim() || 'Pokemon';
  const language = String(card.language || card.rawLanguage || '').trim();
  const condition = String(card.condition || card.rawCondition || '').trim();
  const lastPrice =
    card.lastPrice !== null && card.lastPrice !== undefined && !isNaN(Number(card.lastPrice))
      ? Number(card.lastPrice)
      : null;

  return {
    id: canonicalId,
    nameDe,
    nameEn,
    rawName: rawFullName || nameDe,
    nameSlugs,
    setName: rawSet,
    setCode,
    cardNumber,
    cardCode: formattedCode,
    tcg,
    language,
    condition,
    imageUrl,
    cardmarketUrl: cardmarketUrl || null,
    cmPath,
    lastPrice,
  };
}

function sanitizeRatingEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.vote !== 'up' && raw.vote !== 'down') return null;
  const desc = extractCardRatingDescriptor(raw);
  if (!desc) return null;

  const id = String(raw.id || desc.id).trim() || desc.id;
  const ratedAt = raw.ratedAt || raw.updatedAt || new Date().toISOString();
  const updatedAt = raw.updatedAt || ratedAt;

  return {
    id,
    vote: raw.vote,
    nameDe: String(raw.nameDe || desc.nameDe || 'Karte').trim(),
    nameEn: String(raw.nameEn || desc.nameEn || '').trim(),
    rawName: String(raw.rawName || desc.rawName || '').trim(),
    setName: String(raw.setName || desc.setName || '').trim(),
    setCode: normalizeSetCode(raw.setCode || desc.setCode || ''),
    cardNumber: normalizeCardNumber(raw.cardNumber || desc.cardNumber || ''),
    cardCode: String(raw.cardCode || desc.cardCode || '').trim(),
    tcg: String(raw.tcg || desc.tcg || 'Pokemon').trim(),
    language: String(raw.language || desc.language || '').trim(),
    condition: String(raw.condition || desc.condition || '').trim(),
    imageUrl: raw.imageUrl || desc.imageUrl || null,
    cardmarketUrl: raw.cardmarketUrl || desc.cardmarketUrl || null,
    lastPrice:
      raw.lastPrice !== null && raw.lastPrice !== undefined && !isNaN(Number(raw.lastPrice))
        ? Number(raw.lastPrice)
        : null,
    ratedAt,
    updatedAt,
  };
}

/**
 * Checks whether two card descriptors refer to the same logical card (strict deduplication).
 */
function descriptorsMatch(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;

  // 1. Exact Cardmarket URL path match
  if (a.cmPath && b.cmPath && a.cmPath === b.cmPath) return true;

  // 2. Exact SetCode + CardNumber match (strongest TCG identity)
  if (a.setCode && a.cardNumber && b.setCode && b.cardNumber) {
    if (a.setCode === b.setCode && a.cardNumber === b.cardNumber) return true;
    // If both have explicit different set+num, they are distinct cards
    return false;
  }

  // 3. Name overlap helper
  const sharedName =
    a.nameSlugs.length > 0 &&
    b.nameSlugs.length > 0 &&
    a.nameSlugs.some((slug) => b.nameSlugs.includes(slug));

  // 4. Same Name + same SetCode (e.g. "Pikachu S12a" vs "Pikachu S12a 205/172" when one lacks cardNumber)
  if (sharedName && a.setCode && b.setCode && a.setCode === b.setCode) {
    if (!a.cardNumber || !b.cardNumber || a.cardNumber === b.cardNumber) {
      return true;
    }
    return false;
  }

  // 5. Same Name + same CardNumber (when one side lacks setCode)
  if (sharedName && a.cardNumber && b.cardNumber && a.cardNumber === b.cardNumber) {
    if (!a.setCode || !b.setCode || a.setCode === b.setCode) {
      return true;
    }
    return false;
  }

  // 6. Compact cardCode exact match (only if non-trivial length >= 4 and contains digits)
  const compA = compactAlnum(a.cardCode);
  const compB = compactAlnum(b.cardCode);
  if (compA.length >= 4 && /\d/.test(compA) && compA === compB) {
    return true;
  }

  // 7. Name-only match ONLY when neither card has setCode or cardNumber
  if (
    sharedName &&
    !a.setCode &&
    !b.setCode &&
    !a.cardNumber &&
    !b.cardNumber
  ) {
    return true;
  }

  return false;
}

export function findMatchingRating(card) {
  const targetDesc = extractCardRatingDescriptor(card);
  if (!targetDesc) return null;

  for (const entry of memoryRatings) {
    const entryDesc = extractCardRatingDescriptor(entry);
    if (descriptorsMatch(targetDesc, entryDesc)) {
      return entry;
    }
  }
  return null;
}

export function getCardVote(card) {
  const match = findMatchingRating(card);
  return match ? match.vote : null;
}

export function getAllCardRatings() {
  return [...memoryRatings];
}

export function getRatingsByVote(vote) {
  return memoryRatings.filter((r) => r.vote === vote);
}

function sortRatings(list) {
  return [...list].sort((a, b) => {
    const tA = Date.parse(a.updatedAt || a.ratedAt || '') || 0;
    const tB = Date.parse(b.updatedAt || b.ratedAt || '') || 0;
    return tB - tA;
  });
}

function deduplicateRatingsList(list) {
  const sorted = sortRatings(list);
  const deduped = [];
  for (const item of sorted) {
    const itemDesc = extractCardRatingDescriptor(item);
    const existingIdx = deduped.findIndex((other) =>
      descriptorsMatch(itemDesc, extractCardRatingDescriptor(other))
    );
    if (existingIdx === -1) {
      deduped.push(item);
    } else {
      // Keep newer entry (already first due to sort), backfill missing metadata from older duplicate
      const newer = deduped[existingIdx];
      deduped[existingIdx] = {
        ...newer,
        nameEn: newer.nameEn || item.nameEn,
        setName: newer.setName || item.setName,
        setCode: newer.setCode || item.setCode,
        cardNumber: newer.cardNumber || item.cardNumber,
        cardCode: newer.cardCode || item.cardCode,
        imageUrl: newer.imageUrl || item.imageUrl,
        cardmarketUrl: newer.cardmarketUrl || item.cardmarketUrl,
        lastPrice: newer.lastPrice ?? item.lastPrice,
      };
    }
  }
  return deduped;
}

function pruneDeletedIds(deletedMap) {
  const cutoff = Date.now() - 180 * 24 * 60 * 60 * 1000;
  const next = {};
  for (const [id, ts] of Object.entries(deletedMap || {})) {
    if (Number(ts) > cutoff) {
      next[id] = Number(ts);
    }
  }
  return next;
}

function persistLocal(userId) {
  const key = getLocalKey(userId);
  memoryDeletedIds = pruneDeletedIds(memoryDeletedIds);
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        updatedAt: memoryUpdatedAt,
        items: memoryRatings,
        deletedIds: memoryDeletedIds,
      })
    );
  } catch {}
}

export function loadLocalCardRatings(userId) {
  cachedUserId = userId || cachedUserId || null;
  try {
    const raw = localStorage.getItem(getLocalKey(userId));
    if (!raw) {
      memoryRatings = [];
      memoryDeletedIds = {};
      memoryUpdatedAt = 0;
      return [];
    }
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.items)
      ? parsed.items.map(sanitizeRatingEntry).filter(Boolean)
      : [];
    memoryRatings = deduplicateRatingsList(list);
    memoryDeletedIds =
      parsed?.deletedIds && typeof parsed.deletedIds === 'object' ? parsed.deletedIds : {};
    memoryUpdatedAt = Number(parsed?.updatedAt) || 0;
    return [...memoryRatings];
  } catch {
    return [...memoryRatings];
  }
}

export function syncCardRatingsToCloud(userId) {
  const uid = userId || cachedUserId;
  if (!uid) return Promise.resolve({ ok: false, error: 'Not logged in' });

  const mySeq = ++cloudWriteSeq;
  const payloadObj = {
    version: 1,
    updatedAt: memoryUpdatedAt || Date.now(),
    items: memoryRatings,
    deletedIds: pruneDeletedIds(memoryDeletedIds),
  };
  const payloadStr = JSON.stringify(payloadObj);
  const createdAtIso = new Date(payloadObj.updatedAt).toISOString();

  const runWrite = async () => {
    try {
      if (mySeq < cloudWriteSeq) return { ok: true, skipped: true };

      const encUserId = encodeURIComponent(uid);
      const encCardId = encodeURIComponent(CARD_RATINGS_CARD_ID);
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
              tcg: CARD_RATINGS_TCG,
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
              card_id: CARD_RATINGS_CARD_ID,
              tcg: CARD_RATINGS_TCG,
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
      console.warn('[Card Ratings] Cloud sync failed:', err);
      return { ok: false, error: err?.message || String(err) };
    }
  };

  const resultPromise = cloudWriteChain.then(runWrite, runWrite);
  cloudWriteChain = resultPromise.then(() => {}, () => {});
  return resultPromise;
}

export async function pullCardRatingsFromCloud(userId) {
  const uid = userId || cachedUserId;
  if (!uid) return [...memoryRatings];
  cachedUserId = uid;

  if (memoryRatings.length === 0) {
    loadLocalCardRatings(uid);
  }

  try {
    const encUserId = encodeURIComponent(uid);
    const encCardId = encodeURIComponent(CARD_RATINGS_CARD_ID);
    const url = `${SUPABASE_URL}/rest/v1/marked_cards?select=id,comment,created_at&user_id=eq.${encUserId}&card_id=eq.${encCardId}&order=created_at.desc&limit=1`;
    const resp = await restFetch(url);
    if (!resp || !resp.ok) return [...memoryRatings];

    const rows = await resp.json();
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0]?.comment) {
      if (memoryRatings.length > 0) {
        syncCardRatingsToCloud(uid);
      }
      return [...memoryRatings];
    }

    const parsed = JSON.parse(rows[0].comment);
    const remoteItems = Array.isArray(parsed?.items)
      ? parsed.items.map(sanitizeRatingEntry).filter(Boolean)
      : [];
    const remoteDeleted =
      parsed?.deletedIds && typeof parsed.deletedIds === 'object' ? parsed.deletedIds : {};

    const mergedDeleted = { ...memoryDeletedIds };
    for (const [id, ts] of Object.entries(remoteDeleted)) {
      mergedDeleted[id] = Math.max(Number(mergedDeleted[id]) || 0, Number(ts) || 0);
    }

    const byId = new Map();
    for (const localItem of memoryRatings) {
      byId.set(localItem.id, localItem);
    }
    for (const remoteItem of remoteItems) {
      const existing = byId.get(remoteItem.id);
      if (!existing) {
        byId.set(remoteItem.id, remoteItem);
      } else {
        const localUpd = Date.parse(existing.updatedAt || existing.ratedAt || '') || 0;
        const remoteUpd = Date.parse(remoteItem.updatedAt || remoteItem.ratedAt || '') || 0;
        byId.set(remoteItem.id, remoteUpd > localUpd ? remoteItem : existing);
      }
    }

    const active = [];
    for (const [id, item] of byId.entries()) {
      const delTs = Number(mergedDeleted[id]) || 0;
      const itemTs = Date.parse(item.updatedAt || item.ratedAt || '') || 0;
      if (delTs > 0 && delTs >= itemTs) continue;
      active.push(item);
    }

    memoryDeletedIds = pruneDeletedIds(mergedDeleted);
    memoryRatings = deduplicateRatingsList(active);
    memoryUpdatedAt = Math.max(memoryUpdatedAt, Number(parsed?.updatedAt) || 0);
    persistLocal(uid);
    return [...memoryRatings];
  } catch (err) {
    console.warn('[Card Ratings] Cloud pull warning:', err);
    return [...memoryRatings];
  }
}

/**
 * Sets or toggles a card's vote ('up' | 'down' | null).
 * Deduplicates strictly by Set+Number / Name+Set / Cardmarket URL before inserting.
 * Returns { action: 'added' | 'updated' | 'removed' | 'unchanged', vote: 'up' | 'down' | null, entry: object | null }
 */
export function setCardVote(userId, card, vote, { toggleSame = true } = {}) {
  const uid = userId || cachedUserId;
  if (uid && uid !== cachedUserId) {
    loadLocalCardRatings(uid);
  }

  const desc = extractCardRatingDescriptor(card);
  if (!desc) return { action: 'unchanged', vote: null, entry: null };

  const existingIdx = memoryRatings.findIndex((entry) =>
    descriptorsMatch(desc, extractCardRatingDescriptor(entry))
  );
  const nowIso = new Date().toISOString();

  // Clear / toggle off
  if (
    vote === null ||
    (toggleSame && existingIdx !== -1 && memoryRatings[existingIdx].vote === vote)
  ) {
    if (existingIdx === -1) {
      return { action: 'unchanged', vote: null, entry: null };
    }
    const removed = memoryRatings[existingIdx];
    memoryRatings.splice(existingIdx, 1);
    memoryDeletedIds[removed.id] = Date.now();
    memoryUpdatedAt = Date.now();
    persistLocal(uid);
    if (uid) syncCardRatingsToCloud(uid);
    return { action: 'removed', vote: null, entry: removed };
  }

  if (vote !== 'up' && vote !== 'down') {
    return { action: 'unchanged', vote: null, entry: null };
  }

  if (existingIdx !== -1) {
    const existing = memoryRatings[existingIdx];
    const prevVote = existing.vote;
    // Prefer a more specific canonical id if the new card has setCode + cardNumber and old didn't
    const betterId =
      desc.setCode && desc.cardNumber && !existing.id.startsWith('CODE::')
        ? desc.id
        : existing.id;

    if (betterId !== existing.id) {
      memoryDeletedIds[existing.id] = Date.now();
    }
    delete memoryDeletedIds[betterId];

    const updated = {
      ...existing,
      id: betterId,
      vote,
      nameDe: desc.nameDe || existing.nameDe,
      nameEn: desc.nameEn || existing.nameEn,
      rawName: desc.rawName || existing.rawName,
      setName: desc.setName || existing.setName,
      setCode: desc.setCode || existing.setCode,
      cardNumber: desc.cardNumber || existing.cardNumber,
      cardCode: desc.cardCode || existing.cardCode,
      tcg: desc.tcg || existing.tcg,
      language: desc.language || existing.language,
      condition: desc.condition || existing.condition,
      imageUrl: desc.imageUrl || existing.imageUrl,
      cardmarketUrl: desc.cardmarketUrl || existing.cardmarketUrl,
      lastPrice: desc.lastPrice ?? existing.lastPrice,
      updatedAt: nowIso,
    };

    memoryRatings[existingIdx] = updated;
    memoryRatings = deduplicateRatingsList(memoryRatings);
    memoryUpdatedAt = Date.now();
    persistLocal(uid);
    if (uid) syncCardRatingsToCloud(uid);
    return {
      action: prevVote === vote ? 'unchanged' : 'updated',
      vote,
      entry: updated,
    };
  }

  delete memoryDeletedIds[desc.id];
  const created = sanitizeRatingEntry({
    ...desc,
    vote,
    ratedAt: nowIso,
    updatedAt: nowIso,
  });

  if (!created) return { action: 'unchanged', vote: null, entry: null };

  memoryRatings = deduplicateRatingsList([created, ...memoryRatings]);
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) syncCardRatingsToCloud(uid);
  return { action: 'added', vote, entry: created };
}

export function removeCardRatingById(userId, ratingId) {
  const uid = userId || cachedUserId;
  const idx = memoryRatings.findIndex((r) => r.id === ratingId);
  if (idx === -1) return false;

  memoryRatings.splice(idx, 1);
  memoryDeletedIds[ratingId] = Date.now();
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) syncCardRatingsToCloud(uid);
  return true;
}

export function clearCardRatingsMemory() {
  cachedUserId = null;
  memoryRatings = [];
  memoryDeletedIds = {};
  memoryUpdatedAt = 0;
}
