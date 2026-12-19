import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';
import { parseLocalizedNumber } from './whatnot-calculator.js';

export const CARD_TYPES_CARD_ID = '__CARD_TYPES__';
export const CARD_TYPES_TCG = 'CardTypes';

let cachedUserId = null;
let memoryTypes = [];
let memoryDeletedIds = {};
let memoryUpdatedAt = 0;
let cloudWriteChain = Promise.resolve();
let cloudWriteSeq = 0;

function getLocalKey(userId) {
  return `tcg_card_types_v1_${userId || 'guest'}`;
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

function sanitizeCardType(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().slice(0, 64);
  const name = String(raw.name || '').trim().slice(0, 80);
  const ekParsed = parseLocalizedNumber(raw.ekNet ?? raw.ek ?? raw.buyInPrice);
  if (!id || !name || ekParsed === null || !Number.isFinite(ekParsed) || ekParsed <= 0) {
    return null;
  }
  const ekNet = Math.round(ekParsed * 100) / 100;
  const createdAt = raw.createdAt || raw.updatedAt || new Date().toISOString();
  const updatedAt = raw.updatedAt || createdAt;
  return { id, name, ekNet, createdAt, updatedAt };
}

function sortCardTypes(list) {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, 'de', { sensitivity: 'base', numeric: true }));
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

function persistLocal(userId) {
  const key = getLocalKey(userId);
  memoryDeletedIds = pruneDeletedIds(memoryDeletedIds);
  const payload = {
    version: 1,
    updatedAt: memoryUpdatedAt || Date.now(),
    types: sortCardTypes(memoryTypes),
    deletedIds: memoryDeletedIds,
  };
  try {
    localStorage.setItem(key, JSON.stringify(payload));
  } catch (err) {
    console.warn('[CardTypes] localStorage write failed:', err);
  }
}

export function loadLocalCardTypes(userId) {
  const uid = userId || cachedUserId || 'guest';
  cachedUserId = userId || cachedUserId;
  try {
    const raw = localStorage.getItem(getLocalKey(uid));
    if (!raw) {
      memoryTypes = [];
      memoryDeletedIds = {};
      memoryUpdatedAt = 0;
      return [];
    }
    const parsed = JSON.parse(raw);
    memoryTypes = sortCardTypes(
      (Array.isArray(parsed?.types) ? parsed.types : [])
        .map(sanitizeCardType)
        .filter(Boolean)
    );
    memoryDeletedIds = pruneDeletedIds(parsed?.deletedIds || {});
    memoryUpdatedAt = Number(parsed?.updatedAt) || 0;
    return [...memoryTypes];
  } catch (err) {
    console.warn('[CardTypes] localStorage read failed:', err);
    return [...memoryTypes];
  }
}

export function getCardTypes() {
  return sortCardTypes(memoryTypes);
}

export function getCardTypeById(id) {
  if (!id) return null;
  return memoryTypes.find((t) => t.id === id) || null;
}

export function findCardTypeByName(name, excludeId = null) {
  const norm = String(name || '').trim().toLowerCase();
  if (!norm) return null;
  return (
    memoryTypes.find(
      (t) => t.id !== excludeId && t.name.trim().toLowerCase() === norm
    ) || null
  );
}

export function syncCardTypesToCloud(userId) {
  const uid = userId || cachedUserId;
  if (!uid) return Promise.resolve({ ok: false, error: 'Not logged in' });

  const mySeq = ++cloudWriteSeq;
  const payloadObj = {
    version: 1,
    updatedAt: memoryUpdatedAt || Date.now(),
    types: sortCardTypes(memoryTypes),
    deletedIds: pruneDeletedIds(memoryDeletedIds),
  };
  const payloadStr = JSON.stringify(payloadObj);
  const createdAtIso = new Date(payloadObj.updatedAt).toISOString();

  const runWrite = async () => {
    try {
      if (mySeq < cloudWriteSeq) return { ok: true, skipped: true };

      const encUserId = encodeURIComponent(uid);
      const encCardId = encodeURIComponent(CARD_TYPES_CARD_ID);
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
              tcg: CARD_TYPES_TCG,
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
              card_id: CARD_TYPES_CARD_ID,
              tcg: CARD_TYPES_TCG,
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
      console.warn('[CardTypes] Cloud sync failed:', err);
      return { ok: false, error: err?.message || String(err) };
    }
  };

  const resultPromise = cloudWriteChain.then(runWrite, runWrite);
  cloudWriteChain = resultPromise.then(() => {}, () => {});
  return resultPromise;
}

export async function pullCardTypesFromCloud(userId) {
  const uid = userId || cachedUserId;
  if (!uid) return getCardTypes();
  cachedUserId = uid;

  if (memoryTypes.length === 0) {
    loadLocalCardTypes(uid);
  }

  try {
    const encUserId = encodeURIComponent(uid);
    const encCardId = encodeURIComponent(CARD_TYPES_CARD_ID);
    const url = `${SUPABASE_URL}/rest/v1/marked_cards?select=id,comment,created_at&user_id=eq.${encUserId}&card_id=eq.${encCardId}&order=created_at.desc&limit=1`;
    const resp = await restFetch(url);
    if (!resp || !resp.ok) return getCardTypes();
    const rows = await resp.json();
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0]?.comment) {
      if (memoryTypes.length > 0) {
        syncCardTypesToCloud(uid);
      }
      return getCardTypes();
    }

    const parsed = JSON.parse(rows[0].comment);
    const remoteTypes = Array.isArray(parsed?.types)
      ? parsed.types.map(sanitizeCardType).filter(Boolean)
      : [];
    const remoteDeleted =
      parsed?.deletedIds && typeof parsed.deletedIds === 'object' ? parsed.deletedIds : {};

    const mergedDeleted = { ...memoryDeletedIds };
    for (const [id, ts] of Object.entries(remoteDeleted)) {
      mergedDeleted[id] = Math.max(Number(mergedDeleted[id]) || 0, Number(ts) || 0);
    }

    const byId = new Map();
    for (const localItem of memoryTypes) {
      byId.set(localItem.id, localItem);
    }
    for (const remoteItem of remoteTypes) {
      const existing = byId.get(remoteItem.id);
      if (!existing) {
        byId.set(remoteItem.id, remoteItem);
      } else {
        const localTs = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
        const remoteTs = Date.parse(remoteItem.updatedAt || remoteItem.createdAt || '') || 0;
        byId.set(remoteItem.id, remoteTs > localTs ? remoteItem : existing);
      }
    }

    const merged = [];
    for (const item of byId.values()) {
      const delTs = Number(mergedDeleted[item.id]) || 0;
      const itemTs = Date.parse(item.updatedAt || item.createdAt || '') || 0;
      if (delTs > 0 && delTs >= itemTs) continue;
      merged.push(item);
    }

    memoryTypes = sortCardTypes(merged);
    memoryDeletedIds = pruneDeletedIds(mergedDeleted);
    memoryUpdatedAt = Math.max(memoryUpdatedAt, Number(parsed?.updatedAt) || Date.now());
    persistLocal(uid);
    return getCardTypes();
  } catch (err) {
    console.warn('[CardTypes] Cloud pull failed:', err);
    return getCardTypes();
  }
}

export function addCardType(userId, { name, ekNet } = {}) {
  const uid = userId || cachedUserId;
  if (uid && memoryTypes.length === 0) {
    loadLocalCardTypes(uid);
  }

  const cleanName = String(name || '').trim().slice(0, 80);
  if (!cleanName) {
    return { ok: false, field: 'name', error: 'Bitte gib einen Kartentyp ein (z. B. AR, RR 1500 Yen).' };
  }
  if (findCardTypeByName(cleanName)) {
    return { ok: false, field: 'name', error: `„${cleanName}“ existiert bereits.` };
  }

  const parsedEk = parseLocalizedNumber(ekNet);
  if (parsedEk === null || !Number.isFinite(parsedEk) || parsedEk <= 0) {
    return { ok: false, field: 'ek', error: 'Bitte gib einen gültigen EK netto größer als 0,00 € ein.' };
  }

  const nowIso = new Date().toISOString();
  const entry = {
    id: `ct_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: cleanName,
    ekNet: Math.round(parsedEk * 100) / 100,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  memoryTypes = sortCardTypes([...memoryTypes, entry]);
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) syncCardTypesToCloud(uid);

  return { ok: true, entry };
}

export function updateCardType(userId, id, { name, ekNet } = {}) {
  const uid = userId || cachedUserId;
  if (uid && memoryTypes.length === 0) {
    loadLocalCardTypes(uid);
  }

  const idx = memoryTypes.findIndex((t) => t.id === id);
  if (idx === -1) {
    return { ok: false, field: 'name', error: 'Kartentyp nicht gefunden.' };
  }

  const cleanName = String(name ?? memoryTypes[idx].name).trim().slice(0, 80);
  if (!cleanName) {
    return { ok: false, field: 'name', error: 'Kartentyp darf nicht leer sein.' };
  }
  if (findCardTypeByName(cleanName, id)) {
    return { ok: false, field: 'name', error: `„${cleanName}“ existiert bereits.` };
  }

  const parsedEk = parseLocalizedNumber(ekNet ?? memoryTypes[idx].ekNet);
  if (parsedEk === null || !Number.isFinite(parsedEk) || parsedEk <= 0) {
    return { ok: false, field: 'ek', error: 'EK netto muss größer als 0,00 € sein.' };
  }

  const updated = {
    ...memoryTypes[idx],
    name: cleanName,
    ekNet: Math.round(parsedEk * 100) / 100,
    updatedAt: new Date().toISOString(),
  };

  memoryTypes = sortCardTypes([
    ...memoryTypes.slice(0, idx),
    updated,
    ...memoryTypes.slice(idx + 1),
  ]);
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) syncCardTypesToCloud(uid);

  return { ok: true, entry: updated };
}

export function deleteCardType(userId, id) {
  const uid = userId || cachedUserId;
  if (uid && memoryTypes.length === 0) {
    loadLocalCardTypes(uid);
  }

  const existing = memoryTypes.find((t) => t.id === id);
  if (!existing) return { ok: false };

  memoryTypes = memoryTypes.filter((t) => t.id !== id);
  memoryDeletedIds[id] = Date.now();
  memoryUpdatedAt = Date.now();
  persistLocal(uid);
  if (uid) syncCardTypesToCloud(uid);

  return { ok: true, removed: existing };
}

export function clearCardTypesMemory() {
  cachedUserId = null;
  memoryTypes = [];
  memoryDeletedIds = {};
  memoryUpdatedAt = 0;
}
