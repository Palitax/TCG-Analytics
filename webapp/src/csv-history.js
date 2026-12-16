import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';

const CSV_HISTORY_CARD_ID = '__CSV_HISTORY__';
const CSV_HISTORY_TCG = 'CsvHistory';
const MAX_LOCAL_ENTRIES = 60;
const MAX_CLOUD_ENTRIES = 45;
const MAX_LOCAL_CSV_CHARS = 350_000;
const MAX_CLOUD_TOTAL_CHARS = 450_000;

let cachedUserId = null;
let memoryEntries = [];
let memoryDeletedIds = {};
let memoryUpdatedAt = 0;
let cloudWriteChain = Promise.resolve();
let cloudWriteSeq = 0;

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

function sanitizeCsvEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!id) return null;

  const fileName = String(raw.fileName || 'export.csv').trim();
  const fallbackDisplay = fileName.replace(/\.csv$/i, '') || fileName;
  const displayName = String(raw.displayName || fallbackDisplay).trim() || fallbackDisplay;
  const actionType = raw.actionType === 'upload' ? 'upload' : 'download';
  const sourceType = String(raw.sourceType || (actionType === 'upload' ? 'Bulk Scan Upload' : 'CSV Export')).trim();
  const cardCount = Number.isFinite(Number(raw.cardCount)) ? Math.max(0, Math.round(Number(raw.cardCount))) : 0;
  const createdAt = raw.createdAt || new Date().toISOString();
  const updatedAt = raw.updatedAt || createdAt;
  const uploadedAt = raw.uploadedAt || null;
  const downloadedAt = raw.downloadedAt || (actionType === 'download' ? createdAt : null);
  const customDate = typeof raw.customDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.customDate.trim())
    ? raw.customDate.trim()
    : '';
  const previewCards = Array.isArray(raw.previewCards)
    ? raw.previewCards.map((c) => String(c || '').trim()).filter(Boolean).slice(0, 6)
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
    hasContent: Boolean(csvContent),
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

function persistLocal(userId) {
  const key = getLocalKey(userId);
  const prunedDeleted = pruneDeletedIds(memoryDeletedIds);
  memoryDeletedIds = prunedDeleted;

  let entriesToStore = sortEntries(memoryEntries).slice(0, MAX_LOCAL_ENTRIES);

  const trySave = (list) => {
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        updatedAt: memoryUpdatedAt,
        entries: list,
        deletedIds: prunedDeleted,
      })
    );
  };

  try {
    trySave(entriesToStore);
  } catch {
    // Quota exceeded: strip csvContent from older entries first while keeping metadata intact
    const trimmed = entriesToStore.map((entry, idx) =>
      idx >= 12 ? { ...entry, csvContent: null, hasContent: false } : entry
    );
    try {
      trySave(trimmed);
      memoryEntries = trimmed;
    } catch {
      const metaOnly = entriesToStore.map((entry) => ({
        ...entry,
        csvContent: null,
        hasContent: false,
      }));
      try {
        trySave(metaOnly);
      } catch {}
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
  let usedCsvChars = 0;
  return sorted.map((entry) => {
    let csvContent = entry.csvContent || null;
    if (csvContent) {
      if (usedCsvChars + csvContent.length <= MAX_CLOUD_TOTAL_CHARS) {
        usedCsvChars += csvContent.length;
      } else {
        csvContent = null;
      }
    }
    return {
      ...entry,
      csvContent,
      hasContent: Boolean(csvContent),
    };
  });
}

export function syncCsvHistoryToCloud(userId) {
  const uid = userId || cachedUserId;
  if (!uid) return Promise.resolve({ ok: false, error: 'Not logged in' });

  const mySeq = ++cloudWriteSeq;
  const payloadObj = {
    version: 1,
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
        // Preserve csvContent if either copy has it
        if (!winner.csvContent && (existing.csvContent || remoteEntry.csvContent)) {
          winner.csvContent = existing.csvContent || remoteEntry.csvContent;
          winner.hasContent = true;
        }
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

  const entry = sanitizeCsvEntry({
    id,
    displayName: entryData.displayName || String(entryData.fileName || 'CSV').replace(/\.csv$/i, ''),
    fileName: entryData.fileName || `export_${Date.now()}.csv`,
    actionType: entryData.actionType === 'upload' ? 'upload' : 'download',
    sourceType: entryData.sourceType || (entryData.actionType === 'upload' ? 'Bulk Scan Upload' : 'CSV Export'),
    cardCount: entryData.cardCount ?? 0,
    uploadedAt: entryData.uploadedAt || (entryData.actionType === 'upload' ? nowIso : null),
    downloadedAt: entryData.downloadedAt || (entryData.actionType === 'download' ? nowIso : null),
    customDate: entryData.customDate || '',
    createdAt: nowIso,
    updatedAt: nowIso,
    previewCards: entryData.previewCards || [],
    csvContent: entryData.csvContent || null,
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

  const updated = {
    ...existing,
    displayName: nextDisplayName,
    customDate: nextCustomDate,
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
}
