import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase.js';
import { animate } from 'motion';
import { Chart, registerables } from 'chart.js';
import { BulkScanner, computePriceDelta, formatTimestamp, formatRelativeDate } from './bulk-scanner.js';
import { SetBuilder, calculateMaxPossibleSets, getCardIdentityKey } from './set-builder.js';
import { StreamOverlay } from './stream-overlay.js';
import { extractCardCode, parseCardCodeComponents } from './csv-parser.js';
import { formatCardMeta, translateCardName, translateSetName, classifyProductFromId } from './tcg-translations.js';
import { fetchTCGPlayerPrice, getTCGPlayerSearchUrl } from './tcgplayer-service.js';
import { batchEnrichItemsWithTcgGo } from './tcggo-service.js';
import { saveManualPrice, removeManualPrice, fetchRemoteManualPricesIndex } from './manual-prices.js';
import {
  searchCardmarketGuide,
  fetchCardmarketGuideHistory,
} from './cardmarket-guide-service.js';
import {
  loadLocalCsvHistory,
  getCsvHistoryEntries,
  pullCsvHistoryFromCloud,
  recordCsvHistoryEntry,
  updateCsvHistoryEntry,
  updateCsvHistoryEntryCards,
  updateCsvHistoryCardSnapshots,
  countCardTypeUsageAcrossHistory,
  saveCompletedStreamToCsvHistory,
  deleteCsvHistoryEntry,
  downloadCsvHistoryEntry,
  clearCsvHistoryMemory,
  getCardsForCsvHistoryEntry,
  getCardHistoryAcrossEntries,
  buildAllCardHistoryIndex,
  normalizeCardHistoryKey,
  getCsvEntryEffectiveIsoDate,
} from './csv-history.js';
import {
  loadLocalCardRatings,
  getAllCardRatings,
  getRatingsByVote,
  getCardVote,
  setCardVote,
  removeCardRatingById,
  pullCardRatingsFromCloud,
  clearCardRatingsMemory,
} from './card-ratings.js';
import {
  CARD_TYPES_CARD_ID,
  CARD_TYPES_TCG,
  loadLocalCardTypes,
  getCardTypes,
  getCardTypeById,
  addCardType,
  updateCardType,
  deleteCardType,
  pullCardTypesFromCloud,
  clearCardTypesMemory,
} from './card-types.js';
import {
  getEffectiveCardTags,
  sanitizeCardTagsList,
  renderCardTagPillsHtml,
} from './card-tags.js';
import {
  loadWhatnotSettings,
  calculateCardTypeBreakEven,
  evaluateSoldAgainstBreakEven,
  getTaxModeShortLabel,
  formatPercent,
  DEFAULT_INBOUND_SHIPPING_PCT,
} from './whatnot-calculator.js';
Chart.register(...registerables);

// WebKit / motion animation safety wrapper
function safeAnimate(element, keyframes, options) {
  if (!element) return;
  try {
    if (typeof animate === 'function') {
      const anim = animate(element, keyframes, options);
      if (anim && typeof anim.catch === 'function') {
        anim.catch(() => {});
      }
      return anim;
    }
  } catch (e) {
    console.warn('Animation skipped:', e);
  }
}

// Global state variables
let currentUser = null;
let currentView = 'loading'; // 'loading', 'login', 'dashboard', 'detail'
let activeDashboardTab = 'watchlist'; // 'watchlist', 'collection', 'analytics', 'bulk-scan', 'csv-history', 'ratings', or 'stream-overlay'
let lastOriginScreen = 'watchlist';
let lastUploadedCsvMeta = null; // { fileName, uploadedAt }
let pendingBulkCsvImport = null; // { csvText, fileName, uploadedAt }
let activeRatingsSubTab = 'up'; // 'up' | 'down'
let csvHistoryFilter = 'all'; // 'all' | 'download' | 'upload'
let csvHistoryViewMode = 'csvs'; // 'csvs' | 'cards'
let csvHistorySearch = '';
let ratingsSearchQuery = '';
let editingCsvHistoryId = null;
let activeBulkHistoryEntryId = null;
let lastExportedHistoryEntryId = null;
let activeStreamHistoryEntryId = null;
let csvHistoryCardsSyncTimer = null;

function scheduleSyncCsvHistoryCards(entryId, items) {
  if (!entryId || !Array.isArray(items) || items.length === 0) return;
  if (csvHistoryCardsSyncTimer) {
    clearTimeout(csvHistoryCardsSyncTimer);
  }
  const snapshotCopy = [...items];
  csvHistoryCardsSyncTimer = setTimeout(() => {
    csvHistoryCardsSyncTimer = null;
    updateCsvHistoryEntryCards(currentUser?.id, entryId, snapshotCopy);
  }, 650);
}

function isInternalMarkedRecord(item) {
  if (!item) return true;
  if (
    item.card_id === '__STREAM_QUEUE__' ||
    item.card_id === '__CSV_HISTORY__' ||
    item.card_id === '__CARD_RATINGS__' ||
    item.card_id === CARD_TYPES_CARD_ID ||
    item.tcg === 'StreamQueue' ||
    item.tcg === 'CsvHistory' ||
    item.tcg === 'CardRatings' ||
    item.tcg === CARD_TYPES_TCG
  ) {
    return true;
  }
  if (item.card_id && item.card_id.startsWith('STREAM_')) {
    return true;
  }
  return false;
}
let activeStreamQueue = [];
let activeStreamIndex = 0;
let activeStreamUpdatedAt = 0;
let activeStreamRevisionId = null;
let activeStreamCloudCreatedAt = null;
const STREAM_CLIENT_ID = `client_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
let streamOverlayInstance = null;
let bulkScannerInstance = new BulkScanner();
let setBuilderInstance = new SetBuilder();
let bulkScanPriceFilter = 'all'; // 'all' | 'no-cm-price' | 'has-cm-price'
let bulkDeltaDisplayMode = 'percent'; // 'percent' | 'eur'
try {
  const savedDeltaMode = localStorage.getItem('bulk_delta_display_mode');
  if (savedDeltaMode === 'eur' || savedDeltaMode === 'percent') {
    bulkDeltaDisplayMode = savedDeltaMode;
  }
} catch (err) {}
const bulkPendingCmRefreshMap = new Map(); // itemId -> { item, openedAt, cardCode }
const bulkRefreshingIds = new Set(); // itemIds currently refreshing on focus return
const bulkRecentlyRefreshedIds = new Set(); // itemIds recently updated via auto-refresh
const bulkReceivedCmScanByItemId = new Map(); // itemId -> scanEvent from extension
let latestExternalCmScanEvent = null;
let lastProcessedExternalCmTs = 0;
let isBulkExternalAutoRefreshing = false;
let activeBulkScanRefreshRenderer = null;
let activeBulkScanStatusUpdater = null;
let streamPendingCmRefreshItem = null; // { item, openedAt, cardCode }

function hasBulkCardmarketPrice(item) {
  return Boolean(item && item.lastPrice !== null && item.lastPrice !== undefined && !isNaN(Number(item.lastPrice)));
}

function formatBulkEuro(value) {
  const num = Number(value);
  if (!isFinite(num)) return '0,00 €';
  return `${num.toFixed(2).replace('.', ',')} €`;
}

function formatBulkDeltaPercent(diffPercent, direction) {
  if (direction === 'unchanged') return '0,0 %';
  if (diffPercent === null || diffPercent === undefined || !Number.isFinite(Number(diffPercent))) {
    return null;
  }
  const abs = Math.abs(Number(diffPercent));
  const sign = direction === 'up' ? '+' : '-';
  const formatted =
    abs < 0.1
      ? abs.toFixed(2)
      : abs >= 100
        ? Math.round(abs).toString()
        : abs.toFixed(1);
  return `${sign}${formatted.replace('.', ',')} %`;
}

function formatBulkDeltaEuro(diffEur, direction) {
  if (direction === 'unchanged') return '0,00 €';
  const abs = Math.abs(Number(diffEur));
  if (!Number.isFinite(abs)) return '0,00 €';
  const sign = direction === 'up' ? '+' : '-';
  return `${sign}${abs.toFixed(2).replace('.', ',')} €`;
}

function formatBulkRelativeGerman(relativeStr, dateStr) {
  if (!relativeStr && !dateStr) return '';
  if (relativeStr === 'Today') return 'heute';
  if (relativeStr === '1 day ago') return 'vor 1 Tag';
  const daysMatch = typeof relativeStr === 'string' && relativeStr.match(/^(\d+)\s+days\s+ago$/i);
  if (daysMatch) return `vor ${daysMatch[1]} Tagen`;
  return relativeStr || dateStr || '';
}

function getBulkDeltaPresentation(item, mode = bulkDeltaDisplayMode) {
  const delta = item?.priceDelta;
  if (!delta || item.isManualPrice || !hasBulkCardmarketPrice(item)) return null;

  const pctText = formatBulkDeltaPercent(delta.diffPercent, delta.direction);
  const eurText = formatBulkDeltaEuro(delta.diffEur, delta.direction);
  const useEur = mode === 'eur' || pctText === null;
  const displayText = useEur ? eurText : pctText;
  const dirClass =
    delta.direction === 'up'
      ? 'is-up'
      : delta.direction === 'down'
        ? 'is-down'
        : 'is-flat';

  const prevAgeLabel = formatBulkRelativeGerman(delta.previousRelative, delta.previousDate);
  const dateOnly = typeof delta.previousDate === 'string' ? delta.previousDate.split(' ')[0] : '';
  const ageDetail =
    dateOnly && prevAgeLabel && dateOnly !== prevAgeLabel
      ? `${dateOnly} · ${prevAgeLabel}`
      : (prevAgeLabel || dateOnly);
  const prevAgeSuffix = ageDetail ? ` (${ageDetail})` : '';
  const prevFormatted = formatBulkEuro(delta.previousPrice);
  const currFormatted = formatBulkEuro(delta.currentPrice);
  const toggleHint = useEur ? 'Klick für Anzeige in %' : 'Klick für Anzeige in €';
  const isFallbackEstimate = delta.source === 'tcggo_fallback' || delta.source === 's3_fallback';

  let tooltip = '';
  let ariaLabel = '';
  if (delta.direction === 'unchanged') {
    if (isFallbackEstimate) {
      tooltip = `Preis unverändert: ${currFormatted} vs. ${prevFormatted}${prevAgeSuffix} • ${toggleHint}`;
      ariaLabel = `${displayText} – Preis unverändert gegenüber ${prevFormatted}. ${toggleHint}`;
    } else {
      tooltip = `Preis unverändert seit erstem Scan: ${currFormatted} (${prevFormatted}${prevAgeSuffix}) • ${toggleHint}`;
      ariaLabel = `${displayText} – Preis unverändert seit erstem Scan (${prevFormatted}). ${toggleHint}`;
    }
  } else {
    const dirWord = delta.direction === 'up' ? 'gestiegen' : 'gesunken';
    const pairSummary = pctText ? `${eurText} / ${pctText}` : eurText;
    if (isFallbackEstimate) {
      tooltip = `Vorher: ${prevFormatted}${prevAgeSuffix} → Jetzt: ${currFormatted} (${pairSummary}) • ${toggleHint}`;
      ariaLabel = `${displayText} – Preis ${dirWord} von ${prevFormatted} auf ${currFormatted}. ${toggleHint}`;
    } else {
      tooltip = `Erster Scan: ${prevFormatted}${prevAgeSuffix} → Jetzt: ${currFormatted} (${pairSummary}) • ${toggleHint}`;
      ariaLabel = `${displayText} – Preis ${dirWord} seit erstem Scan (${prevFormatted} auf ${currFormatted}). ${toggleHint}`;
    }
  }

  let iconSvg = '';
  if (delta.direction === 'up') {
    iconSvg = `<svg class="bulk-delta-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m6 11 6-6 6 6"/></svg>`;
  } else if (delta.direction === 'down') {
    iconSvg = `<svg class="bulk-delta-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m18 13-6 6-6-6"/></svg>`;
  } else {
    iconSvg = `<svg class="bulk-delta-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9.5h14"/><path d="M5 14.5h14"/></svg>`;
  }

  return {
    displayText,
    pctText,
    eurText,
    useEur,
    dirClass,
    tooltip,
    ariaLabel,
    iconSvg,
    direction: delta.direction,
  };
}

function buildBulkPriceDeltaButtonHtml(item, isFresh = false) {
  const pres = getBulkDeltaPresentation(item, bulkDeltaDisplayMode);
  if (!pres) return '';
  const safeTooltip = pres.tooltip.replace(/"/g, '&quot;');
  const safeAria = pres.ariaLabel.replace(/"/g, '&quot;');
  return `
    <button
      type="button"
      class="bulk-price-delta-btn ${pres.dirClass}${isFresh ? ' is-fresh' : ''}"
      data-delta-item-id="${item.id}"
      aria-pressed="${pres.useEur ? 'true' : 'false'}"
      aria-label="${safeAria}"
      title="${safeTooltip}"
    >
      ${pres.iconSvg}
      <span class="bulk-delta-value">${pres.displayText}</span>
    </button>
  `;
}

function calculateBulkPipelineStats(items = []) {
  let totalValue = 0;
  let totalUnits = 0;
  let pricedCount = 0;
  let pricedUnits = 0;
  let missingCount = 0;

  items.forEach((item) => {
    const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
    totalUnits += qty;
    if (hasBulkCardmarketPrice(item)) {
      totalValue += Number(item.lastPrice) * qty;
      pricedCount += 1;
      pricedUnits += qty;
    } else {
      missingCount += 1;
    }
  });

  const totalCards = items.length;
  const avgPriced = pricedUnits > 0 ? totalValue / pricedUnits : 0;
  const avgOverall = totalUnits > 0 ? totalValue / totalUnits : 0;
  const coveragePct = totalCards > 0 ? Math.round((pricedCount / totalCards) * 100) : 0;

  return {
    totalCards,
    totalUnits,
    totalValue,
    pricedCount,
    missingCount,
    avgPriced,
    avgOverall,
    coveragePct
  };
}

function normalizeBulkCodeToken(code) {
  return String(code || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function doesCmEventMatchBulkItem(scanEvent, item) {
  if (!scanEvent || !item) return false;
  if (scanEvent.bulkItemId && item.id && scanEvent.bulkItemId === item.id) return true;
  if (scanEvent.cardId && item.cardDetails?.cardmarket_url) {
    const normEv = String(scanEvent.cardId).replace(/^\/+/, '').toLowerCase();
    const normItem = String(item.cardDetails.cardmarket_url).replace(/^\/+/, '').toLowerCase();
    if (normEv && normItem && normEv === normItem) return true;
  }
  if (scanEvent.cardCode) {
    const normEvCode = normalizeBulkCodeToken(scanEvent.cardCode);
    const normItemCode = normalizeBulkCodeToken(item.detectedCode || item.rawCode);
    if (normEvCode && normItemCode && normEvCode === normItemCode) return true;
  }
  return false;
}

async function refreshBulkItemsFromExternalCm({ triggerEvent = null, fromFocusReturn = false } = {}) {
  const items = bulkScannerInstance?.scanItems;
  if (!Array.isArray(items) || items.length === 0) return;
  if (isBulkExternalAutoRefreshing) return;

  // Give a brief tick on focus return so TCG_TRACKER_GET_LAST_CM_SCAN reply can arrive first
  if (fromFocusReturn) {
    await new Promise((r) => setTimeout(r, 180));
  }

  const candidateMap = new Map();

  // 1. All items explicitly opened via "CM ↗"
  for (const [itemId, entry] of bulkPendingCmRefreshMap.entries()) {
    const liveItem = items.find((it) => it.id === itemId) || entry.item;
    if (liveItem) {
      candidateMap.set(liveItem.id, {
        item: liveItem,
        openedAt: entry.openedAt || 0,
        cardCode: entry.cardCode || ''
      });
    }
  }

  // 2. Also match any freshly completed CM scan event from the extension (even if opened manually)
  const freshEvent =
    triggerEvent ||
    (latestExternalCmScanEvent &&
      latestExternalCmScanEvent.ts > lastProcessedExternalCmTs &&
      (Date.now() - latestExternalCmScanEvent.ts) < 3 * 60 * 1000
      ? latestExternalCmScanEvent
      : null);

  if (freshEvent) {
    const matchedItem = items.find((it) => doesCmEventMatchBulkItem(freshEvent, it));
    if (matchedItem && !candidateMap.has(matchedItem.id)) {
      candidateMap.set(matchedItem.id, {
        item: matchedItem,
        openedAt: freshEvent.ts - 60000,
        cardCode: freshEvent.cardCode || matchedItem.detectedCode || ''
      });
    }
  }

  if (candidateMap.size === 0) return;

  isBulkExternalAutoRefreshing = true;
  const candidates = Array.from(candidateMap.values());
  candidates.forEach((c) => bulkRefreshingIds.add(c.item.id));
  activeBulkScanStatusUpdater?.('checking', candidates.length);
  activeBulkScanRefreshRenderer?.();

  const updatedItems = [];

  try {
    for (const entry of candidates) {
      const { item, openedAt } = entry;
      const prevPrice = hasBulkCardmarketPrice(item) ? Number(item.lastPrice) : null;
      const prevStatus = item.status;
      const prevDate = item.lastCheckDate;
      const beforeSnapshot = {
        price: prevPrice,
        checkDate: item.lastCheckDate || null,
        checkRelative: item.lastCheckRelative || null,
        scannedAt: item.lastScannedAt || null,
        source: item.priceSource || null,
        baselinePrice:
          item.previousPrice !== null && item.previousPrice !== undefined && Number.isFinite(Number(item.previousPrice))
            ? Number(item.previousPrice)
            : null,
        baselineCheckDate: item.previousCheckDate || null,
        baselineCheckRelative: item.previousCheckRelative || null,
        baselineScannedAt: item.previousScannedAt || null,
        baselineSource: item.priceDelta?.source || null
      };

      const findEventForEntry = () => {
        const direct = bulkReceivedCmScanByItemId.get(item.id);
        if (direct && direct.ts >= openedAt - 5000) return direct;
        if (freshEvent && doesCmEventMatchBulkItem(freshEvent, item) && freshEvent.ts >= openedAt - 5000) {
          return freshEvent;
        }
        if (
          latestExternalCmScanEvent &&
          doesCmEventMatchBulkItem(latestExternalCmScanEvent, item) &&
          latestExternalCmScanEvent.ts >= openedAt - 5000
        ) {
          return latestExternalCmScanEvent;
        }
        return null;
      };

      let matchedEvUsed = null;
      const checkOnce = async () => {
        const matchedEv = findEventForEntry();
        if (matchedEv) matchedEvUsed = matchedEv;
        await bulkScannerInstance.enrichItemWithMarketData(item);

        const dbHasPrice = hasBulkCardmarketPrice(item);
        const dbIsS3Fallback = item.priceSource === 'cm_s3_guide' || item.priceSource === 'tcggo';

        // If the extension just scanned a live Cardmarket price for this card and DB lookup didn't match (or only hit S3 fallback),
        // apply the live extension scan directly so the exact price displays immediately.
        if (matchedEv && matchedEv.price !== null && matchedEv.price !== undefined) {
          const evPrice = Number(matchedEv.price);
          const needsDirectApply =
            !dbHasPrice ||
            dbIsS3Fallback ||
            (prevPrice !== null && Math.abs(Number(item.lastPrice) - evPrice) > 0.004 && Math.abs(Number(item.lastPrice) - prevPrice) <= 0.004);
          if (needsDirectApply) {
            await bulkScannerInstance.applyExternalCmScan(item, matchedEv, beforeSnapshot);
          }
          if (matchedEv.ts > lastProcessedExternalCmTs) {
            lastProcessedExternalCmTs = matchedEv.ts;
          }
        }
      };

      await checkOnce();

      // Single quick retry if user closed CM tab while the Supabase upload was still in flight
      const resolvedAfterFirst =
        hasBulkCardmarketPrice(item) &&
        (prevPrice === null ||
          Math.abs(Number(item.lastPrice) - prevPrice) > 0.004 ||
          item.lastCheckDate !== prevDate ||
          prevStatus !== item.status);

      if (!resolvedAfterFirst && fromFocusReturn) {
        await new Promise((r) => setTimeout(r, 850));
        await checkOnce();
      }

      const nowHasPrice = hasBulkCardmarketPrice(item);

      // Ensure delta is populated against the first-scan baseline even when DB only had 1 scan (e.g., 24h cooldown or upgraded from S3/TCGGO)
      if (nowHasPrice && !item.isManualPrice && !item.priceDelta) {
        const hasEvFirst =
          matchedEvUsed &&
          matchedEvUsed.firstPrice !== null &&
          matchedEvUsed.firstPrice !== undefined &&
          Number.isFinite(Number(matchedEvUsed.firstPrice));
        const hasEvPrev =
          matchedEvUsed &&
          matchedEvUsed.previousPrice !== null &&
          matchedEvUsed.previousPrice !== undefined &&
          Number.isFinite(Number(matchedEvUsed.previousPrice));

        const evBaselinePrice = hasEvFirst
          ? Number(matchedEvUsed.firstPrice)
          : hasEvPrev
            ? Number(matchedEvUsed.previousPrice)
            : null;
        const evBaselineScannedAt = hasEvFirst
          ? (matchedEvUsed.firstScannedAt || matchedEvUsed.previousScannedAt || null)
          : hasEvPrev
            ? (matchedEvUsed.previousScannedAt || null)
            : null;

        const eventExplicitlyHasNoBaseline = Boolean(
          matchedEvUsed &&
          'firstPrice' in matchedEvUsed &&
          matchedEvUsed.firstPrice === null &&
          (beforeSnapshot.source === 'cm_db' || beforeSnapshot.source === 'cm_live')
        );

        let fallbackPrevPrice = null;
        let fallbackCheckDate = null;
        let fallbackCheckRelative = null;
        let fallbackScannedAt = null;
        let fallbackSource = 'live_sync';

        if (evBaselinePrice !== null) {
          fallbackPrevPrice = evBaselinePrice;
          fallbackScannedAt = evBaselineScannedAt;
          fallbackCheckDate = evBaselineScannedAt ? formatTimestamp(evBaselineScannedAt) : null;
          fallbackCheckRelative = evBaselineScannedAt ? formatRelativeDate(evBaselineScannedAt) : null;
          fallbackSource = 'live_sync';
        } else if (beforeSnapshot.baselinePrice !== null) {
          fallbackPrevPrice = beforeSnapshot.baselinePrice;
          fallbackScannedAt = beforeSnapshot.baselineScannedAt;
          fallbackCheckDate = beforeSnapshot.baselineCheckDate;
          fallbackCheckRelative = beforeSnapshot.baselineCheckRelative;
          fallbackSource = beforeSnapshot.baselineSource || 'live_sync';
        } else if (
          !eventExplicitlyHasNoBaseline &&
          beforeSnapshot.price !== null &&
          (matchedEvUsed ||
            item.lastCheckDate !== beforeSnapshot.checkDate ||
            Math.abs(Number(item.lastPrice) - beforeSnapshot.price) > 0.004)
        ) {
          fallbackPrevPrice = beforeSnapshot.price;
          fallbackScannedAt = beforeSnapshot.scannedAt;
          fallbackCheckDate = beforeSnapshot.checkDate;
          fallbackCheckRelative =
            beforeSnapshot.checkRelative ||
            (beforeSnapshot.source === 'tcggo'
              ? 'TCGGO NM'
              : beforeSnapshot.source === 'cm_s3_guide'
                ? 'CM S3 Guide'
                : null);
          fallbackSource =
            beforeSnapshot.source === 'tcggo'
              ? 'tcggo_fallback'
              : beforeSnapshot.source === 'cm_s3_guide'
                ? 's3_fallback'
                : 'live_sync';
        }

        if (fallbackPrevPrice !== null) {
          item.previousPrice = fallbackPrevPrice;
          item.previousCheckDate = fallbackCheckDate;
          item.previousCheckRelative = fallbackCheckRelative;
          item.previousScannedAt = fallbackScannedAt;
          item.priceDelta = computePriceDelta(item.lastPrice, fallbackPrevPrice, {
            previousDate: item.previousCheckDate,
            previousRelative: item.previousCheckRelative,
            previousScannedAt: item.previousScannedAt,
            source: fallbackSource
          });
        }
      }

      const changed =
        nowHasPrice &&
        (prevPrice === null ||
          Math.abs(Number(item.lastPrice) - prevPrice) > 0.004 ||
          item.lastCheckDate !== prevDate ||
          prevStatus !== item.status ||
          Boolean(matchedEvUsed));

      if (changed) {
        bulkRecentlyRefreshedIds.add(item.id);
        updatedItems.push(item);
      }

      bulkPendingCmRefreshMap.delete(item.id);
      bulkRefreshingIds.delete(item.id);
      bulkReceivedCmScanByItemId.delete(item.id);
    }
  } catch (err) {
    console.warn('Auto-refresh after external CM return failed:', err);
  } finally {
    candidates.forEach((c) => {
      bulkRefreshingIds.delete(c.item.id);
      bulkPendingCmRefreshMap.delete(c.item.id);
    });
    isBulkExternalAutoRefreshing = false;
    activeBulkScanStatusUpdater?.('idle', bulkPendingCmRefreshMap.size);
    activeBulkScanRefreshRenderer?.();
  }

  if (updatedItems.length === 1) {
    const u = updatedItems[0];
    const label = u.nameDe || u.detectedName || u.rawName || u.detectedCode || 'Karte';
    const pres = getBulkDeltaPresentation(u, bulkDeltaDisplayMode);
    if (pres) {
      const pair = pres.pctText && pres.direction !== 'unchanged' ? `${pres.eurText} / ${pres.pctText}` : pres.displayText;
      showToast(`CM-Sync: ${label} → ${formatBulkEuro(u.lastPrice)} (${pair})`);
    } else {
      showToast(`CM-Preis geladen: ${label} → ${formatBulkEuro(u.lastPrice)}`);
    }
  } else if (updatedItems.length > 1) {
    showToast(`${updatedItems.length} CM-Preise automatisch aktualisiert!`);
  }

  if (updatedItems.length > 0 && activeBulkHistoryEntryId && bulkScannerInstance.scanItems?.length > 0) {
    scheduleSyncCsvHistoryCards(activeBulkHistoryEntryId, bulkScannerInstance.scanItems);
  }

  if (updatedItems.length > 0 && activeStreamQueue && activeStreamQueue.length > 0) {
    pushNewStreamQueue(bulkScannerInstance.scanItems, {
      index: streamOverlayInstance?.currentIndex ?? activeStreamIndex ?? 0,
      silentToast: true
    }).catch(() => {});
  }
}

async function refreshStreamItemFromExternalCm(triggerEvent = null) {
  if (!streamPendingCmRefreshItem || !streamOverlayInstance) return;
  const { item, openedAt } = streamPendingCmRefreshItem;
  streamPendingCmRefreshItem = null;

  await new Promise((r) => setTimeout(r, 180));
  const prevPrice = hasBulkCardmarketPrice(item) ? Number(item.lastPrice) : null;

  const checkOnce = async () => {
    await bulkScannerInstance.enrichItemWithMarketData(item);
    const ev =
      (triggerEvent && doesCmEventMatchBulkItem(triggerEvent, item) && triggerEvent.ts >= openedAt - 5000
        ? triggerEvent
        : null) ||
      (latestExternalCmScanEvent &&
        doesCmEventMatchBulkItem(latestExternalCmScanEvent, item) &&
        latestExternalCmScanEvent.ts >= openedAt - 5000
        ? latestExternalCmScanEvent
        : null);
    if (ev && ev.price != null && (!hasBulkCardmarketPrice(item) || item.priceSource === 'cm_s3_guide' || item.priceSource === 'tcggo')) {
      await bulkScannerInstance.applyExternalCmScan(item, ev);
    }
  };

  await checkOnce();
  if (!hasBulkCardmarketPrice(item) || (prevPrice !== null && Math.abs(Number(item.lastPrice) - prevPrice) <= 0.004)) {
    await new Promise((r) => setTimeout(r, 850));
    await checkOnce();
  }

  if (hasBulkCardmarketPrice(item) && (prevPrice === null || Math.abs(Number(item.lastPrice) - prevPrice) > 0.004)) {
    streamOverlayInstance.render();
    const label = item.nameDe || item.detectedName || item.rawName || 'Karte';
    showToast(`CM-Preis aktualisiert: ${label} → ${formatBulkEuro(item.lastPrice)}`);
    if (activeStreamQueue && activeStreamQueue.length > 0) {
      syncStreamQueueToSupabase(activeStreamQueue, streamOverlayInstance.currentIndex || 0);
    }
  }
}
let markedCards = [];
let activeSortOption = 'custom';
try {
  activeSortOption = localStorage.getItem('watchlist_sort_option') || 'custom';
} catch (err) {}
let searchHistory = [];
try {
  searchHistory = JSON.parse(localStorage.getItem('search_history') || '[]');
} catch (err) {
  console.warn('localStorage is restricted or unavailable:', err);
}

function safeSaveSearchHistory() {
  try {
    localStorage.setItem('search_history', JSON.stringify(searchHistory));
  } catch (err) {
    console.warn('Failed to save search history to localStorage:', err);
  }
}

let activeSearchQuery = ''; // Active search query for filtering tabs
let analyticsSelectedConditions = ['ALL']; // Array for multi-select Condition filter
let analyticsSelectedLanguages = ['ALL'];  // Array for multi-select Language filter
let analyticsSelectedLocations = ['ALL'];  // Array for multi-select Seller Location filter
let analyticsSelectedTCGs = ['ALL'];       // Array for multi-select TCG filter
let collectionCards = []; // Cards in collection
let activeCardDetails = null; // Active card details object
let gridCards = []; // Active search/analytics grid cards
let activeTcgFilter = 'all'; // TCG filter for tabs ('all', 'OnePiece', 'Pokemon', 'Riftbound', 'DragonBall')
let activeProductTypeFilter = 'all'; // Product type filter ('all', 'singles', 'sealed', 'display', 'upc-promo', 'etb', 'tin-blister', 'booster-deck')
let analyticsProductTypeFilter = 'all'; // Product type filter for Analytics tab
let collectionValueHistory = []; // Historical values of collection market value
let isBackgroundFetching = false; // Flag to indicate active database load operation
let lastDataFetchTime = 0; // Timestamp of last successful background fetch
let watchlistSyncOffset = 0; // Current batch offset for syncing watchlist tabs in chunks of 20
let collectionSyncOffset = 0; // Current batch offset for syncing collection tabs in chunks of 20
const SYNC_BATCH_SIZE = 20;

function executeSyncUrls(urls, rangeStart, rangeEnd, totalCount, hintEl) {
  const isExtensionActive = document.documentElement.hasAttribute('data-tcg-tracker-extension-active');
  if (hintEl) hintEl.style.display = 'block';

  if (isExtensionActive) {
    if (hintEl) {
      if (rangeStart === 1 && rangeEnd === totalCount) {
        hintEl.textContent = `Öffne alle ${totalCount} Tabs im Hintergrund...`;
      } else {
        hintEl.textContent = `Öffne Karten ${rangeStart}–${rangeEnd} von ${totalCount} im Hintergrund...`;
      }
      hintEl.style.color = '#34d399';
    }
    document.dispatchEvent(new CustomEvent('TCG_TRACKER_SYNC_ALL', { detail: { urls } }));
  } else {
    if (hintEl) {
      if (rangeStart === 1 && rangeEnd === totalCount) {
        hintEl.textContent = 'Tipp: Pop-ups erlauben oder Erweiterung aktivieren, falls nicht alle Tabs öffnen.';
      } else {
        hintEl.textContent = `Öffne ${rangeStart}–${rangeEnd} von ${totalCount}... (Pop-ups erlauben)`;
      }
      hintEl.style.color = 'var(--text-muted)';
    }
    for (const url of urls) {
      window.open(url, '_blank');
    }
  }

  setTimeout(() => {
    if (hintEl) hintEl.style.display = 'none';
  }, 6000);
}

function initBatchSyncContainer(containerEl, totalCount, getUrlsFn, getOffsetFn, setOffsetFn) {
  if (!containerEl) return;

  const updateUI = () => {
    const offset = getOffsetFn();
    const hasMoreThanBatch = totalCount > SYNC_BATCH_SIZE;

    let primaryBtnHtml = '';
    let showReset = false;
    let showAllDirect = hasMoreThanBatch;

    if (!hasMoreThanBatch) {
      primaryBtnHtml = `
        <button class="btn btn-primary btn-sm btn-batch-sync-primary" style="display: inline-flex; align-items: center; gap: 6px;">
          <svg style="width: 13px; height: 13px;" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
          </svg>
          Sync all (${totalCount})
        </button>
      `;
    } else {
      const nextStart = offset + 1;
      const nextEnd = Math.min(offset + SYNC_BATCH_SIZE, totalCount);

      if (offset === 0) {
        primaryBtnHtml = `
          <button class="btn btn-primary btn-sm btn-batch-sync-primary" style="display: inline-flex; align-items: center; gap: 6px;">
            <svg style="width: 13px; height: 13px;" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
            </svg>
            Erste ${SYNC_BATCH_SIZE} öffnen (1–${nextEnd})
          </button>
        `;
      } else if (offset < totalCount) {
        showReset = true;
        primaryBtnHtml = `
          <button class="btn btn-primary btn-sm btn-batch-sync-primary" style="display: inline-flex; align-items: center; gap: 6px;">
            <svg style="width: 13px; height: 13px;" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
            </svg>
            Proceed (${nextStart}–${nextEnd})
          </button>
        `;
      } else {
        showReset = true;
        primaryBtnHtml = `
          <button class="btn btn-secondary btn-sm btn-batch-sync-primary" style="display: inline-flex; align-items: center; gap: 6px; color: #22c55e;">
            <svg style="width: 13px; height: 13px;" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
            </svg>
            Alle ${totalCount} geöffnet ✓
          </button>
        `;
      }
    }

    containerEl.innerHTML = `
      <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end;">
        ${primaryBtnHtml}
        ${showAllDirect ? `
          <button class="btn btn-secondary btn-sm btn-batch-sync-all" title="Alle ${totalCount} Karten auf einmal öffnen">
            Alle (${totalCount})
          </button>
        ` : ''}
        ${showReset ? `
          <button class="btn btn-secondary btn-sm btn-batch-sync-reset" title="Batch-Fortschritt zurücksetzen" style="padding: 0 8px; display: inline-flex; align-items: center; justify-content: center;">
            <svg style="width: 13px; height: 13px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          </button>
        ` : ''}
      </div>
      <span class="batch-sync-hint" style="font-size: 0.68rem; color: var(--text-muted); display: none; text-align: right;"></span>
    `;

    const hintEl = containerEl.querySelector('.batch-sync-hint');
    const primaryBtn = containerEl.querySelector('.btn-batch-sync-primary');
    const allDirectBtn = containerEl.querySelector('.btn-batch-sync-all');
    const resetBtn = containerEl.querySelector('.btn-batch-sync-reset');

    if (primaryBtn) {
      primaryBtn.addEventListener('click', () => {
        const allUrls = getUrlsFn();
        if (!allUrls || allUrls.length === 0) return;

        if (!hasMoreThanBatch) {
          executeSyncUrls(allUrls, 1, allUrls.length, allUrls.length, hintEl);
          return;
        }

        const currentOffset = getOffsetFn();
        if (currentOffset >= totalCount) {
          setOffsetFn(0);
          updateUI();
          return;
        }

        const curStart = currentOffset;
        const curEnd = Math.min(curStart + SYNC_BATCH_SIZE, totalCount);
        const batchUrls = allUrls.slice(curStart, curEnd);

        executeSyncUrls(batchUrls, curStart + 1, curEnd, totalCount, hintEl);
        setOffsetFn(curEnd);
        updateUI();
      });
    }

    if (allDirectBtn) {
      allDirectBtn.addEventListener('click', () => {
        const allUrls = getUrlsFn();
        if (!allUrls || allUrls.length === 0) return;
        executeSyncUrls(allUrls, 1, allUrls.length, allUrls.length, hintEl);
      });
    }

    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        setOffsetFn(0);
        updateUI();
      });
    }
  };

  updateUI();
}

function getStreamQueueCacheKey(userId) {
  return userId ? `cache_stream_queue_${userId}` : null;
}

function loadCachedStreamQueue(userId) {
  if (!userId) return null;
  try {
    // Remove legacy global unscoped key so different Google accounts never bleed into each other
    if (localStorage.getItem('cache_stream_queue')) {
      localStorage.removeItem('cache_stream_queue');
    }
    const key = getStreamQueueCacheKey(userId);
    const raw = key ? localStorage.getItem(key) : null;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return { queue: parsed, index: 0, timestamp: 0, revisionId: null, cloudCreatedAt: null };
    }
    if (parsed && Array.isArray(parsed.queue)) {
      return {
        queue: parsed.queue,
        index: Number.isFinite(parsed.index) ? parsed.index : 0,
        timestamp: Number.isFinite(parsed.timestamp) ? parsed.timestamp : 0,
        revisionId: parsed.revisionId || null,
        cloudCreatedAt: parsed.cloudCreatedAt || null
      };
    }
  } catch (e) {}
  return null;
}

function saveCachedStreamQueue(userId) {
  if (!userId) return;
  try {
    const key = getStreamQueueCacheKey(userId);
    if (!key) return;
    if (activeStreamQueue && activeStreamQueue.length > 0) {
      localStorage.setItem(key, JSON.stringify({
        queue: activeStreamQueue,
        index: activeStreamIndex || 0,
        timestamp: activeStreamUpdatedAt || 0,
        revisionId: activeStreamRevisionId || null,
        cloudCreatedAt: activeStreamCloudCreatedAt || null
      }));
    } else {
      localStorage.removeItem(key);
    }
  } catch (e) {
    console.warn('Failed to save stream queue cache:', e);
  }
}

function loadCachedUserData(userId) {
  if (!userId) return;
  try {
    const cachedStream = loadCachedStreamQueue(userId);
    if (cachedStream && cachedStream.queue.length > 0 && activeStreamQueue.length === 0) {
      activeStreamQueue = cachedStream.queue;
      activeStreamIndex = cachedStream.index || 0;
      activeStreamUpdatedAt = cachedStream.timestamp || 0;
      activeStreamRevisionId = cachedStream.revisionId || null;
      activeStreamCloudCreatedAt = cachedStream.cloudCreatedAt || null;
    }
  } catch (e) {}

  try {
    loadLocalCsvHistory(userId);
    loadLocalCardRatings(userId);
    loadLocalCardTypes(userId);
  } catch (e) {}

  try {
    const cachedMarked = localStorage.getItem(`cache_marked_${userId}`);
    if (cachedMarked) {
      const parsed = JSON.parse(cachedMarked);
      markedCards = (parsed || []).filter((item) => !isInternalMarkedRecord(item));
    }

    const cachedColl = localStorage.getItem(`cache_coll_${userId}`);
    if (cachedColl) {
      collectionCards = JSON.parse(cachedColl);
      if (Array.isArray(collectionCards)) {
        collectionCards.forEach(hydrateCollectionCardMeta);
      }
    }

    const cachedHist = localStorage.getItem(`cache_hist_${userId}`);
    if (cachedHist) collectionValueHistory = JSON.parse(cachedHist);
  } catch (e) {
    console.warn('Failed to load cached user data:', e);
  }
}

function saveCachedUserData(userId) {
  if (!userId) return;
  saveCachedStreamQueue(userId);
  try {
    const cleanMarked = (markedCards || []).filter((item) => !isInternalMarkedRecord(item));
    localStorage.setItem(`cache_marked_${userId}`, JSON.stringify(cleanMarked));
    localStorage.setItem(`cache_coll_${userId}`, JSON.stringify(collectionCards));
    localStorage.setItem(`cache_hist_${userId}`, JSON.stringify(collectionValueHistory));
  } catch (e) {
    console.warn('Failed to save user data cache:', e);
  }
}

function checkIsMobile() {
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) || window.innerWidth < 768;
}

function showLoadingProgress(show) {
  let bar = document.getElementById('top-loading-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'top-loading-bar';
    bar.className = 'top-loading-bar';
    document.body.appendChild(bar);
  }

  let overlay = document.getElementById('center-loading-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'center-loading-overlay';
    overlay.className = 'center-loading-overlay';
    overlay.innerHTML = `
      <div class="center-loading-card glass-panel">
        <div class="spinner"></div>
        <span class="loading-status-text">Daten werden geladen...</span>
      </div>
    `;
    document.body.appendChild(overlay);
  }

  if (show) {
    bar.style.width = '0%';
    bar.style.opacity = '1';
    bar.classList.add('active');
    overlay.classList.add('active');
    setTimeout(() => {
      if (bar.classList.contains('active')) {
        bar.style.width = '70%';
      }
    }, 50);
  } else {
    bar.style.width = '100%';
    setTimeout(() => {
      bar.style.opacity = '0';
      bar.classList.remove('active');
      overlay.classList.remove('active');
      setTimeout(() => {
        bar.style.width = '0%';
      }, 300);
    }, 200);
  }
}

function showToast(message, type = 'success') {
  let toastContainer = document.getElementById('toast-container');
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.id = 'toast-container';
    toastContainer.style.cssText = 'position: fixed; top: 24px; left: 50%; transform: translateX(-50%); z-index: 10000; display: flex; flex-direction: column; gap: 8px; pointer-events: none;';
    document.body.appendChild(toastContainer);
  }

  const toast = document.createElement('div');
  toast.className = `toast-message toast-${type}`;
  toast.innerHTML = `
    <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" width="18" height="18">
      <path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
    <span>${message}</span>
  `;
  toastContainer.appendChild(toast);
  
  // Animate in from top
  safeAnimate(toast, { opacity: [0, 1], y: [-20, 0] }, { duration: 0.25, ease: "easeOut" });
  
  // Remove after 3 seconds
  setTimeout(() => {
    try {
      safeAnimate(toast, { opacity: 0, y: -20 }, { duration: 0.25, ease: "easeIn" });
    } catch (e) {}
    setTimeout(() => toast.remove(), 250);
  }, 3000);
}

// Language dictionary
const LANGUAGE_NAMES_GERMAN = {
  "ALL": "Alle Sprachen",
  "EN": "Englisch",
  "DE": "Deutsch",
  "FR": "Französisch",
  "ES": "Spanisch",
  "IT": "Italienisch",
  "Simplified Chinese": "Chinesisch (verinfacht)",
  "Traditional Chinese": "Chinesisch (traditionell)",
  "JP": "Japanisch",
  "KO": "Koreanisch",
  "RU": "Russisch"
};

// Flag mapping helper
function getFlagHtml(type, code) {
  if (!code || code === 'ALL' || code === 'Unbekannt') return '';
  
  const cleanCode = code.trim().toUpperCase();
  let flagCode = cleanCode;

  if (type === 'language') {
    const langToCountry = {
      'EN': 'GB', 'DE': 'DE', 'FR': 'FR', 'ES': 'ES', 'IT': 'IT',
      'JP': 'JP', 'KO': 'KR', 'RU': 'RU', 'ZH': 'CN'
    };
    flagCode = langToCountry[cleanCode] || cleanCode;
  }

  // Handle UK / Great Britain flag naming mismatch
  if (flagCode === 'EN' || flagCode === 'GB' || flagCode === 'UK') {
    flagCode = 'gb';
  } else {
    flagCode = flagCode.toLowerCase();
  }

  return `<img class="flag-img" src="https://flagcdn.com/16x12/${flagCode}.png" alt="${cleanCode} Flag" onerror="this.style.display='none'">`;
}

// Clean card name from raw database path URL
function cleanCardName(cardId, tcg = 'Pokemon') {
  if (!cardId) return '';
  const meta = formatCardMeta(cardId, '', '', '', tcg);
  if (meta.setNameDe && meta.setNameDe !== 'Pokémon TCG' && meta.setNameDe !== 'TCG Set') {
    return `${meta.nameDe}${meta.variant ? ` (${meta.variant})` : ''} (${meta.setNameDe})`;
  }
  return meta.nameDe || cardId;
}

// Split card name into Character Name, Card Number, Set, Variant, and Sealed product metadata
function splitCardTitle(cardId, tcg = 'Pokemon') {
  const meta = formatCardMeta(cardId, '', '', '', tcg);
  return {
    name: meta.nameDe || 'Karte',
    nameDe: meta.nameDe || 'Karte',
    nameEn: meta.nameEn || meta.nameDe || 'Karte',
    number: meta.cardCode || '',
    setName: meta.setNameDe || '',
    variant: meta.variant || null,
    variantLabel: meta.variantLabel || '',
    isSealed: Boolean(meta.isSealed),
    productType: meta.productType || 'single',
    productTypeLabel: meta.productTypeLabel || 'Einzelkarte',
    productGroup: meta.productGroup || 'singles'
  };
}

function matchesProductTypeFilter(cardId, filterValue) {
  if (!filterValue || filterValue === 'all') return true;
  const info = classifyProductFromId(cardId);
  if (filterValue === 'singles') return !info.isSealed;
  if (filterValue === 'sealed') return info.isSealed;
  return info.isSealed && info.productGroup === filterValue;
}

function renderSealedTypeBadgeHtml(titleInfo) {
  if (!titleInfo?.isSealed) return '';
  return `<span class="sealed-type-badge" title="Sealed Produkt (${titleInfo.productTypeLabel})">
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
      <path d="m3.3 7 8.7 5 8.7-5"/>
      <path d="M12 22V12"/>
    </svg>
    <span>${titleInfo.productTypeLabel}</span>
  </span>`;
}

// Helper to detect if an image URL is a placeholder or missing
function isPlaceholderImage(url) {
  if (!url || typeof url !== 'string') return true;
  const lower = url.toLowerCase();
  return (
    lower === '/logo.png' ||
    lower.includes('placeholder') ||
    lower.includes('no-image') ||
    lower.includes('no_image') ||
    lower.includes('default-card') ||
    lower.includes('/items/1/') ||
    lower.includes('static.cardmarket.com/img/046e7f12e1324838ae62691656eb28ea')
  );
}

// Local browser image cache helpers
function getCachedCardImage(cardId) {
  if (!cardId) return null;
  try {
    const val = localStorage.getItem(`img_cache_${cardId}`);
    if (val && !isPlaceholderImage(val)) return val;
    return null;
  } catch (e) {
    return null;
  }
}

// Global keyboard listener for Card Detail View navigation
let detailKeydownListener = null;

function cleanupDetailKeydownListener() {
  if (detailKeydownListener) {
    document.removeEventListener('keydown', detailKeydownListener);
    detailKeydownListener = null;
  }
}

// Helper to get filtered & sorted Watchlist cards according to user active filters and sort choice
function getSortedWatchlistCards() {
  let sortedCards = (markedCards || []).filter((item) => !isInternalMarkedRecord(item));
  if (activeSearchQuery && activeSearchQuery.trim()) {
    const q = activeSearchQuery.toLowerCase();
    const qWords = q.replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean);
    sortedCards = sortedCards.filter(c => {
      const cardIdStr = (c.card_id || '').toLowerCase().replace(/[-_]/g, ' ');
      const cleanNameStr = cleanCardName(c.card_id, c.tcg).toLowerCase().replace(/[-_]/g, ' ');
      const tcgStr = (c.tcg || '').toLowerCase();
      const prodInfo = classifyProductFromId(c.card_id);
      const prodStr = prodInfo.isSealed ? `sealed ${prodInfo.productTypeLabel.toLowerCase()} ${prodInfo.productType}` : 'einzelkarte single';

      return qWords.every(w => cardIdStr.includes(w) || cleanNameStr.includes(w) || tcgStr.includes(w) || prodStr.includes(w));
    });
  }

  if (activeTcgFilter !== 'all') {
    const filterTcg = activeTcgFilter.toLowerCase();
    sortedCards = sortedCards.filter(c => {
      const tcgStr = (c.tcg || '').toLowerCase();
      if (filterTcg === 'onepiece') return tcgStr === 'onepiece' || tcgStr === 'one piece';
      if (filterTcg === 'dragonball') return tcgStr === 'dragonball' || tcgStr === 'dragon ball' || tcgStr === 'dragonballsuper' || tcgStr === 'dragon ball super';
      return tcgStr === filterTcg;
    });
  }

  if (activeProductTypeFilter !== 'all') {
    sortedCards = sortedCards.filter(c => matchesProductTypeFilter(c.card_id, activeProductTypeFilter));
  }

  if (activeSortOption === 'no-image') {
    sortedCards.sort((a, b) => {
      const hasImgA = !!(a.image_url || getCachedCardImage(a.card_id));
      const hasImgB = !!(b.image_url || getCachedCardImage(b.card_id));
      if (hasImgA === hasImgB) return 0;
      return hasImgA ? 1 : -1; // Cards without image come FIRST
    });
  } else if (activeSortOption === 'date-desc') {
    sortedCards.sort((a, b) => {
      const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
      return tB - tA;
    });
  } else if (activeSortOption === 'price-asc') {
    sortedCards.sort((a, b) => {
      const pA = a.latest_price !== null && a.latest_price !== undefined ? a.latest_price : Infinity;
      const pB = b.latest_price !== null && b.latest_price !== undefined ? b.latest_price : Infinity;
      return pA - pB;
    });
  } else if (activeSortOption === 'price-desc') {
    sortedCards.sort((a, b) => {
      const pA = a.latest_price !== null && a.latest_price !== undefined ? a.latest_price : -Infinity;
      const pB = b.latest_price !== null && b.latest_price !== undefined ? b.latest_price : -Infinity;
      return pB - pA;
    });
  } else if (activeSortOption === 'diff-desc') {
    sortedCards.sort((a, b) => {
      const dA = a.diff_percent !== undefined ? a.diff_percent : 0;
      const dB = b.diff_percent !== undefined ? b.diff_percent : 0;
      return dB - dA;
    });
  } else if (activeSortOption === 'diff-asc') {
    sortedCards.sort((a, b) => {
      const dA = a.diff_percent !== undefined ? a.diff_percent : 0;
      const dB = b.diff_percent !== undefined ? b.diff_percent : 0;
      return dA - dB;
    });
  }

  return sortedCards;
}

// Helper to get filtered & sorted Collection cards according to user active filters and sort choice
function getSortedCollectionCards() {
  let sortedCards = [...collectionCards];
  if (activeSearchQuery && activeSearchQuery.trim()) {
    const q = activeSearchQuery.toLowerCase();
    const qWords = q.replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean);
    sortedCards = sortedCards.filter(c => {
      const cardIdStr = (c.card_id || '').toLowerCase().replace(/[-_]/g, ' ');
      const cleanNameStr = cleanCardName(c.card_id, c.tcg).toLowerCase().replace(/[-_]/g, ' ');
      const tcgStr = (c.tcg || '').toLowerCase();
      const prodInfo = classifyProductFromId(c.card_id);
      const prodStr = prodInfo.isSealed ? `sealed ${prodInfo.productTypeLabel.toLowerCase()} ${prodInfo.productType}` : 'einzelkarte single';

      return qWords.every(w => cardIdStr.includes(w) || cleanNameStr.includes(w) || tcgStr.includes(w) || prodStr.includes(w));
    });
  }

  if (activeTcgFilter !== 'all') {
    const filterTcg = activeTcgFilter.toLowerCase();
    sortedCards = sortedCards.filter(c => {
      const tcgStr = (c.tcg || '').toLowerCase();
      if (filterTcg === 'onepiece') return tcgStr === 'onepiece' || tcgStr === 'one piece';
      if (filterTcg === 'dragonball') return tcgStr === 'dragonball' || tcgStr === 'dragon ball' || tcgStr === 'dragonballsuper' || tcgStr === 'dragon ball super';
      return tcgStr === filterTcg;
    });
  }

  if (activeProductTypeFilter !== 'all') {
    sortedCards = sortedCards.filter(c => matchesProductTypeFilter(c.card_id, activeProductTypeFilter));
  }

  for (const card of sortedCards) {
    const buyPrice = card.purchase_price !== null && card.purchase_price !== undefined ? parseFloat(card.purchase_price) : null;
    const basePrice = buyPrice !== null ? buyPrice : (card.baseline_price || 0);
    const latestPrice = card.latest_price || 0;
    card.resolved_diff_percent = basePrice > 0 ? ((latestPrice - basePrice) / basePrice) * 100 : 0;
  }

  if (activeSortOption === 'no-image') {
    sortedCards.sort((a, b) => {
      const hasImgA = !!(a.image_url || getCachedCardImage(a.card_id));
      const hasImgB = !!(b.image_url || getCachedCardImage(b.card_id));
      if (hasImgA === hasImgB) return 0;
      return hasImgA ? 1 : -1; // Cards without image come FIRST
    });
  } else if (activeSortOption === 'date-desc') {
    sortedCards.sort((a, b) => {
      const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
      return tB - tA;
    });
  } else if (activeSortOption === 'price-asc') {
    sortedCards.sort((a, b) => {
      const pA = a.latest_price !== null && a.latest_price !== undefined ? a.latest_price : Infinity;
      const pB = b.latest_price !== null && b.latest_price !== undefined ? b.latest_price : Infinity;
      return pA - pB;
    });
  } else if (activeSortOption === 'price-desc') {
    sortedCards.sort((a, b) => {
      const pA = a.latest_price !== null && a.latest_price !== undefined ? a.latest_price : -Infinity;
      const pB = b.latest_price !== null && b.latest_price !== undefined ? b.latest_price : -Infinity;
      return pB - pA;
    });
  } else if (activeSortOption === 'diff-desc') {
    sortedCards.sort((a, b) => {
      const dA = a.resolved_diff_percent !== undefined ? a.resolved_diff_percent : 0;
      const dB = b.resolved_diff_percent !== undefined ? b.resolved_diff_percent : 0;
      return dB - dA;
    });
  } else if (activeSortOption === 'diff-asc') {
    sortedCards.sort((a, b) => {
      const dA = a.resolved_diff_percent !== undefined ? a.resolved_diff_percent : 0;
      const dB = b.resolved_diff_percent !== undefined ? b.resolved_diff_percent : 0;
      return dA - dB;
    });
  }

  return sortedCards;
}

function setCachedCardImage(cardId, imageUrl) {
  if (!cardId || !imageUrl) return;
  try {
    if (imageUrl.startsWith('data:') && imageUrl.length > 150000) return;
    localStorage.setItem(`img_cache_${cardId}`, imageUrl);
  } catch (e) {
    // LocalStorage quota reached, ignore
  }
}

// Convert Base64 data URL to Blob for Supabase Storage upload
function base64ToBlob(base64Str) {
  const parts = base64Str.split(';base64,');
  const contentType = (parts[0] && parts[0].split(':')[1]) || 'image/jpeg';
  const raw = window.atob(parts[1] || parts[0]);
  const uInt8Array = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) {
    uInt8Array[i] = raw.charCodeAt(i);
  }
  return new Blob([uInt8Array], { type: contentType });
}

// Compress and resize base64 image using canvas to save storage
function compressImage(base64Str, maxWidth = 350) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');

      let width = img.width;
      let height = img.height;

      if (width > maxWidth) {
        height = Math.round((height * maxWidth) / width);
        width = maxWidth;
      }

      canvas.width = width;
      canvas.height = height;

      ctx.drawImage(img, 0, 0, width, height);
      const compressed = canvas.toDataURL('image/jpeg', 0.65);
      resolve(compressed);
    };
    img.onerror = () => resolve(base64Str);
    img.src = base64Str;
  });
}

// Upload image to Supabase Storage bucket 'card-images'
async function uploadImageToStorage(cardId, base64Str) {
  try {
    const cleanId = (cardId || '').replace(/^\/+/, '');
    const sanitizedId = cleanId.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    const fileName = `card_${sanitizedId}.webp`;

    let compressed = base64Str;
    let blob = null;

    if (base64Str.startsWith('data:')) {
      compressed = await compressImage(base64Str, 800);
      blob = base64ToBlob(compressed);
    }

    if (blob) {
      const { data, error } = await supabase.storage
        .from('card-images')
        .upload(fileName, blob, {
          contentType: 'image/webp',
          cacheControl: '31536000',
          upsert: true
        });

      if (!error) {
        const { data: publicUrlData } = supabase.storage
          .from('card-images')
          .getPublicUrl(fileName);

        const publicUrl = publicUrlData?.publicUrl || `${SUPABASE_URL}/storage/v1/object/public/card-images/${fileName}`;
        setCachedCardImage(cardId, publicUrl);
        return publicUrl;
      } else {
        console.warn('Supabase storage upload failed:', error.message);
      }
    }

    // Fallback if Storage upload failed or base64 without blob: return compressed base64 data URL so cloud sync still works!
    return compressed || base64Str;
  } catch (err) {
    console.warn('Storage upload exception:', err.message);
    return base64Str;
  }
}

// Automatically sync any locally cached images in localStorage (from Mac clippings) to Supabase Cloud DB
async function syncLocalImageCacheToCloud() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('img_cache_')) {
        keys.push(k);
      }
    }

    if (keys.length === 0) return;

    const cardIds = keys.map(k => k.replace('img_cache_', '')).filter(Boolean);

    // Fetch existing image records from Supabase card_images table
    const { data: dbImages } = await supabase
      .from('card_images')
      .select('card_id, image_url')
      .in('card_id', cardIds.slice(0, 100));

    const validDbMap = new Map();
    if (dbImages) {
      for (const item of dbImages) {
        if (item.card_id && item.image_url) {
          validDbMap.set(item.card_id, item.image_url);
        }
      }
    }

    for (const key of keys) {
      const cardId = key.replace('img_cache_', '');
      const localImg = localStorage.getItem(key);
      if (!cardId || !localImg) continue;

      const existingDbUrl = validDbMap.get(cardId);

      // If missing in DB or pointing to unverified storage, push local image to cloud
      if (!existingDbUrl || (existingDbUrl.includes('/storage/') && !localImg.startsWith('http'))) {
        try {
          const finalUrl = localImg.startsWith('data:') 
            ? await uploadImageToStorage(cardId, localImg)
            : localImg;

          if (finalUrl) {
            await supabase
              .from('card_images')
              .upsert({
                card_id: cardId,
                image_url: finalUrl,
                updated_at: new Date().toISOString()
              }, { onConflict: 'card_id' });

            if (currentUser?.id) {
              await supabase
                .from('marked_cards')
                .update({ image_url: finalUrl })
                .eq('user_id', currentUser.id)
                .eq('card_id', cardId);
            }
          }
        } catch (syncErr) {
          console.warn('Failed to sync image to cloud:', cardId, syncErr);
        }
      }
    }
  } catch (e) {
    console.warn('Error in syncLocalImageCacheToCloud:', e);
  }
}


// Return stored image URL directly (Base64, Supabase Storage, or proxied Cardmarket link)
function getProxiedImageUrl(url) {
  if (!url) return '/logo.png';
  if (typeof url === 'string') {
    // Route ALL Cardmarket images via Vercel image proxy
    if (url.includes('cardmarket.com')) {
      const isWeb = typeof window !== 'undefined' && window.location && window.location.protocol.startsWith('http');
      const origin = isWeb ? window.location.origin : '';
      return `${origin}/api/image-proxy?url=${encodeURIComponent(url)}`;
    }
    // Route official One Piece card images via wsrv.nl proxy to prevent CORP/CORS blocks
    if (url.includes('onepiece-cardgame.com') || url.includes('optcg-api')) {
      return `https://wsrv.nl/?url=${encodeURIComponent(url)}`;
    }
    if (url.includes('api-supabase.rohdedigital.de') && typeof SUPABASE_URL === 'string' && SUPABASE_URL.includes('/supabase-proxy')) {
      return url.replace('https://api-supabase.rohdedigital.de', SUPABASE_URL);
    }
  }
  return url;
}



// Robust global fallback for card images (e.g. falls back from German to English scans if German scan is missing)
window.handleCardImageError = function(img) {
  if (!img) return;
  const currentSrc = img.getAttribute('src') || img.src || '';
  if (currentSrc.includes('assets.tcgdex.net/de/')) {
    img.src = currentSrc.replace('/assets.tcgdex.net/de/', '/assets.tcgdex.net/en/');
    return;
  }
  img.src = '/logo.png';
};

// Fullscreen Lightbox Modal for zooming card images
function showLightbox(imgSrc) {
  const existing = document.getElementById('app-lightbox');
  if (existing) existing.remove();

  const isMobileLayout = checkIsMobile();
  const closeBtnHtml = isMobileLayout ? '' : `
    <button class="lightbox-close" title="Schließen">
      <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="20" height="20">
        <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
      </svg>
    </button>
  `;

  const lightbox = document.createElement('div');
  lightbox.id = 'app-lightbox';
  lightbox.className = 'lightbox-overlay';
  lightbox.innerHTML = `
    <div class="lightbox-content">
      <img src="${imgSrc}" class="lightbox-img" onerror="handleCardImageError(this)">
      ${closeBtnHtml}
    </div>
  `;

  document.body.appendChild(lightbox);

  // Close lightbox on click overlay, image or close button
  lightbox.addEventListener('click', () => {
    lightbox.classList.remove('active');
    setTimeout(() => lightbox.remove(), 250);
  });

  // Fade in animation
  setTimeout(() => lightbox.classList.add('active'), 10);
}

// Robust comment and metadata extractor matching extension parser
function parseHistoryItem(item) {
  let matchedLang = item.language;
  let matchedCountry = item.seller_country;
  let matchedCond = item.condition;
  let imageUrl = null;
  let isManualOverride = false;
  let cleanComment = item.comment || '';

  if (item.comment && item.comment.startsWith('[')) {
    const closeBracketIdx = item.comment.indexOf(']');
    if (closeBracketIdx > 1) {
      const metaContent = item.comment.slice(1, closeBracketIdx);
      cleanComment = item.comment.slice(closeBracketIdx + 1).trim();
      cleanComment = cleanComment.replace(/^Code:\S+\s*/i, '').trim();
      
      const parts = metaContent.split('|');
      if (parts.length >= 3) {
        matchedLang = parts[0] || item.language;
        matchedCountry = parts[1] || item.seller_country;
        matchedCond = parts[2] || item.condition;
        if (parts.length >= 4) {
          imageUrl = parts[3] || null;
        }
        if (parts.length >= 5 && parts[4] === 'OVR') {
          isManualOverride = true;
        }
      }
    }
  }

  return {
    ...item,
    price: parseFloat(item.price),
    matchedLanguage: matchedLang,
    matchedCountry: matchedCountry,
    matchedCondition: matchedCond,
    imageUrl: imageUrl,
    isManualOverride: isManualOverride,
    comment: cleanComment
  };
}

// Encode/decode filter preferences inside collection_cards.comment ([lang|loc|cond])
// since collection_cards in Supabase does not have dedicated condition/language/seller_country columns.
function formatCollectionMetaComment(condition, language, sellerCountry, existingComment = '') {
  let cleanComment = existingComment || '';
  if (cleanComment.startsWith('[')) {
    const closeIdx = cleanComment.indexOf(']');
    if (closeIdx > 1) {
      cleanComment = cleanComment.slice(closeIdx + 1).trim();
    }
  }
  const cond = condition && condition !== 'ALL' ? condition : '';
  const lang = language && language !== 'ALL' ? language : '';
  const loc = sellerCountry && sellerCountry !== 'ALL' ? sellerCountry : '';
  if (!cond && !lang && !loc) {
    return cleanComment || null;
  }
  const prefix = `[${lang}|${loc}|${cond}]`;
  return cleanComment ? `${prefix} ${cleanComment}` : prefix;
}

function hydrateCollectionCardMeta(card) {
  if (!card || typeof card !== 'object') return card;
  if (card.comment && card.comment.startsWith('[')) {
    const closeIdx = card.comment.indexOf(']');
    if (closeIdx > 1) {
      const parts = card.comment.slice(1, closeIdx).split('|');
      if (parts.length >= 3) {
        if (!card.language && parts[0]) card.language = parts[0];
        if (!card.seller_country && parts[1]) card.seller_country = parts[1];
        if (!card.condition && parts[2]) card.condition = parts[2];
      }
    }
  }
  return card;
}

function decodeJWT(token) {
  try {
    const base64Url = token.split('.')[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(atob(base64).split('').map(c => {
      return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));
    return JSON.parse(jsonPayload);
  } catch (e) {
    return null;
  }
}

// Initialize PWA App
async function init() {
  setView('loading');
  
  // Register Supabase auth state change listener to keep extension continuously synced
  try {
    supabase.auth.onAuthStateChange((event, session) => {
      if (session && session.access_token) {
        currentUser = session.user;
        document.dispatchEvent(new CustomEvent('TCG_TRACKER_SYNC_SESSION', {
          detail: { session }
        }));
      }
    });
  } catch (e) {
    console.warn('[PWA Init] Auth state change listener error:', e);
  }

  // 1. Handle OAuth redirect token fragment from Google FIRST (before reading any older localStorage session)
  let handledOAuthRedirect = false;
  if (window.location.hash.includes('access_token=')) {
    try {
      const hashString = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
      const hashParams = new URLSearchParams(hashString);
      const accessToken = hashParams.get('access_token');
      const refreshToken = hashParams.get('refresh_token');

      if (accessToken) {
        const payload = decodeJWT(accessToken);
        if (payload && payload.sub) {
          currentUser = {
            id: payload.sub,
            email: payload.email || 'user@tcg-tracker.local',
            user_metadata: payload.user_metadata || {}
          };

          const sessionObj = {
            access_token: accessToken,
            refresh_token: refreshToken || '',
            user: currentUser,
            expires_at: payload.exp || (Math.floor(Date.now() / 1000) + 3600)
          };

          try {
            localStorage.setItem('sb-api-supabase-auth-token', JSON.stringify(sessionObj));
            localStorage.setItem('tcg_user_session', JSON.stringify(sessionObj));
          } catch (e) {}

          // Hydrate supabase-js client session so authenticated DB writes and auto-refresh work reliably
          if (refreshToken) {
            try {
              const setSessionPromise = supabase.auth.setSession({
                access_token: accessToken,
                refresh_token: refreshToken
              });
              const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(null), 2500));
              const res = await Promise.race([setSessionPromise, timeoutPromise]);
              if (res?.data?.session?.user) {
                currentUser = res.data.session.user;
              }
            } catch (setSessErr) {
              console.warn('[PWA Init] setSession warning:', setSessErr);
            }
          }

          window.history.replaceState(null, '', window.location.pathname + '#/watchlist');

          document.dispatchEvent(new CustomEvent('TCG_TRACKER_SYNC_SESSION', {
            detail: { session: sessionObj }
          }));

          handledOAuthRedirect = true;
        }
      }
    } catch (e) {
      console.warn('Manual OAuth token extraction warning:', e);
    }
  }

  // 2. Verify active Supabase auth session (triggers token auto-refresh if expiring)
  if (!handledOAuthRedirect) {
    try {
      const sessionPromise = supabase.auth.getSession();
      const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve({ data: { session: null } }), 2500));
      const { data: { session } } = await Promise.race([sessionPromise, timeoutPromise]);
      if (session && session.user) {
        currentUser = session.user;
        document.dispatchEvent(new CustomEvent('TCG_TRACKER_SYNC_SESSION', {
          detail: { session }
        }));
      }
    } catch (e) {
      console.warn('[PWA Init] Supabase getSession warning:', e);
    }
  }

  // 3. Fallback: Check local storage for session if Supabase client did not resolve it yet
  if (!currentUser) {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.includes('supabase') || key.includes('auth-token') || key.includes('tcg_user_session'))) {
          const val = localStorage.getItem(key);
          if (val) {
            const parsed = JSON.parse(val);
            if (parsed && parsed.user && parsed.user.id) {
              const jwtExp = parsed.access_token ? decodeJWT(parsed.access_token)?.exp : null;
              const exp = jwtExp || parsed.expires_at;
              const nowSec = Math.floor(Date.now() / 1000);
              if (!exp || exp > nowSec || parsed.refresh_token) {
                currentUser = parsed.user;
                if (parsed.access_token && parsed.refresh_token) {
                  supabase.auth.setSession({
                    access_token: parsed.access_token,
                    refresh_token: parsed.refresh_token
                  }).then(({ data }) => {
                    if (data?.session?.user) {
                      currentUser = data.session.user;
                      document.dispatchEvent(new CustomEvent('TCG_TRACKER_SYNC_SESSION', {
                        detail: { session: data.session }
                      }));
                    }
                  }).catch(() => {});
                } else if (parsed.access_token) {
                  document.dispatchEvent(new CustomEvent('TCG_TRACKER_SYNC_SESSION', {
                    detail: { session: parsed }
                  }));
                }
                break;
              } else {
                localStorage.removeItem(key);
              }
            }
          }
        }
      }
    } catch (e) {}
  }

  // Clean hash fragment if returning from OAuth with error or provider token
  if (window.location.hash.includes('error=') || window.location.hash.includes('provider_token')) {
    try {
      window.history.replaceState(null, '', window.location.pathname + '#/watchlist');
    } catch(e) {}
  }

  // Handle hashchange for back/forward buttons
  window.addEventListener('hashchange', () => {
    const hash = window.location.hash.slice(1) || '/watchlist';
    if (!hash.includes('access_token=')) {
      navigate(hash, false);
    }
  });

  // Listen for live Cardmarket scan completion events pushed from the Chrome Extension
  document.addEventListener('TCG_TRACKER_CM_SCAN_COMPLETED', (event) => {
    const scanEvent = event.detail;
    if (!scanEvent || !scanEvent.ts) return;
    if (latestExternalCmScanEvent && latestExternalCmScanEvent.ts === scanEvent.ts) return;
    latestExternalCmScanEvent = scanEvent;

    if (scanEvent.bulkItemId) {
      bulkReceivedCmScanByItemId.set(scanEvent.bulkItemId, scanEvent);
    }

    // If user is already viewing the Bulk Scan or Stream Overlay tab (e.g. dual monitor / split screen), update immediately
    if (document.visibilityState === 'visible' && currentView === 'dashboard') {
      if (activeDashboardTab === 'bulk-scan') {
        refreshBulkItemsFromExternalCm({ triggerEvent: scanEvent, fromFocusReturn: false });
      } else if (activeDashboardTab === 'stream-overlay' && streamPendingCmRefreshItem) {
        refreshStreamItemFromExternalCm(scanEvent);
      }
    }
  });

  // Auto-refresh collection, watchlist, bulk-scan, and stream overlay when returning to tab
  const refreshDashboardOnFocus = () => {
    if (document.visibilityState === 'hidden') return;
    if (!currentUser || currentView !== 'dashboard') return;

    if (activeDashboardTab === 'bulk-scan') {
      document.dispatchEvent(new CustomEvent('TCG_TRACKER_GET_LAST_CM_SCAN'));
      refreshBulkItemsFromExternalCm({ fromFocusReturn: true });
      return;
    }

    if (activeDashboardTab === 'stream-overlay') {
      document.dispatchEvent(new CustomEvent('TCG_TRACKER_GET_LAST_CM_SCAN'));
      pullCardRatingsFromCloud(currentUser.id).then(() => {
        updateDashboardTabCounts();
        streamOverlayInstance?.render();
      }).catch(() => {});
      if (streamPendingCmRefreshItem) {
        refreshStreamItemFromExternalCm(latestExternalCmScanEvent);
      } else {
        pullLatestStreamQueueFromCloud({ metaOnly: false });
      }
      return;
    }

    if (activeDashboardTab === 'csv-history') {
      pullCsvHistoryFromCloud(currentUser.id).then(() => {
        updateDashboardTabCounts();
        const tabContentWrapper = document.getElementById('dashboard-tab-content');
        if (tabContentWrapper && currentView === 'dashboard' && activeDashboardTab === 'csv-history' && !isCsvHistoryInputFocused(tabContentWrapper)) {
          renderCsvHistoryTab(tabContentWrapper);
        }
      }).catch(() => {});
      return;
    }

    if (activeDashboardTab === 'ratings') {
      pullCardRatingsFromCloud(currentUser.id).then(() => {
        updateDashboardTabCounts();
        const tabContentWrapper = document.getElementById('dashboard-tab-content');
        if (tabContentWrapper && currentView === 'dashboard' && activeDashboardTab === 'ratings') {
          renderRatingsTab(tabContentWrapper);
        }
      }).catch(() => {});
      return;
    }

    if (activeDashboardTab === 'card-types') {
      pullCardTypesFromCloud(currentUser.id).then(() => {
        updateDashboardTabCounts();
        const tabContentWrapper = document.getElementById('dashboard-tab-content');
        if (
          tabContentWrapper &&
          currentView === 'dashboard' &&
          activeDashboardTab === 'card-types' &&
          !isCsvHistoryInputFocused(tabContentWrapper)
        ) {
          renderCardTypesTab(tabContentWrapper);
        }
      }).catch(() => {});
      return;
    }

    if (isBackgroundFetching) return;
    if (Date.now() - lastDataFetchTime < 3000) return;

    isBackgroundFetching = true;
    Promise.all([fetchMarkedCards(), fetchCollectionCards()])
      .then(() => {
        lastDataFetchTime = Date.now();
        isBackgroundFetching = false;
        updateDashboardTabCounts();
        const tabContentWrapper = document.getElementById('dashboard-tab-content');
        if (tabContentWrapper && currentView === 'dashboard') {
          if (activeDashboardTab === 'watchlist') {
            renderWatchlistTab(tabContentWrapper);
          } else if (activeDashboardTab === 'collection') {
            renderCollectionTab(tabContentWrapper);
          }
        }
      })
      .catch(() => {
        isBackgroundFetching = false;
      });
  };
  document.addEventListener('visibilitychange', refreshDashboardOnFocus);
  window.addEventListener('focus', refreshDashboardOnFocus);

  // If user is logged in, load dashboard or current route
  if (currentUser) {
    if (window.location.href.includes('from=extension')) {
      showToast('Erfolgreich in der Extension angemeldet! Du kannst diesen Tab schließen.');
    }
    loadCachedUserData(currentUser.id);
    let currentPath = window.location.hash.slice(1) || '/watchlist';
    if (currentPath.includes('access_token=') || currentPath.includes('error=') || currentPath.includes('provider_token') || currentPath === '/login' || currentPath === '/') {
      currentPath = '/watchlist';
    }
    navigate(currentPath, false);
    return;
  }

  // Safety fallback
  navigate('/login', false);
}

async function fetchBulkPriceHistory(cardIds) {
  if (!cardIds || cardIds.length === 0) return [];
  const validIds = Array.from(new Set(cardIds.filter(id => id && typeof id === 'string')));
  if (validIds.length === 0) return [];

  const chunkSize = 20;
  const results = [];
  for (let i = 0; i < validIds.length; i += chunkSize) {
    const chunk = validIds.slice(i, i + chunkSize);
    try {
      const encodedChunk = chunk.map(id => `"${id.replace(/"/g, '""')}"`).join(',');
      const url = `${SUPABASE_URL}/rest/v1/price_history?select=card_id,price,comment,scanned_at&card_id=in.(${encodeURIComponent(encodedChunk)})&order=scanned_at.asc`;
      
      const resp = await fetch(url, {
        headers: {
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
        },
        credentials: 'omit',
        signal: AbortSignal.timeout(6000)
      });

      if (resp.ok) {
        const data = await resp.json();
        if (data) results.push(...data);
      }
    } catch (e) {
      console.error('Chunked price_history fetch exception:', e);
    }
  }
  return results;
}

async function fetchBulkCardImages(cardIds) {
  if (!cardIds || cardIds.length === 0) return [];
  
  const allSearchIds = new Set();
  for (const rawId of cardIds) {
    if (!rawId || typeof rawId !== 'string') continue;
    const clean = rawId.replace(/^\/+/, '');
    if (clean) {
      allSearchIds.add(clean);
      allSearchIds.add('/' + clean);
    }
  }

  const validIds = Array.from(allSearchIds);
  if (validIds.length === 0) return [];

  const chunkSize = 20;
  const results = [];
  for (let i = 0; i < validIds.length; i += chunkSize) {
    const chunk = validIds.slice(i, i + chunkSize);
    try {
      const encodedChunk = chunk.map(id => `"${id.replace(/"/g, '""')}"`).join(',');
      const url = `${SUPABASE_URL}/rest/v1/card_images?select=card_id,image_url&card_id=in.(${encodeURIComponent(encodedChunk)})`;

      const resp = await fetch(url, {
        headers: {
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
        },
        credentials: 'omit',
        signal: AbortSignal.timeout(6000)
      });

      if (resp.ok) {
        const data = await resp.json();
        if (data) results.push(...data);
      }
    } catch (e) {
      console.error('Chunked card_images fetch exception:', e);
    }
  }
  return results;
}

// Fetch collection cards for active user
async function fetchCollectionCards() {
  if (!currentUser) return;
  try {
    let listData = [];
    const url = `${SUPABASE_URL}/rest/v1/collection_cards?select=*&user_id=eq.${encodeURIComponent(currentUser.id)}&order=created_at.desc`;
    try {
      const resp = await fetch(url, {
        headers: {
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
        },
        credentials: 'omit',
        signal: AbortSignal.timeout(6000)
      });
      if (resp.ok) {
        listData = await resp.json();
      }
    } catch (fErr) {}

    if (Array.isArray(listData)) {
      listData.forEach(hydrateCollectionCardMeta);
    }

    const cardIds = (listData || []).map(c => c.card_id);
    if (cardIds.length > 0) {
      try {
        const globalImages = await fetchBulkCardImages(cardIds);
        const imageMap = new Map();
        if (globalImages) {
          for (const img of globalImages) {
            if (img.card_id && img.image_url) {
              const clean = img.card_id.replace(/^\/+/, '');
              imageMap.set(img.card_id, img.image_url);
              imageMap.set(clean, img.image_url);
              imageMap.set('/' + clean, img.image_url);
              imageMap.set(clean.toLowerCase(), img.image_url);
              imageMap.set(('/' + clean).toLowerCase(), img.image_url);
            }
          }
        }

        for (const card of listData) {
          const cleanId = (card.card_id || '').replace(/^\/+/, '');
          const freshUrl = imageMap.get(card.card_id) ||
                           imageMap.get(cleanId) ||
                           imageMap.get('/' + cleanId) ||
                           imageMap.get(cleanId.toLowerCase());

          if (freshUrl) {
            card.image_url = freshUrl;
            setCachedCardImage(card.card_id, freshUrl);
          } else {
            card.image_url = getCachedCardImage(card.card_id) || card.image_url || null;
          }
        }

      } catch (err) {
        console.error('Error fetching global card images for collection:', err.message);
      }

      // Bulk fetch price history for all cards
      try {
        const priceData = await fetchBulkPriceHistory(cardIds);

        if (priceData) {
          const historyMap = {};
          const latestPrices = {};
          const historyPoints = [];

          for (const row of priceData) {
            if (!historyMap[row.card_id]) {
              historyMap[row.card_id] = [];
            }
            historyMap[row.card_id].push(parseHistoryItem(row));

            // Track cumulative collection value at this time point
            latestPrices[row.card_id] = parseFloat(row.price);
            const currentTotal = Object.values(latestPrices).reduce((sum, p) => sum + p, 0);
            if (row.scanned_at) {
              historyPoints.push({
                scanned_at: row.scanned_at,
                value: currentTotal
              });
            }
          }

          // Downsample to daily points for smooth rendering
          const dayMap = {};
          for (const pt of historyPoints) {
            const dayStr = new Date(pt.scanned_at).toISOString().split('T')[0];
            dayMap[dayStr] = pt; // keep the latest cumulative point of that day
          }
          const sortedDays = Object.keys(dayMap).sort();
          collectionValueHistory = sortedDays.map(day => dayMap[day]);

          for (const card of listData) {
            const history = historyMap[card.card_id] || [];
            if (history.length > 0) {
              const latest = history[history.length - 1];
              const baseline = history[0];
              card.latest_price = latest.price;
              card.baseline_price = baseline.price;
              card.diff_percent = baseline.price > 0 ? ((latest.price - baseline.price) / baseline.price) * 100 : 0;

              // Fallback image url from history if still missing
              if (!card.image_url) {
                for (let i = history.length - 1; i >= 0; i--) {
                  if (history[i].imageUrl) {
                    card.image_url = history[i].imageUrl;
                    setCachedCardImage(card.card_id, card.image_url);
                    break;
                  }
                }
              }
            } else {
              card.latest_price = null;
              card.baseline_price = null;
              card.diff_percent = 0;
            }
          }
        }
      } catch (err) {
        console.error('Error fetching collection bulk prices:', err.message);
      }
    }

    collectionCards = listData;
    saveCachedUserData(currentUser?.id);
  } catch (err) {
    console.error('Error loading collection cards:', err.message);
  }
}

// Fetch bookmarked cards for active user
async function fetchMarkedCards() {
  if (!currentUser) return;
  try {
    let listData = [];
    const url = `${SUPABASE_URL}/rest/v1/marked_cards?select=id,card_id,tcg,comment,target_price,condition,language,seller_country,created_at&user_id=eq.${encodeURIComponent(currentUser.id)}&order=created_at.desc`;
    try {
      const resp = await fetch(url, {
        headers: {
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
        },
        credentials: 'omit',
        signal: AbortSignal.timeout(6000)
      });
      if (resp.ok) {
        listData = await resp.json();
      }
    } catch (fErr) {}
    
    // Purge legacy per-card STREAM_* rows ONLY (NEVER delete '__STREAM_QUEUE__' cloud sync record!)
    try {
      const hasLegacyStreamRows = (listData || []).some(
        (item) => item.card_id && item.card_id.startsWith('STREAM_')
      );
      if (hasLegacyStreamRows) {
        supabase
          .from('marked_cards')
          .delete()
          .eq('user_id', currentUser.id)
          .ilike('card_id', 'STREAM_%')
          .neq('card_id', '__STREAM_QUEUE__')
          .then(() => {})
          .catch(err => console.warn('Purge legacy stream rows warning:', err?.message || err));
      }
    } catch (purgeErr) {}


    listData = (listData || []).filter((item) => !isInternalMarkedRecord(item));
    const orderKey = `watchlist_order_${currentUser.id}`;
    let savedOrder = [];
    try {
      savedOrder = JSON.parse(localStorage.getItem(orderKey) || '[]');
    } catch (e) {}

    if (savedOrder.length > 0) {
      listData.sort((a, b) => {
        const idxA = savedOrder.indexOf(a.card_id);
        const idxB = savedOrder.indexOf(b.card_id);
        if (idxA === -1 && idxB === -1) return 0;
        if (idxA === -1) return 1;
        if (idxB === -1) return -1;
        return idxA - idxB;
      });
    }

    const cardIds = listData.map(c => c.card_id);
    if (cardIds.length > 0) {
      try {
        const globalImages = await fetchBulkCardImages(cardIds);
        const imageMap = new Map();
        if (globalImages) {
          for (const img of globalImages) {
            if (img.card_id && img.image_url) {
              const clean = img.card_id.replace(/^\/+/, '');
              imageMap.set(img.card_id, img.image_url);
              imageMap.set(clean, img.image_url);
              imageMap.set('/' + clean, img.image_url);
              imageMap.set(clean.toLowerCase(), img.image_url);
              imageMap.set(('/' + clean).toLowerCase(), img.image_url);
            }
          }
        }

        for (const card of listData) {
          const cleanId = (card.card_id || '').replace(/^\/+/, '');
          const freshUrl = imageMap.get(card.card_id) ||
                           imageMap.get(cleanId) ||
                           imageMap.get('/' + cleanId) ||
                           imageMap.get(cleanId.toLowerCase());

          if (freshUrl) {
            card.image_url = freshUrl;
            setCachedCardImage(card.card_id, freshUrl);
          } else {
            card.image_url = getCachedCardImage(card.card_id) || card.image_url || null;
          }
        }

      } catch (err) {
        console.error('Error fetching global card images:', err.message);
      }

      // Bulk fetch price history for all cards
      try {
        const priceData = await fetchBulkPriceHistory(cardIds);

        if (priceData) {
          const historyMap = {};
          for (const row of priceData) {
            if (!historyMap[row.card_id]) {
              historyMap[row.card_id] = [];
            }
            historyMap[row.card_id].push(parseHistoryItem(row));
          }

          for (const card of listData) {
            const history = historyMap[card.card_id] || [];
            if (history.length > 0) {
              const latest = history[history.length - 1];
              const baseline = history[0];
              card.latest_price = latest.price;
              card.baseline_price = baseline.price;
              card.diff_percent = baseline.price > 0 ? ((latest.price - baseline.price) / baseline.price) * 100 : 0;

              // Fallback image url from history
              if (!card.image_url) {
                for (let i = history.length - 1; i >= 0; i--) {
                  if (history[i].imageUrl) {
                    card.image_url = history[i].imageUrl;
                    break;
                  }
                }
              }
            } else {
              card.latest_price = null;
              card.baseline_price = null;
              card.diff_percent = 0;
            }
          }
        }
      } catch (err) {
        console.error('Error fetching bulk prices:', err.message);
      }
    }

    markedCards = listData;
    saveCachedUserData(currentUser?.id);
  } catch (err) {
    console.error('Error loading bookmarks:', err.message);
  }
}

// Hash-based routing navigation helper
async function navigate(path, pushState = true) {
  const hash = path || '/watchlist';
  const queryIdx = hash.indexOf('?');
  const pathname = queryIdx === -1 ? hash : hash.slice(0, queryIdx);
  const search = queryIdx === -1 ? '' : hash.slice(queryIdx);
  const searchParams = new URLSearchParams(search);

  if (pushState) {
    try {
      if (window.location.hash !== '#' + hash) {
        window.history.pushState(null, '', '#' + hash);
      }
    } catch(e) {
      window.location.hash = hash;
    }
  }
  
  if (pathname === '/login') {
    await setView('login');
    return;
  }
  
  if (!currentUser) {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (session && session.user) {
        currentUser = session.user;
        document.dispatchEvent(new CustomEvent('TCG_TRACKER_SYNC_SESSION', {
          detail: { session }
        }));
      }
    } catch (e) {}

    if (!currentUser) {
      try {
        const rawStored = localStorage.getItem('tcg_user_session') || localStorage.getItem('sb-api-supabase-auth-token');
        if (rawStored) {
          const parsedStored = JSON.parse(rawStored);
          if (parsedStored && parsedStored.user && parsedStored.user.id) {
            currentUser = parsedStored.user;
          }
        }
      } catch (e) {}
    }

    if (!currentUser) {
      await setView('login');
      return;
    }
  }

  // Navigate to dashboard tabs instantly
  if (
    pathname === '/' ||
    pathname === '/watchlist' ||
    pathname === '/analytics' ||
    pathname === '/collection' ||
    pathname === '/bulk-scan' ||
    pathname === '/csv-history' ||
    pathname === '/ratings' ||
    pathname === '/card-types' ||
    pathname === '/stream-overlay'
  ) {
    if (pathname === '/analytics' || pathname === '/search') {
      activeDashboardTab = 'analytics';
      lastOriginScreen = 'analytics';
    } else if (pathname === '/collection') {
      activeDashboardTab = 'collection';
      lastOriginScreen = 'collection';
    } else if (pathname === '/bulk-scan') {
      activeDashboardTab = 'bulk-scan';
      lastOriginScreen = 'bulk-scan';
    } else if (pathname === '/csv-history') {
      activeDashboardTab = 'csv-history';
      lastOriginScreen = 'csv-history';
    } else if (pathname === '/ratings') {
      activeDashboardTab = 'ratings';
      lastOriginScreen = 'ratings';
    } else if (pathname === '/card-types') {
      activeDashboardTab = 'card-types';
      lastOriginScreen = 'card-types';
    } else if (pathname === '/stream-overlay') {
      activeDashboardTab = 'stream-overlay';
      lastOriginScreen = 'stream-overlay';
    } else {
      activeDashboardTab = 'watchlist';
      lastOriginScreen = 'watchlist';
    }
    
    if (pathname !== '/stream-overlay') {
      stopStreamSyncPolling();
      if (streamOverlayInstance) {
        streamOverlayInstance.destroy();
        streamOverlayInstance = null;
      }
    }

    const now = Date.now();
    const isCacheStale = now - lastDataFetchTime > 15000;
    const isMemoryEmpty =
      (activeDashboardTab === 'collection' && collectionCards.length === 0) ||
      (activeDashboardTab === 'watchlist' && markedCards.length === 0) ||
      (markedCards.length === 0 && collectionCards.length === 0);
    const shouldFetch = isMemoryEmpty || isCacheStale;

    if (shouldFetch) {
      isBackgroundFetching = true;
    }

    const existingTabWrapper = document.getElementById('dashboard-tab-content');
    if (currentView === 'dashboard' && existingTabWrapper) {
      // Highlight active tab button
      document.querySelectorAll('.cm-landing-btn').forEach(btn => btn.classList.remove('active'));
      const activeBtn = document.getElementById(`btn-tab-${activeDashboardTab}`);
      if (activeBtn) activeBtn.classList.add('active');
      updateDashboardTabCounts();

      existingTabWrapper.innerHTML = '';
      if (activeDashboardTab === 'watchlist') {
        renderWatchlistTab(existingTabWrapper);
      } else if (activeDashboardTab === 'collection') {
        renderCollectionTab(existingTabWrapper);
      } else if (activeDashboardTab === 'bulk-scan') {
        renderBulkScanTab(existingTabWrapper);
      } else if (activeDashboardTab === 'csv-history') {
        renderCsvHistoryTab(existingTabWrapper);
      } else if (activeDashboardTab === 'ratings') {
        renderRatingsTab(existingTabWrapper);
      } else if (activeDashboardTab === 'card-types') {
        renderCardTypesTab(existingTabWrapper);
      } else if (activeDashboardTab === 'stream-overlay') {
        renderStreamOverlayTab(existingTabWrapper);
      } else {
        await renderAnalyticsTab(existingTabWrapper);
      }
    } else {
      await setView('dashboard');
    }

    if (shouldFetch) {
      if (markedCards.length === 0 && collectionCards.length === 0) {
        showLoadingProgress(true);
      }

      Promise.all([
        fetchMarkedCards(),
        fetchCollectionCards(),
        pullCsvHistoryFromCloud(currentUser.id),
        pullCardRatingsFromCloud(currentUser.id),
        pullCardTypesFromCloud(currentUser.id)
      ]).then(() => {
        lastDataFetchTime = Date.now();
        showLoadingProgress(false);
        isBackgroundFetching = false;
        updateDashboardTabCounts();
        syncLocalImageCacheToCloud();

        const tabContentWrapper = document.getElementById('dashboard-tab-content');
        if (tabContentWrapper && currentView === 'dashboard') {
          if (activeDashboardTab === 'watchlist') {
            renderWatchlistTab(tabContentWrapper);
          } else if (activeDashboardTab === 'collection') {
            renderCollectionTab(tabContentWrapper);
          } else if (activeDashboardTab === 'bulk-scan') {
            renderBulkScanTab(tabContentWrapper);
          } else if (activeDashboardTab === 'csv-history') {
            if (!isCsvHistoryInputFocused(tabContentWrapper)) {
              renderCsvHistoryTab(tabContentWrapper);
            }
          } else if (activeDashboardTab === 'ratings') {
            renderRatingsTab(tabContentWrapper);
          } else if (activeDashboardTab === 'card-types') {
            if (!isCsvHistoryInputFocused(tabContentWrapper)) {
              renderCardTypesTab(tabContentWrapper);
            }
          } else if (activeDashboardTab === 'stream-overlay') {
            streamOverlayInstance?.render();
          }
        }
      }).catch(err => {
        showLoadingProgress(false);
        isBackgroundFetching = false;
        console.error('Background data update failed:', err);
      });
    }
  } else if (pathname === '/detail') {
    const cardId = searchParams.get('card_id');
    const tcg = searchParams.get('tcg');
    if (cardId && tcg) {
      await loadCardDetails(cardId, tcg, false);
    } else {
      await navigate('/watchlist', false);
    }
  } else {
    // Fallback
    await navigate('/watchlist', false);
  }
}

// Main View Router
async function setView(view) {
  cleanupDetailKeydownListener();
  currentView = view;
  await render();

  if (view !== 'loading') {
    const widget = document.getElementById('cache-recovery-widget');
    if (widget) widget.style.display = 'none';
  }
}

async function render() {
  const app = document.getElementById('app');
  if (!app) return;
  app.innerHTML = '';

  let viewEl = null;

  try {
    if (currentView === 'loading') {
      viewEl = document.createElement('div');
      viewEl.className = 'spinner-box';
      viewEl.innerHTML = `
        <div class="spinner"></div>
        <p>Verbindung wird hergestellt...</p>
      `;
      app.appendChild(viewEl);
    } else if (currentView === 'login') {
      viewEl = renderLogin(app);
    } else if (currentView === 'dashboard') {
      viewEl = await renderDashboard(app);
    } else if (currentView === 'detail') {
      viewEl = renderDetail(app);
    }
  } catch (renderErr) {
    console.error('Fatal rendering error in view [' + currentView + ']:', renderErr);
    viewEl = document.createElement('div');
    viewEl.className = 'glass-panel';
    viewEl.style.cssText = 'max-width: 420px; margin: 60px auto; padding: 24px; text-align: center; color: #fff; font-family: -apple-system, sans-serif;';
    viewEl.innerHTML = `
      <h3 style="color: #ef4444; margin-bottom: 12px; font-size: 1.1rem;">Anzeigefehler aufgetreten</h3>
      <button onclick="window.location.hash='#/watchlist'; window.location.reload();" class="btn btn-primary" style="margin: 0 auto;">
        Zur Watchlist zurückkehren
      </button>
    `;
    app.appendChild(viewEl);
  }

  if (viewEl) {
    safeAnimate(viewEl, { opacity: [0, 1], y: [15, 0] }, { duration: 0.28, ease: "easeOut" });
  }
}

// RENDER: Login panel
function renderLogin(container) {
  const div = document.createElement('div');
  div.className = 'login-panel';
  div.innerHTML = `
    <img class="login-logo" src="/logo.png" alt="Logo">
    <h1 class="login-title">TCG Card Tracker</h1>
    <p class="login-desc">Melde dich mit deinem Account an, um deine Merkliste zu synchronisieren und Preisverläufe abzufragen.</p>
    <button id="btn-login" class="gsi-material-button">
      <div class="gsi-material-button-state"></div>
      <div class="gsi-material-button-content-wrapper">
        <div class="gsi-material-button-icon">
          <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" xmlns:xlink="http://www.w3.org/1999/xlink" style="display: block;">
            <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"></path>
            <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"></path>
            <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"></path>
            <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"></path>
            <path fill="none" d="M0 0h48v48H0z"></path>
          </svg>
        </div>
        <span class="gsi-material-button-contents">Sign in with Google</span>
        <span style="display: none;">Sign in with Google</span>
      </div>
    </button>
    <div style="margin-top: 16px; text-align: center;">
      <button id="btn-reset-session" style="
        background: none;
        border: none;
        color: var(--text-muted);
        font-size: 0.78rem;
        cursor: pointer;
        text-decoration: underline;
        opacity: 0.7;
      ">Browser-Cache & Login-Session zurücksetzen</button>
    </div>
  `;
  container.appendChild(div);

  div.querySelector('#btn-reset-session').addEventListener('click', () => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch (e) {}
    window.location.reload();
  });

  div.querySelector('#btn-login').addEventListener('click', async () => {
    try {
      // Clear leftover auth tokens before initiating Google login
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (key && (key.includes('supabase') || key.includes('auth-token') || key === 'tcg_user_session')) {
            localStorage.removeItem(key);
          }
        }
      } catch (e) {}

      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin,
          queryParams: {
            prompt: 'select_account'
          }
        }
      });
      if (error) throw error;
    } catch (err) {
      console.warn('Google login error, performing direct OAuth redirect fallback:', err);
      const authUrl = `${SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(window.location.origin)}`;
      window.location.href = authUrl;
    }
  });
  return div;
}

function showLogoutModal() {
  const modal = document.createElement('div');
  modal.className = 'custom-modal-overlay';
  modal.innerHTML = `
    <div class="custom-modal">
      <h3 style="margin-top: 0; color: #ffffff; font-size: 1.1rem; font-weight: 600;">Abmelden</h3>
      <p style="color: var(--text-secondary); font-size: 0.875rem; line-height: 1.5; margin: 4px 0 16px 0;">
        Möchtest du dich abmelden oder den Google-Account wechseln?
      </p>
      <div style="display: flex; flex-direction: column; gap: 8px;">
        <button id="modal-btn-switch" class="btn btn-primary">Google-Account wechseln</button>
        <button id="modal-btn-logout" class="btn btn-destructive">Ausloggen</button>
        <button id="modal-btn-cancel" class="btn btn-secondary">Abbrechen</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  // Close animation helper
  const closeModal = () => {
    try {
      safeAnimate(modal, { opacity: [1, 0] }, { duration: 0.2 });
    } catch (e) {}
    setTimeout(() => modal.remove(), 200);
  };

  // Animate in
  safeAnimate(modal, { opacity: [0, 1] }, { duration: 0.2 });
  safeAnimate(modal.querySelector('.custom-modal'), { transform: ['scale(0.95)', 'scale(1)'] }, { duration: 0.2, ease: "easeOut" });

  modal.querySelector('#modal-btn-cancel').addEventListener('click', closeModal);

  modal.querySelector('#modal-btn-logout').addEventListener('click', async () => {
    closeModal();
    try {
      await supabase.auth.signOut();
    } catch (e) {}
    try {
      localStorage.removeItem('sb-api-supabase-auth-token');
      localStorage.removeItem('tcg_user_session');
    } catch (e) {}
    resetStreamQueueState();
    currentUser = null;
    markedCards = [];
    collectionCards = [];
    collectionValueHistory = [];
    lastDataFetchTime = 0;
    navigate('/login');
  });

  modal.querySelector('#modal-btn-switch').addEventListener('click', async () => {
    closeModal();
    try {
      await supabase.auth.signOut();
    } catch (e) {}
    try {
      localStorage.removeItem('sb-api-supabase-auth-token');
      localStorage.removeItem('tcg_user_session');
    } catch (e) {}
    resetStreamQueueState();
    currentUser = null;
    markedCards = [];
    collectionCards = [];
    collectionValueHistory = [];
    lastDataFetchTime = 0;
    // Re-auth immediately with prompt selector
    await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: window.location.origin,
        queryParams: {
          prompt: 'select_account'
        }
      }
    });
  });

  // Close on clicking overlay background
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      closeModal();
    }
  });
}

function updateDashboardTabCounts() {
  const btnWatchlist = document.getElementById('btn-tab-watchlist');
  if (btnWatchlist) {
    const labelNode = document.getElementById('tab-count-watchlist');
    if (labelNode) {
      labelNode.textContent = `Watchlist (${markedCards.length})`;
    }
  }
  const btnCollection = document.getElementById('btn-tab-collection');
  if (btnCollection) {
    const labelNode = document.getElementById('tab-count-collection');
    if (labelNode) {
      labelNode.textContent = `Collection (${collectionCards.length})`;
    }
  }
  const csvLabelNode = document.getElementById('tab-count-csv-history');
  if (csvLabelNode) {
    const count = getCsvHistoryEntries().length;
    csvLabelNode.textContent = count > 0 ? `CSV-Verlauf (${count})` : 'CSV-Verlauf';
  }
  const ratingsLabelNode = document.getElementById('tab-count-ratings');
  if (ratingsLabelNode) {
    const count = getAllCardRatings().length;
    ratingsLabelNode.textContent = count > 0 ? `Bewertungen (${count})` : 'Bewertungen';
  }
  const cardTypesLabelNode = document.getElementById('tab-count-card-types');
  if (cardTypesLabelNode) {
    const count = getCardTypes().length;
    cardTypesLabelNode.textContent = count > 0 ? `Kartentypen (${count})` : 'Kartentypen';
  }
}

// RENDER: Dashboard Panel
async function renderDashboard(container) {
  // Always derive activeDashboardTab from URL hash
  const currentHash = window.location.hash.slice(1) || '/watchlist';
  if (currentHash.includes('collection')) {
    activeDashboardTab = 'collection';
  } else if (currentHash.includes('analytics')) {
    activeDashboardTab = 'analytics';
  } else if (currentHash.includes('bulk-scan')) {
    activeDashboardTab = 'bulk-scan';
  } else if (currentHash.includes('csv-history')) {
    activeDashboardTab = 'csv-history';
  } else if (currentHash.includes('ratings')) {
    activeDashboardTab = 'ratings';
  } else if (currentHash.includes('card-types')) {
    activeDashboardTab = 'card-types';
  } else if (currentHash.includes('stream-overlay')) {
    activeDashboardTab = 'stream-overlay';
  } else {
    activeDashboardTab = 'watchlist';
  }

  const wrapper = document.createElement('div');
  wrapper.className = 'dashboard-wrapper';
  container.appendChild(wrapper);

  const header = document.createElement('header');
  header.className = 'app-header';
  header.innerHTML = `
    <div class="header-logo">
      <img src="/logo.png" alt="Logo">
      <span class="header-title">TCG Card Tracker</span>
    </div>
    <div style="display: flex; align-items: center; gap: 12px;">
      <span class="header-user-email" style="font-size: 0.8rem; color: var(--text-muted); font-weight: 500;">
        ${currentUser ? currentUser.email : ''}
      </span>
      <button id="btn-logout" class="btn-logout" title="Ausloggen">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
        </svg>
      </button>
    </div>
  `;
  wrapper.appendChild(header);

  header.querySelector('#btn-logout').addEventListener('click', () => {
    showLogoutModal();
  });

  // Search Container (Quick Search is always persistent at the top)
  const searchSection = document.createElement('div');
  searchSection.className = 'search-container';
  searchSection.innerHTML = `
    <div class="search-input-wrapper">
      <input type="text" id="inp-search" class="search-input" placeholder="Kartennummer oder Name suchen..." autocomplete="off" value="${activeSearchQuery}">
      <button id="btn-search-submit" class="btn-search-submit" title="Suchen">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
        <span>Suchen</span>
      </button>
    </div>
    <div id="search-results" class="search-results-overlay" style="display: none;"></div>
  `;
  wrapper.appendChild(searchSection);

  const inpSearch = searchSection.querySelector('#inp-search');
  const btnSearchSubmit = searchSection.querySelector('#btn-search-submit');
  const divResults = searchSection.querySelector('#search-results');

  const executeSearch = () => {
    clearTimeout(searchTimeout);
    divResults.style.display = 'none';
    activeSearchQuery = inpSearch.value.trim();
    renderActiveTab();
  };

  inpSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      executeSearch();
    }
  });

  btnSearchSubmit.addEventListener('click', () => {
    executeSearch();
  });

  // Handle Search Input Typing
  let searchTimeout = null;
  inpSearch.addEventListener('input', () => {
    clearTimeout(searchTimeout);
    const query = inpSearch.value.trim();

    if (query === '') {
      divResults.style.display = 'none';
      if (activeSearchQuery !== '') {
        activeSearchQuery = '';
        renderActiveTab();
      }
      return;
    }

    searchTimeout = setTimeout(async () => {
      divResults.style.display = 'block';
      divResults.innerHTML = `
        <div class="spinner-box" style="min-height: 120px; padding: 20px;">
          <div class="spinner"></div>
        </div>
      `;

      try {
        const { data, error } = await supabase
          .from('price_history')
          .select('card_id, tcg, comment')
          .ilike('card_id', `%${query}%`)
          .limit(20);

        if (error) throw error;

        const uniqueCards = [];
        const seen = new Set();
        for (const row of data || []) {
          if (!seen.has(row.card_id)) {
            seen.add(row.card_id);
            const parsed = parseHistoryItem(row);
            uniqueCards.push({
              card_id: row.card_id,
              tcg: row.tcg,
              imageUrl: parsed.imageUrl
            });
          }
        }

        // Enrich uniqueCards with global custom images
        try {
          const cids = uniqueCards.map(c => c.card_id);
          if (cids.length > 0) {
            const encodedCardIds = cids.map(id => encodeURIComponent(id)).join(',');
            const { data: imgData } = await supabase
              .from('card_images')
              .select('card_id, image_url')
              .or(`card_id.in.(${encodedCardIds})`);

            if (imgData && imgData.length > 0) {
              const imgMap = {};
              for (const item of imgData) {
                imgMap[item.card_id] = item.image_url;
              }
              for (const card of uniqueCards) {
                if (imgMap[card.card_id]) {
                  card.imageUrl = imgMap[card.card_id];
                }
              }
            }
          }
        } catch (e) {}

        if (uniqueCards.length === 0) {
          divResults.innerHTML = `
            <div style="padding: 16px; text-align: center; color: var(--text-muted); font-size: 0.88rem;">
              Keine Karten gefunden für "${query}"
            </div>
          `;
          return;
        }

        divResults.innerHTML = `
          <div class="search-results-list">
            ${uniqueCards.map(c => `
              <div class="search-result-item" data-card-id="${c.card_id}" data-tcg="${c.tcg}">
                <div class="search-result-img">
                  ${c.imageUrl ? `<img src="${c.imageUrl}" alt="${c.card_id}" loading="lazy">` : `<div class="search-result-img-placeholder">TCG</div>`}
                </div>
                <div class="search-result-info">
                  <div class="search-result-title">${c.card_id}</div>
                  <div class="search-result-sub">${c.tcg ? c.tcg.toUpperCase() : ''}</div>
                </div>
              </div>
            `).join('')}
          </div>
        `;

        divResults.querySelectorAll('.search-result-item').forEach(el => {
          el.addEventListener('click', () => {
            const cardId = el.dataset.cardId;
            const tcg = el.dataset.tcg;
            divResults.style.display = 'none';
            inpSearch.value = '';
            activeSearchQuery = '';
            navigate(`/detail?card_id=${encodeURIComponent(cardId)}&tcg=${encodeURIComponent(tcg)}`);
          });
        });

      } catch (err) {
        console.error('Quick search error:', err);
        divResults.innerHTML = `
          <div style="padding: 16px; text-align: center; color: var(--text-danger); font-size: 0.88rem;">
            Suchfehler: ${err.message}
          </div>
        `;
      }
    }, 300);
  });

  // Hide search overlay on click outside
  document.addEventListener('click', (e) => {
    if (!searchSection.contains(e.target)) {
      divResults.style.display = 'none';
    }
  });

  // Render 3 Landing Buttons for Tab toggles below the search input
  const buttonsSection = document.createElement('div');
  buttonsSection.className = 'cm-landing-buttons-container';
  buttonsSection.innerHTML = `
    <div class="cm-landing-buttons">
      <button id="btn-tab-watchlist" class="cm-landing-btn ${activeDashboardTab === 'watchlist' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M11.48 3.499c.151-.377.728-.377.879 0l2.09 5.011 5.4 1.018a.5.5 0 01.29.839l-3.834 3.738 1.05 5.378a.5.5 0 01-.707.567L12 17.766l-4.664 2.483a.5.5 0 01-.707-.567l1.05-5.378-3.834-3.738a.5.5 0 01.29-.839l5.4-1.018 2.09-5.011z" />
        </svg>
        <span id="tab-count-watchlist">Watchlist (${markedCards.length})</span>
      </button>
      <button id="btn-tab-collection" class="cm-landing-btn ${activeDashboardTab === 'collection' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" style="width: 14px; height: 14px;">
          <rect x="3" y="3" width="12" height="12" rx="2" />
          <path d="M9 15v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2" />
        </svg>
        <span id="tab-count-collection">Collection (${collectionCards.length})</span>
      </button>
      <button id="btn-tab-analytics" class="cm-landing-btn ${activeDashboardTab === 'analytics' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
        </svg>
        Analytics
      </button>
      <button id="btn-tab-bulk-scan" class="cm-landing-btn ${activeDashboardTab === 'bulk-scan' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" style="width: 14px; height: 14px;" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
        </svg>
        Bulk Scan / CSV
      </button>
      <button id="btn-tab-csv-history" class="cm-landing-btn ${activeDashboardTab === 'csv-history' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" style="width: 14px; height: 14px;" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <span id="tab-count-csv-history">${getCsvHistoryEntries().length > 0 ? `CSV-Verlauf (${getCsvHistoryEntries().length})` : 'CSV-Verlauf'}</span>
      </button>
      <button id="btn-tab-ratings" class="cm-landing-btn ${activeDashboardTab === 'ratings' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" style="width: 14px; height: 14px;" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M14 9V5a3 3 0 00-3-3l-4 9v11h11.28a2 2 0 002-1.7l1.38-9a2 2 0 00-2-2.3H14zM7 22H4a2 2 0 01-2-2v-7a2 2 0 012-2h3" />
        </svg>
        <span id="tab-count-ratings">${getAllCardRatings().length > 0 ? `Bewertungen (${getAllCardRatings().length})` : 'Bewertungen'}</span>
      </button>
      <button id="btn-tab-card-types" class="cm-landing-btn ${activeDashboardTab === 'card-types' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" style="width: 14px; height: 14px;" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M7 7h.01M3 11V5a2 2 0 012-2h6l9 9a2 2 0 010 2.828l-5.172 5.172a2 2 0 01-2.828 0L3 11z" />
        </svg>
        <span id="tab-count-card-types">${getCardTypes().length > 0 ? `Kartentypen (${getCardTypes().length})` : 'Kartentypen'}</span>
      </button>
      <button id="btn-tab-stream-overlay" class="cm-landing-btn ${activeDashboardTab === 'stream-overlay' ? 'active' : ''}">
        <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" style="width: 14px; height: 14px;" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 18h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
        </svg>
        Stream Overlay
      </button>
    </div>
  `;
  wrapper.appendChild(buttonsSection);

  // Sub-container for active tab
  const tabContentWrapper = document.createElement('div');
  tabContentWrapper.id = 'dashboard-tab-content';
  wrapper.appendChild(tabContentWrapper);

  const btnWatchlist = buttonsSection.querySelector('#btn-tab-watchlist');
  const btnCollection = buttonsSection.querySelector('#btn-tab-collection');
  const btnAnalytics = buttonsSection.querySelector('#btn-tab-analytics');
  const btnBulkScan = buttonsSection.querySelector('#btn-tab-bulk-scan');
  const btnCsvHistory = buttonsSection.querySelector('#btn-tab-csv-history');
  const btnRatings = buttonsSection.querySelector('#btn-tab-ratings');
  const btnCardTypes = buttonsSection.querySelector('#btn-tab-card-types');
  const btnStreamOverlay = buttonsSection.querySelector('#btn-tab-stream-overlay');

  const renderActiveTab = async () => {
    tabContentWrapper.innerHTML = '';
    if (activeDashboardTab === 'watchlist') {
      renderWatchlistTab(tabContentWrapper);
    } else if (activeDashboardTab === 'collection') {
      renderCollectionTab(tabContentWrapper);
    } else if (activeDashboardTab === 'bulk-scan') {
      renderBulkScanTab(tabContentWrapper);
    } else if (activeDashboardTab === 'csv-history') {
      renderCsvHistoryTab(tabContentWrapper);
    } else if (activeDashboardTab === 'ratings') {
      renderRatingsTab(tabContentWrapper);
    } else if (activeDashboardTab === 'card-types') {
      renderCardTypesTab(tabContentWrapper);
    } else if (activeDashboardTab === 'stream-overlay') {
      renderStreamOverlayTab(tabContentWrapper);
    } else {
      await renderAnalyticsTab(tabContentWrapper);
    }
  };

  btnWatchlist.addEventListener('click', () => {
    navigate('/watchlist');
  });

  btnCollection.addEventListener('click', () => {
    navigate('/collection');
  });

  btnAnalytics.addEventListener('click', () => {
    navigate('/analytics');
  });

  btnBulkScan.addEventListener('click', () => {
    navigate('/bulk-scan');
  });

  btnCsvHistory.addEventListener('click', () => {
    navigate('/csv-history');
  });

  btnRatings.addEventListener('click', () => {
    navigate('/ratings');
  });

  btnCardTypes.addEventListener('click', () => {
    navigate('/card-types');
  });

  btnStreamOverlay.addEventListener('click', () => {
    navigate('/stream-overlay');
  });

  // Render initial selected tab content
  renderActiveTab();
  return wrapper;
}

// Sub-Tab Watchlist Renderer
function renderWatchlistTab(container) {
  container.innerHTML = '';
  const dashboard = document.createElement('div');
  dashboard.className = 'dashboard-content';
  dashboard.innerHTML = '';
  container.appendChild(dashboard);

  if (markedCards.length === 0) {
    if (isBackgroundFetching) {
      dashboard.innerHTML = `
        <div style="display: flex; flex-direction: column; gap: 8px; width: 100%;">
          ${Array(3).fill().map(() => `
            <div class="skeleton-item glass-panel" style="display: flex; align-items: center; padding: 12px 14px; gap: 16px; min-height: 116px; opacity: 0.6; animation: skeleton-pulse 1.5s infinite ease-in-out;">
              <div style="width: 66px; height: 92px; background: rgba(255,255,255,0.06); border-radius: 6px;"></div>
              <div style="flex: 1; display: flex; flex-direction: column; gap: 8px;">
                <div style="width: 60px; height: 12px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
                <div style="width: 140px; height: 16px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
              </div>
              <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px; width: 80px;">
                <div style="width: 60px; height: 16px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
                <div style="width: 45px; height: 18px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
              </div>
            </div>
          `).join('')}
        </div>
      `;
    } else {
      dashboard.innerHTML += `
        <div class="empty-state glass-panel">
          <svg class="empty-state-icon" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M11.48 3.499c.151-.377.728-.377.879 0l2.09 5.011 5.4 1.018a.5.5 0 01.29.839l-3.834 3.738 1.05 5.378a.5.5 0 01-.707.567L12 17.766l-4.664 2.483a.5.5 0 01-.707-.567l1.05-5.378-3.834-3.738a.5.5 0 01.29-.839l5.4-1.018 2.09-5.011z" />
          </svg>
          <p>Deine Watchlist ist leer. Scanne eine Karte, ein Display oder eine Promo Box auf Cardmarket oder füge ein Sealed-Produkt direkt hinzu.</p>
          <button type="button" id="btn-empty-add-sealed-watchlist" class="btn btn-secondary btn-sm btn-add-sealed">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14"/>
            </svg>
            Sealed hinzufügen
          </button>
        </div>
      `;
      const btnEmptyAdd = dashboard.querySelector('#btn-empty-add-sealed-watchlist');
      if (btnEmptyAdd) {
        btnEmptyAdd.addEventListener('click', () => openAddSealedProductModal('watchlist', container));
      }
    }
    return;
  }

  // Filter & sort cards using active filters and sort choice
  const sortedCards = getSortedWatchlistCards();
  const hasActiveFilter = Boolean(activeSearchQuery || activeTcgFilter !== 'all' || activeProductTypeFilter !== 'all');

  // Watchlist Header & Sync All Actions & Sorting Controls
  const headerSection = document.createElement('div');
  headerSection.className = 'watchlist-header-actions';
  headerSection.style.cssText = 'display: flex; flex-direction: column; gap: 12px; margin-bottom: 16px; width: 100%; padding: 0 4px;';
  headerSection.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; width: 100%; gap: 12px; flex-wrap: wrap;">
      <span style="font-size: 0.9rem; font-weight: 600; color: var(--text-secondary);">Watchlist (${sortedCards.length}${hasActiveFilter ? ` von ${markedCards.length}` : ''})</span>
      <div style="display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap; justify-content: flex-end;">
        <button type="button" id="btn-add-sealed-watchlist" class="btn btn-secondary btn-sm btn-add-sealed" title="Display, UPC, ETB oder Promo Box hinzufügen">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
            <path d="m3.3 7 8.7 5 8.7-5"/>
            <path d="M12 22V12"/>
          </svg>
          + Sealed
        </button>
        <div id="watchlist-sync-actions-container" style="display: flex; flex-direction: column; align-items: flex-end; gap: 4px;"></div>
      </div>
    </div>
    
    <div class="watchlist-filter-row" style="display: flex; justify-content: flex-start; align-items: center; gap: 10px; width: 100%; flex-wrap: wrap;">
      <div class="watchlist-sort-container">
        <svg style="width: 14px; height: 14px; color: var(--text-muted);" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12" />
        </svg>
        <select id="select-watchlist-sort" class="watchlist-sort-select" aria-label="Sortierung">
          <option value="custom" ${activeSortOption === 'custom' ? 'selected' : ''}>Eigene Reihenfolge</option>
          <option value="no-image" ${activeSortOption === 'no-image' ? 'selected' : ''}>Ohne Bild zuerst</option>
          <option value="date-desc" ${activeSortOption === 'date-desc' ? 'selected' : ''}>Zuletzt hinzugefügt</option>
          <option value="price-asc" ${activeSortOption === 'price-asc' ? 'selected' : ''}>Preis: Aufsteigend</option>
          <option value="price-desc" ${activeSortOption === 'price-desc' ? 'selected' : ''}>Preis: Absteigend</option>
          <option value="diff-desc" ${activeSortOption === 'diff-desc' ? 'selected' : ''}>Gewinn: Meiste %</option>
          <option value="diff-asc" ${activeSortOption === 'diff-asc' ? 'selected' : ''}>Verlust: Meiste %</option>
        </select>
      </div>

      <div class="watchlist-sort-container">
        <svg style="width: 14px; height: 14px; color: var(--text-muted);" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 8v8M8 12h8" />
        </svg>
        <select id="select-watchlist-tcg" class="watchlist-sort-select" aria-label="TCG Filter">
          <option value="all" ${activeTcgFilter === 'all' ? 'selected' : ''}>Alle TCGs</option>
          <option value="OnePiece" ${activeTcgFilter === 'OnePiece' ? 'selected' : ''}>One Piece</option>
          <option value="Pokemon" ${activeTcgFilter === 'Pokemon' ? 'selected' : ''}>Pokémon</option>
          <option value="Riftbound" ${activeTcgFilter === 'Riftbound' ? 'selected' : ''}>Riftbound</option>
          <option value="DragonBall" ${activeTcgFilter === 'DragonBall' ? 'selected' : ''}>Dragon Ball</option>
        </select>
      </div>

      <div class="watchlist-sort-container">
        <svg style="width: 14px; height: 14px; color: var(--text-muted);" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
          <path d="m3.3 7 8.7 5 8.7-5"/>
          <path d="M12 22V12"/>
        </svg>
        <select id="select-watchlist-type" class="watchlist-sort-select" aria-label="Produkttyp Filter">
          <option value="all" ${activeProductTypeFilter === 'all' ? 'selected' : ''}>Alle Typen</option>
          <option value="singles" ${activeProductTypeFilter === 'singles' ? 'selected' : ''}>Einzelkarten</option>
          <option value="sealed" ${activeProductTypeFilter === 'sealed' ? 'selected' : ''}>Alle Sealed</option>
          <option value="display" ${activeProductTypeFilter === 'display' ? 'selected' : ''}>Displays & Cases</option>
          <option value="upc-promo" ${activeProductTypeFilter === 'upc-promo' ? 'selected' : ''}>UPCs & Promo Boxen</option>
          <option value="etb" ${activeProductTypeFilter === 'etb' ? 'selected' : ''}>ETBs</option>
          <option value="tin-blister" ${activeProductTypeFilter === 'tin-blister' ? 'selected' : ''}>Tins & Blister</option>
          <option value="booster-deck" ${activeProductTypeFilter === 'booster-deck' ? 'selected' : ''}>Booster & Decks</option>
        </select>
      </div>
    </div>
  `;
  dashboard.appendChild(headerSection);

  const btnAddSealedWatchlist = headerSection.querySelector('#btn-add-sealed-watchlist');
  if (btnAddSealedWatchlist) {
    btnAddSealedWatchlist.addEventListener('click', () => openAddSealedProductModal('watchlist', container));
  }

  const selectSort = headerSection.querySelector('#select-watchlist-sort');
  const selectTcg = headerSection.querySelector('#select-watchlist-tcg');
  const selectType = headerSection.querySelector('#select-watchlist-type');

  selectSort.addEventListener('change', () => {
    activeSortOption = selectSort.value;
    watchlistSyncOffset = 0;
    try {
      localStorage.setItem('watchlist_sort_option', activeSortOption);
    } catch (e) {}
    container.innerHTML = '';
    renderWatchlistTab(container);
  });

  selectTcg.addEventListener('change', () => {
    activeTcgFilter = selectTcg.value;
    watchlistSyncOffset = 0;
    container.innerHTML = '';
    renderWatchlistTab(container);
  });

  selectType.addEventListener('change', () => {
    activeProductTypeFilter = selectType.value;
    watchlistSyncOffset = 0;
    container.innerHTML = '';
    renderWatchlistTab(container);
  });

  if (sortedCards.length === 0) {
    const emptySearchEl = document.createElement('div');
    emptySearchEl.className = 'empty-state glass-panel';
    emptySearchEl.style.cssText = 'padding: 32px 16px; margin-top: 12px; text-align: center;';
    emptySearchEl.innerHTML = `
      <svg class="empty-state-icon" style="width: 32px; height: 32px; margin: 0 auto;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
      </svg>
      <p style="font-size: 0.85rem; margin-top: 8px;">Keine passenden Einträge auf deiner Watchlist gefunden.</p>
      <button type="button" id="btn-reset-watchlist-search" style="margin-top: 12px; background: rgba(255,255,255,0.08); border: 1px solid var(--border-glass); color: #fff; padding: 6px 14px; border-radius: 6px; font-size: 0.8rem; cursor: pointer;">Filter zurücksetzen</button>
    `;
    dashboard.appendChild(emptySearchEl);
    emptySearchEl.querySelector('#btn-reset-watchlist-search').addEventListener('click', () => {
      activeSearchQuery = '';
      activeTcgFilter = 'all';
      activeProductTypeFilter = 'all';
      const inpSearch = document.querySelector('#inp-search');
      if (inpSearch) inpSearch.value = '';
      container.innerHTML = '';
      renderWatchlistTab(container);
    });
    return;
  }

  const syncableWatchlistCards = sortedCards.filter(c => c.card_id && !c.card_id.startsWith('/Manual/'));
  const watchlistSyncContainer = headerSection.querySelector('#watchlist-sync-actions-container');
  initBatchSyncContainer(
    watchlistSyncContainer,
    syncableWatchlistCards.length,
    () => syncableWatchlistCards.map(c => `https://www.cardmarket.com${c.card_id.startsWith('/') ? c.card_id : '/' + c.card_id}`),
    () => watchlistSyncOffset,
    (val) => { watchlistSyncOffset = val; }
  );

  const list = document.createElement('div');
  list.className = 'watchlist-list';
  dashboard.appendChild(list);

  // Global variables to track dragged element for desktop drag-sort
  let draggedItem = null;

  list.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (activeSortOption !== 'custom') return;
    if (!draggedItem) return;
    const afterElement = getDragAfterElement(list, e.clientY);
    if (afterElement == null) {
      list.appendChild(draggedItem);
    } else {
      list.insertBefore(draggedItem, afterElement);
    }
  });

  function getDragAfterElement(container, y) {
    const draggableElements = [...container.querySelectorAll('.watchlist-item-wrapper:not(.dragging)')];
    return draggableElements.reduce((closest, child) => {
      const box = child.getBoundingClientRect();
      const offset = y - box.top - box.height / 2;
      if (offset < 0 && offset > closest.offset) {
        return { offset: offset, element: child };
      } else {
        return closest;
      }
    }, { offset: -Infinity }).element;
  }

  function saveWatchlistOrder() {
    const newOrder = Array.from(list.querySelectorAll('.watchlist-item-wrapper')).map(el => {
      const cardEl = el.querySelector('.watchlist-item');
      return cardEl.dataset.cardUuid;
    });
    const orderKey = `watchlist_order_${currentUser.id}`;
    try {
      localStorage.setItem(orderKey, JSON.stringify(newOrder));
    } catch (e) {}

    // Update in-memory array to match
    markedCards.sort((a, b) => {
      const idxA = newOrder.indexOf(a.card_id);
      const idxB = newOrder.indexOf(b.card_id);
      if (idxA === -1 && idxB === -1) return 0;
      if (idxA === -1) return 1;
      if (idxB === -1) return -1;
      return idxA - idxB;
    });
  }

  for (const card of sortedCards) {
    const wrapper = document.createElement('div');
    wrapper.className = 'watchlist-item-wrapper';
    wrapper.setAttribute('draggable', activeSortOption === 'custom' ? 'true' : 'false');

    const isMobileDevice = checkIsMobile();
    const isCollected = collectionCards.some(c => c.card_id === card.card_id);
    
    const desktopDeleteBtnHtml = isMobileDevice ? '' : `
      <button class="watchlist-item-desktop-delete" title="Vom Merkzettel entfernen">
        <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="16" height="16">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    `;

    const desktopCollectBtnHtml = isMobileDevice ? '' : `
      <button class="watchlist-item-desktop-collect ${isCollected ? 'collected' : ''}" title="${isCollected ? 'Aus Sammlung entfernen' : 'Zu Sammlung hinzufügen'}" style="color: ${isCollected ? '#34d399' : 'rgba(255, 255, 255, 0.6)'};">
        ${isCollected ? `
          <svg fill="none" stroke="#34d399" stroke-width="3" viewBox="0 0 24 24" width="16" height="16" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        ` : `
          <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="16" height="16">
            <rect x="3" y="3" width="12" height="12" rx="2" />
            <path d="M9 15v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2" />
          </svg>
        `}
      </button>
    `;

    const priceText = card.latest_price !== null && card.latest_price !== undefined ? `${card.latest_price.toFixed(2)} €` : '-- €';
    let diffText = '...';
    let diffClass = '';
    if (card.diff_percent !== undefined) {
      if (card.diff_percent < 0) {
        diffText = `${card.diff_percent.toFixed(2)}%`;
        diffClass = 'gain'; // dropped is good
      } else if (card.diff_percent > 0) {
        diffText = `+${card.diff_percent.toFixed(2)}%`;
        diffClass = 'loss'; // rose is bad
      } else {
        diffText = '0.00%';
        diffClass = 'stable';
      }
    }

    const titleInfo = splitCardTitle(card.card_id, card.tcg);

    wrapper.innerHTML = `
      <div class="watchlist-item-swipe-bg">
        <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="20" height="20">
          <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
        </svg>
        <span>Löschen</span>
      </div>
      <div class="watchlist-item glass-panel" data-card-id="${card.id}" data-card-uuid="${card.card_id}">
        <div class="watchlist-item-img-container">
          <img class="watchlist-item-img ${titleInfo.isSealed ? 'is-sealed' : ''}" src="${getProxiedImageUrl(card.image_url)}" loading="lazy" decoding="async" fetchpriority="low" referrerpolicy="no-referrer" onerror="handleCardImageError(this)">
          ${desktopCollectBtnHtml}
          ${desktopDeleteBtnHtml}
        </div>
        <div class="watchlist-item-info">
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
            <span class="watchlist-item-tcg">${card.tcg}</span>
            ${renderSealedTypeBadgeHtml(titleInfo)}
          </div>
          <span class="watchlist-item-name">${titleInfo.name}</span>
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px;">
            ${titleInfo.setName ? `<span style="font-size: 0.72rem; color: #a1a1aa;">📁 ${titleInfo.setName}</span>` : ''}
            ${titleInfo.number ? `<span class="watchlist-item-number" style="margin: 0;">${titleInfo.number}</span>` : ''}
            ${titleInfo.variant ? `<span style="font-size: 0.68rem; font-weight: 700; color: #d8b4fe; background: rgba(168, 85, 247, 0.15); border: 1px solid rgba(168, 85, 247, 0.3); padding: 1px 6px; border-radius: 4px;">${titleInfo.variant}</span>` : ''}
          </div>
        </div>
        <div class="watchlist-item-price-col">
          <span class="watchlist-item-price" id="price-${card.id}">${priceText}</span>
          <span class="diff-badge ${diffClass}" id="diff-${card.id}">${diffText}</span>
          <a href="${getTCGPlayerSearchUrl(titleInfo, card)}" target="_blank" rel="noopener noreferrer" class="tcgplayer-link-chip" style="font-size: 0.68rem; color: #60a5fa; margin-top: 2px; text-decoration: none; display: inline-flex; align-items: center; gap: 2px; font-weight: 600;" title="Auf TCGPlayer ansehen" onclick="event.stopPropagation();">
            TCGP ↗
          </a>
        </div>
      </div>
    `;
    list.appendChild(wrapper);

    // Desktop Drag events for sorting
    wrapper.addEventListener('dragstart', (e) => {
      if (activeSortOption !== 'custom') {
        e.preventDefault();
        return;
      }
      if (e.target.closest('button, img, a')) {
        e.preventDefault();
        return;
      }
      draggedItem = wrapper;
      wrapper.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });

    wrapper.addEventListener('dragend', () => {
      wrapper.classList.remove('dragging');
      draggedItem = null;
      saveWatchlistOrder();
    });

    const cardEl = wrapper.querySelector('.watchlist-item');

    let startX = 0;
    let startY = 0;
    let currentX = 0;
    let isDragging = false;
    let hasMoved = false;
    let isSwiping = false;
    let isSorting = false;
    let touchDraggedItem = null;
    const threshold = 120;

    let wrappers = [];
    let currentIndex = -1;
    let itemHeight = 0;

    const handleStart = (clientX, clientY) => {
      if (!checkIsMobile()) return;
      startX = clientX;
      startY = clientY;
      isDragging = true;
      hasMoved = false;
      isSwiping = false;
      isSorting = false;
      cardEl.style.transition = 'none';

      wrappers = [...list.querySelectorAll('.watchlist-item-wrapper')];
      currentIndex = wrappers.indexOf(wrapper);
      itemHeight = wrapper.offsetHeight;
    };

    const handleMove = (clientX, clientY) => {
      if (!isDragging) return;
      const deltaX = clientX - startX;
      const deltaY = clientY - startY;

      if (!isSwiping && !isSorting) {
        if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 10) {
          isSwiping = true;
        } else if (Math.abs(deltaY) > Math.abs(deltaX) && Math.abs(deltaY) > 10) {
          if (activeSortOption === 'custom') {
            isSorting = true;
            touchDraggedItem = wrapper;
            touchDraggedItem.classList.add('dragging');
            touchDraggedItem.style.zIndex = '1000';
          }
        }
      }

      if (isSwiping) {
        if (deltaX < 0) {
          currentX = deltaX;
          cardEl.style.transform = `translateX(${deltaX}px)`;
          if (Math.abs(deltaX) > 10) {
            hasMoved = true;
          }
        }
      } else if (isSorting && touchDraggedItem) {
        hasMoved = true;
        touchDraggedItem.style.transform = `translateY(${deltaY}px)`;

        const shift = Math.round(deltaY / itemHeight);
        const targetIndex = Math.max(0, Math.min(wrappers.length - 1, currentIndex + shift));

        wrappers.forEach((w, idx) => {
          if (w === wrapper) return;
          w.style.transition = 'transform 0.2s cubic-bezier(0.16, 1, 0.3, 1)';
          if (currentIndex < targetIndex) {
            if (idx > currentIndex && idx <= targetIndex) {
              w.style.transform = `translateY(${-itemHeight}px)`;
            } else {
              w.style.transform = '';
            }
          } else if (currentIndex > targetIndex) {
            if (idx < currentIndex && idx >= targetIndex) {
              w.style.transform = `translateY(${itemHeight}px)`;
            } else {
              w.style.transform = '';
            }
          } else {
            w.style.transform = '';
          }
        });
      }
    };

    const handleEnd = (changedTouches) => {
      if (!isDragging) return;
      isDragging = false;
      
      if (isSwiping) {
        cardEl.style.transition = 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1)';
        
        if (currentX < -threshold) {
          cardEl.style.transform = 'translateX(-100%)';
          setTimeout(async () => {
            if (confirm(`Möchtest du "${cleanCardName(card.card_id)}" wirklich vom Merkzettel entfernen?`)) {
              try {
                const { error } = await supabase
                  .from('marked_cards')
                  .delete()
                  .eq('user_id', currentUser.id)
                  .eq('card_id', card.card_id);

                if (error) throw error;

                await fetchMarkedCards();
                render();
              } catch (err) {
                alert("Fehler beim Entfernen: " + err.message);
                cardEl.style.transform = 'translateX(0)';
              }
            } else {
              cardEl.style.transform = 'translateX(0)';
            }
          }, 150);
        } else {
          cardEl.style.transform = 'translateX(0)';
        }
      } else if (isSorting && touchDraggedItem) {
        touchDraggedItem.classList.remove('dragging');
        
        wrappers.forEach(w => {
          w.style.transform = '';
          w.style.transition = '';
          w.style.zIndex = '';
        });
        touchDraggedItem.style.transform = '';
        touchDraggedItem.style.zIndex = '';

        const clientY = (changedTouches && changedTouches[0]) ? changedTouches[0].clientY : startY;
        const finalDeltaY = clientY - startY;
        const finalShift = Math.round(finalDeltaY / itemHeight);
        const finalTargetIndex = Math.max(0, Math.min(wrappers.length - 1, currentIndex + finalShift));

        if (finalTargetIndex !== currentIndex) {
          if (finalTargetIndex === wrappers.length - 1) {
            list.appendChild(wrapper);
          } else {
            const referenceNode = wrappers[finalTargetIndex + (finalTargetIndex > currentIndex ? 1 : 0)];
            list.insertBefore(wrapper, referenceNode);
          }
          saveWatchlistOrder();
        }

        touchDraggedItem = null;
      }

      currentX = 0;
      isSwiping = false;
      isSorting = false;
    };

    // Touch events for mobile swiping or sorting
    cardEl.addEventListener('touchstart', (e) => {
      handleStart(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });

    cardEl.addEventListener('touchmove', (e) => {
      if (!isDragging) return;
      
      const touch = e.touches[0];
      const deltaX = touch.clientX - startX;
      const deltaY = touch.clientY - startY;

      if (!isSwiping && !isSorting) {
        if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 10) {
          isSwiping = true;
        } else if (Math.abs(deltaY) > Math.abs(deltaX) && Math.abs(deltaY) > 10) {
          if (activeSortOption === 'custom') {
            isSorting = true;
            touchDraggedItem = wrapper;
            touchDraggedItem.classList.add('dragging');
            touchDraggedItem.style.zIndex = '1000';
          }
        }
      }

      if (isSorting) {
        if (e.cancelable) e.preventDefault();
        handleMove(touch.clientX, touch.clientY);
      } else if (isSwiping) {
        handleMove(touch.clientX, touch.clientY);
      }
    }, { passive: false });

    cardEl.addEventListener('touchend', (e) => handleEnd(e.changedTouches), { passive: true });

    // Mouse events (fallback - only desktop click detection, drag sort handles dragging)
    cardEl.addEventListener('click', () => {
      if (hasMoved) {
        hasMoved = false;
        return;
      }
      loadCardDetails(card.card_id, card.tcg, true, card.image_url);
    });

    // Lightbox image trigger
    const imgEl = cardEl.querySelector('.watchlist-item-img');
    if (imgEl) {
      imgEl.addEventListener('click', (e) => {
        e.stopPropagation(); // Avoid triggering details card navigation
        showLightbox(card.image_url || '/logo.png');
      });
    }

    // Bind desktop '+' collect button click
    const desktopCollectBtn = cardEl.querySelector('.watchlist-item-desktop-collect');
    if (desktopCollectBtn) {
      desktopCollectBtn.addEventListener('click', async (e) => {
        e.stopPropagation(); // Avoid triggering details card navigation
        desktopCollectBtn.disabled = true;
        try {
          if (isCollected) {
            const { error } = await supabase
              .from('collection_cards')
              .delete()
              .eq('user_id', currentUser.id)
              .eq('card_id', card.card_id);
            if (error) throw error;
            showToast('Karte aus Collection entfernt!');
          } else {
            const collectData = {
              user_id: currentUser.id,
              tcg: card.tcg,
              card_id: card.card_id,
              image_url: card.image_url,
              comment: formatCollectionMetaComment(card.condition, card.language, card.seller_country),
              created_at: new Date().toISOString()
            };
            const { error } = await supabase
              .from('collection_cards')
              .insert(collectData);
            if (error && error.code !== '23505') throw error;
            showToast('Karte zur Collection hinzugefügt!');
          }
          await fetchCollectionCards(); // Refresh collection list
          updateDashboardTabCounts();
          container.innerHTML = '';
          renderWatchlistTab(container); // Refresh watchlist view to update collect checkmark state
        } catch (err) {
          alert('Fehler beim Aktualisieren der Collection: ' + err.message);
        } finally {
          desktopCollectBtn.disabled = false;
        }
      });
    }

    // Bind desktop 'x' delete button click
    const desktopDeleteBtn = cardEl.querySelector('.watchlist-item-desktop-delete');
    if (desktopDeleteBtn) {
      desktopDeleteBtn.addEventListener('click', async (e) => {
        e.stopPropagation(); // Avoid triggering details card navigation
        if (confirm(`Möchtest du "${cleanCardName(card.card_id)}" wirklich vom Merkzettel entfernen?`)) {
          try {
            desktopDeleteBtn.disabled = true;
            const { error } = await supabase
              .from('marked_cards')
              .delete()
              .eq('user_id', currentUser.id)
              .eq('card_id', card.card_id);

            if (error) throw error;

            await fetchMarkedCards(); // Refresh local list
            render(); // Refresh current dashboard view
          } catch (err) {
            alert("Fehler beim Entfernen: " + err.message);
            desktopDeleteBtn.disabled = false;
          }
        }
      });
    }
  }
}

// Render collection cumulative value line graph using Chart.js
function drawCollectionChart(chartContainer, historyData) {
  if (!historyData || historyData.length < 2) {
    chartContainer.innerHTML = `
      <div class="chart-header" style="margin-bottom: 4px;">
        <span class="chart-title" style="font-size: 0.8rem; font-weight: 600; color: var(--text-secondary);">Sammlungswert-Verlauf</span>
      </div>
      <p style="text-align: center; color: var(--text-muted); font-size: 0.8rem; padding: 16px 0;">Sammle mehr historische Preisdaten, um den Verlaufsgraphen anzuzeigen.</p>
    `;
    return;
  }

  const sortedHistory = [...historyData].sort((a, b) => new Date(a.scanned_at) - new Date(b.scanned_at));
  const labels = sortedHistory.map(h => new Date(h.scanned_at).toLocaleDateString('de-DE', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
  }));
  const values = sortedHistory.map(h => h.value);

  chartContainer.innerHTML = `
    <div class="chart-header" style="margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center;">
      <span class="chart-title" style="font-size: 0.8rem; font-weight: 600; color: var(--text-secondary);">Sammlungswert-Verlauf</span>
    </div>
    <div class="chart-canvas-container">
      <canvas id="collectionValueChart"></canvas>
    </div>
  `;

  const canvas = chartContainer.querySelector('#collectionValueChart');
  const ctx = canvas.getContext('2d');

  // Create gradient
  const gradient = ctx.createLinearGradient(0, 0, 0, 180);
  gradient.addColorStop(0, 'rgba(255, 255, 255, 0.12)');
  gradient.addColorStop(1, 'rgba(255, 255, 255, 0.0)');

  new Chart(ctx, {
    type: 'line',
    data: {
      labels: labels,
      datasets: [{
        label: 'Wert',
        data: values,
        borderColor: '#ffffff',
        borderWidth: 2,
        backgroundColor: gradient,
        fill: true,
        tension: 0.3,
        pointRadius: values.length < 15 ? 3 : 0,
        pointHoverRadius: 5,
        pointBackgroundColor: '#ffffff',
        pointBorderColor: '#09090b',
        pointBorderWidth: 2
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          mode: 'index',
          intersect: false,
          backgroundColor: '#18181b',
          titleColor: '#a1a1aa',
          bodyColor: '#ffffff',
          borderColor: 'rgba(255, 255, 255, 0.1)',
          borderWidth: 1,
          padding: 8,
          bodyFont: {
            family: '-apple-system, BlinkMacSystemFont, sans-serif',
            size: 11,
            weight: '600'
          },
          titleFont: {
            family: '-apple-system, BlinkMacSystemFont, sans-serif',
            size: 9
          },
          callbacks: {
            label: function(context) {
              let label = context.dataset.label || '';
              if (label) {
                label += ': ';
              }
              if (context.parsed.y !== null) {
                label += context.parsed.y.toFixed(2) + ' €';
              }
              return label;
            }
          }
        }
      },
      scales: {
        x: {
          grid: {
            display: false
          },
          ticks: {
            color: 'rgba(255, 255, 255, 0.4)',
            font: {
              size: 9,
              family: '-apple-system, BlinkMacSystemFont, sans-serif'
            },
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 6
          }
        },
        y: {
          grid: {
            color: 'rgba(255, 255, 255, 0.05)',
            drawTicks: false
          },
          ticks: {
            color: 'rgba(255, 255, 255, 0.4)',
            font: {
              size: 9,
              family: '-apple-system, BlinkMacSystemFont, sans-serif'
            },
            padding: 8,
            callback: function(value) {
              return value.toFixed(0) + ' €';
            }
          }
        }
      }
    }
  });
}

// Sub-Tab Collection Renderer
function renderCollectionTab(container) {
  container.innerHTML = '';
  const dashboard = document.createElement('div');
  dashboard.className = 'dashboard-content';
  dashboard.innerHTML = '';
  container.appendChild(dashboard);

  if (collectionCards.length === 0) {
    if (isBackgroundFetching) {
      dashboard.innerHTML = `
        <div style="display: flex; flex-direction: column; gap: 8px; width: 100%;">
          ${Array(3).fill().map(() => `
            <div class="skeleton-item glass-panel" style="display: flex; align-items: center; padding: 12px 14px; gap: 16px; min-height: 116px; opacity: 0.6; animation: skeleton-pulse 1.5s infinite ease-in-out;">
              <div style="width: 66px; height: 92px; background: rgba(255,255,255,0.06); border-radius: 6px;"></div>
              <div style="flex: 1; display: flex; flex-direction: column; gap: 8px;">
                <div style="width: 60px; height: 12px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
                <div style="width: 140px; height: 16px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
              </div>
              <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px; width: 80px;">
                <div style="width: 60px; height: 16px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
                <div style="width: 45px; height: 18px; background: rgba(255,255,255,0.06); border-radius: 4px;"></div>
              </div>
            </div>
          `).join('')}
        </div>
      `;
    } else {
      dashboard.innerHTML += `
        <div class="empty-state glass-panel">
          <svg class="empty-state-icon" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" style="width: 32px; height: 32px; stroke: var(--text-muted); margin: 0 auto 12px auto;">
            <rect x="3" y="3" width="12" height="12" rx="2" />
            <path d="M9 15v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2" />
          </svg>
          <p>Deine Collection ist leer. Scanne Karten, Displays oder Promo Boxen auf Cardmarket oder füge ein Sealed-Produkt direkt hinzu.</p>
          <button type="button" id="btn-empty-add-sealed-collection" class="btn btn-secondary btn-sm btn-add-sealed">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14"/>
            </svg>
            Sealed hinzufügen
          </button>
        </div>
      `;
      const btnEmptyAdd = dashboard.querySelector('#btn-empty-add-sealed-collection');
      if (btnEmptyAdd) {
        btnEmptyAdd.addEventListener('click', () => openAddSealedProductModal('collection', container));
      }
    }
    return;
  }

  // Filter & sort collection cards using active filters and sort choice
  const sortedCards = getSortedCollectionCards();
  const hasActiveFilter = Boolean(activeSearchQuery || activeTcgFilter !== 'all' || activeProductTypeFilter !== 'all');

  // Calculate total collection value
  const totalValue = sortedCards.reduce((sum, card) => sum + (card.latest_price || 0), 0);
  const totalCost = sortedCards.reduce((sum, card) => {
    const buyPrice = card.purchase_price !== null && card.purchase_price !== undefined ? parseFloat(card.purchase_price) : (card.baseline_price || 0);
    return sum + buyPrice;
  }, 0);
  const totalProfit = totalValue - totalCost;
  const totalProfitPercent = totalCost > 0 ? (totalProfit / totalCost) * 100 : 0;

  const valueCardLabel = activeProductTypeFilter === 'sealed'
    ? 'Wert Sealed'
    : activeProductTypeFilter === 'singles'
      ? 'Wert Einzelkarten'
      : activeProductTypeFilter === 'display'
        ? 'Wert Displays'
        : activeProductTypeFilter === 'upc-promo'
          ? 'Wert UPCs & Boxen'
          : activeProductTypeFilter === 'etb'
            ? 'Wert ETBs'
            : 'Wert Sammlung';

  // Display Summary Container (Current Value & Profit/Loss)
  const summaryContainer = document.createElement('div');
  summaryContainer.style.cssText = 'display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px;';
  
  const profitColor = totalProfit >= 0 ? '#34d399' : '#f87171';
  const profitSign = totalProfit >= 0 ? '+' : '';
  
  summaryContainer.innerHTML = `
    <div class="collection-value-card glass-panel" style="padding: 16px; text-align: center; border-radius: 12px;">
      <span style="font-size: 0.72rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; font-weight: 700;">${valueCardLabel}</span>
      <h2 style="font-size: 1.6rem; font-weight: 800; color: #34d399; margin: 4px 0 0 0; text-shadow: 0 0 10px rgba(52, 211, 153, 0.2);">${totalValue.toFixed(2)} €</h2>
    </div>
    <div class="collection-value-card glass-panel" style="padding: 16px; text-align: center; border-radius: 12px; border: 1.5px solid ${totalProfit >= 0 ? '#10b981' : '#f43f5e'};">
      <span style="font-size: 0.72rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; font-weight: 700;">Gewinn / Verlust</span>
      <h2 style="font-size: 1.6rem; font-weight: 800; color: ${profitColor}; margin: 4px 0 0 0;">
        ${profitSign}${totalProfit.toFixed(2)} € 
        <span style="font-size: 0.85rem; font-weight: 600;">(${profitSign}${totalProfitPercent.toFixed(2)}%)</span>
      </h2>
    </div>
  `;
  dashboard.appendChild(summaryContainer);

  // Render Collection Chart Container
  const chartCard = document.createElement('div');
  chartCard.className = 'glass-panel';
  chartCard.style.cssText = 'padding: 16px; margin-bottom: 20px; border-radius: 12px;';
  dashboard.appendChild(chartCard);
  drawCollectionChart(chartCard, collectionValueHistory);

  // Header & Controls
  const headerSection = document.createElement('div');
  headerSection.className = 'watchlist-header-actions';
  headerSection.style.cssText = 'display: flex; flex-direction: column; gap: 12px; margin-bottom: 16px; width: 100%; padding: 0 4px;';
  headerSection.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; width: 100%; gap: 12px; flex-wrap: wrap;">
      <span style="font-size: 0.9rem; font-weight: 600; color: var(--text-secondary);">Sammlung (${sortedCards.length}${hasActiveFilter ? ` von ${collectionCards.length}` : ''})</span>
      <div style="display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap; justify-content: flex-end;">
        <button type="button" id="btn-add-sealed-collection" class="btn btn-secondary btn-sm btn-add-sealed" title="Display, UPC, ETB oder Promo Box hinzufügen">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
            <path d="m3.3 7 8.7 5 8.7-5"/>
            <path d="M12 22V12"/>
          </svg>
          + Sealed
        </button>
        <div id="collection-sync-actions-container" style="display: flex; flex-direction: column; align-items: flex-end; gap: 4px;"></div>
      </div>
    </div>
    
    <div class="watchlist-filter-row" style="display: flex; justify-content: flex-start; align-items: center; gap: 10px; width: 100%; flex-wrap: wrap;">
      <div class="watchlist-sort-container">
        <svg style="width: 14px; height: 14px; color: var(--text-muted);" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12" />
        </svg>
        <select id="select-collection-sort" class="watchlist-sort-select" aria-label="Sortierung">
          <option value="custom" ${activeSortOption === 'custom' ? 'selected' : ''}>Eigene Reihenfolge</option>
          <option value="no-image" ${activeSortOption === 'no-image' ? 'selected' : ''}>Ohne Bild zuerst</option>
          <option value="date-desc" ${activeSortOption === 'date-desc' ? 'selected' : ''}>Zuletzt hinzugefügt</option>
          <option value="price-asc" ${activeSortOption === 'price-asc' ? 'selected' : ''}>Preis: Aufsteigend</option>
          <option value="price-desc" ${activeSortOption === 'price-desc' ? 'selected' : ''}>Preis: Absteigend</option>
          <option value="diff-desc" ${activeSortOption === 'diff-desc' ? 'selected' : ''}>Gewinn: Meiste %</option>
          <option value="diff-asc" ${activeSortOption === 'diff-asc' ? 'selected' : ''}>Verlust: Meiste %</option>
        </select>
      </div>

      <div class="watchlist-sort-container">
        <svg style="width: 14px; height: 14px; color: var(--text-muted);" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 8v8M8 12h8" />
        </svg>
        <select id="select-collection-tcg" class="watchlist-sort-select" aria-label="TCG Filter">
          <option value="all" ${activeTcgFilter === 'all' ? 'selected' : ''}>Alle TCGs</option>
          <option value="OnePiece" ${activeTcgFilter === 'OnePiece' ? 'selected' : ''}>One Piece</option>
          <option value="Pokemon" ${activeTcgFilter === 'Pokemon' ? 'selected' : ''}>Pokémon</option>
          <option value="Riftbound" ${activeTcgFilter === 'Riftbound' ? 'selected' : ''}>Riftbound</option>
          <option value="DragonBall" ${activeTcgFilter === 'DragonBall' ? 'selected' : ''}>Dragon Ball</option>
        </select>
      </div>

      <div class="watchlist-sort-container">
        <svg style="width: 14px; height: 14px; color: var(--text-muted);" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
          <path d="m3.3 7 8.7 5 8.7-5"/>
          <path d="M12 22V12"/>
        </svg>
        <select id="select-collection-type" class="watchlist-sort-select" aria-label="Produkttyp Filter">
          <option value="all" ${activeProductTypeFilter === 'all' ? 'selected' : ''}>Alle Typen</option>
          <option value="singles" ${activeProductTypeFilter === 'singles' ? 'selected' : ''}>Einzelkarten</option>
          <option value="sealed" ${activeProductTypeFilter === 'sealed' ? 'selected' : ''}>Alle Sealed</option>
          <option value="display" ${activeProductTypeFilter === 'display' ? 'selected' : ''}>Displays & Cases</option>
          <option value="upc-promo" ${activeProductTypeFilter === 'upc-promo' ? 'selected' : ''}>UPCs & Promo Boxen</option>
          <option value="etb" ${activeProductTypeFilter === 'etb' ? 'selected' : ''}>ETBs</option>
          <option value="tin-blister" ${activeProductTypeFilter === 'tin-blister' ? 'selected' : ''}>Tins & Blister</option>
          <option value="booster-deck" ${activeProductTypeFilter === 'booster-deck' ? 'selected' : ''}>Booster & Decks</option>
        </select>
      </div>
    </div>
  `;
  dashboard.appendChild(headerSection);

  const btnAddSealedCollection = headerSection.querySelector('#btn-add-sealed-collection');
  if (btnAddSealedCollection) {
    btnAddSealedCollection.addEventListener('click', () => openAddSealedProductModal('collection', container));
  }

  const syncableCollectionCards = sortedCards.filter(c => c.card_id && !c.card_id.startsWith('/Manual/'));
  const collectionSyncContainer = headerSection.querySelector('#collection-sync-actions-container');
  initBatchSyncContainer(
    collectionSyncContainer,
    syncableCollectionCards.length,
    () => syncableCollectionCards.map(card => {
      const cardPath = card.card_id.startsWith('/') ? card.card_id : `/${card.card_id}`;
      return `https://www.cardmarket.com${cardPath}`;
    }),
    () => collectionSyncOffset,
    (val) => { collectionSyncOffset = val; }
  );

  const selectSort = headerSection.querySelector('#select-collection-sort');
  const selectTcg = headerSection.querySelector('#select-collection-tcg');
  const selectType = headerSection.querySelector('#select-collection-type');

  selectSort.addEventListener('change', () => {
    activeSortOption = selectSort.value;
    collectionSyncOffset = 0;
    try {
      localStorage.setItem('watchlist_sort_option', activeSortOption);
    } catch (e) {}
    container.innerHTML = '';
    renderCollectionTab(container);
  });

  selectTcg.addEventListener('change', () => {
    activeTcgFilter = selectTcg.value;
    collectionSyncOffset = 0;
    container.innerHTML = '';
    renderCollectionTab(container);
  });

  selectType.addEventListener('change', () => {
    activeProductTypeFilter = selectType.value;
    collectionSyncOffset = 0;
    container.innerHTML = '';
    renderCollectionTab(container);
  });

  if (sortedCards.length === 0) {
    const emptySearchEl = document.createElement('div');
    emptySearchEl.className = 'empty-state glass-panel';
    emptySearchEl.style.cssText = 'padding: 32px 16px; margin-top: 12px; text-align: center;';
    emptySearchEl.innerHTML = `
      <svg class="empty-state-icon" style="width: 32px; height: 32px; margin: 0 auto;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
      </svg>
      <p style="font-size: 0.85rem; margin-top: 8px;">Keine passenden Einträge in deiner Sammlung gefunden.</p>
      <button type="button" id="btn-reset-collection-search" style="margin-top: 12px; background: rgba(255,255,255,0.08); border: 1px solid var(--border-glass); color: #fff; padding: 6px 14px; border-radius: 6px; font-size: 0.8rem; cursor: pointer;">Filter zurücksetzen</button>
    `;
    dashboard.appendChild(emptySearchEl);
    emptySearchEl.querySelector('#btn-reset-collection-search').addEventListener('click', () => {
      activeSearchQuery = '';
      activeTcgFilter = 'all';
      activeProductTypeFilter = 'all';
      const inpSearch = document.querySelector('#inp-search');
      if (inpSearch) inpSearch.value = '';
      container.innerHTML = '';
      renderCollectionTab(container);
    });
    return;
  }

  const list = document.createElement('div');
  list.className = 'watchlist-list';
  dashboard.appendChild(list);

  let draggedItem = null;
  list.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (activeSortOption !== 'custom') return;
    if (!draggedItem) return;
    const afterElement = getDragAfterElement(list, e.clientY);
    if (afterElement == null) {
      list.appendChild(draggedItem);
    } else {
      list.insertBefore(draggedItem, afterElement);
    }
  });

  function getDragAfterElement(container, y) {
    const draggableElements = [...container.querySelectorAll('.watchlist-item-wrapper:not(.dragging)')];
    return draggableElements.reduce((closest, child) => {
      const box = child.getBoundingClientRect();
      const offset = y - box.top - box.height / 2;
      if (offset < 0 && offset > closest.offset) {
        return { offset: offset, element: child };
      } else {
        return closest;
      }
    }, { offset: -Infinity }).element;
  }

  function saveCollectionOrder() {
    const newOrder = Array.from(list.querySelectorAll('.watchlist-item-wrapper')).map(el => {
      const cardEl = el.querySelector('.watchlist-item');
      return cardEl.dataset.cardUuid;
    });
    const orderKey = `collection_order_${currentUser.id}`;
    try {
      localStorage.setItem(orderKey, JSON.stringify(newOrder));
    } catch (e) {}
    collectionCards.sort((a, b) => {
      const idxA = newOrder.indexOf(a.card_id);
      const idxB = newOrder.indexOf(b.card_id);
      if (idxA === -1 && idxB === -1) return 0;
      if (idxA === -1) return 1;
      if (idxB === -1) return -1;
      return idxA - idxB;
    });
  }

  for (const card of sortedCards) {
    const wrapper = document.createElement('div');
    wrapper.className = 'watchlist-item-wrapper';
    wrapper.setAttribute('draggable', activeSortOption === 'custom' ? 'true' : 'false');

    const isMobileDevice = checkIsMobile();
    const desktopDeleteBtnHtml = isMobileDevice ? '' : `
      <button class="watchlist-item-desktop-delete" title="Aus Sammlung entfernen">
        <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="10" height="10">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    `;

    const priceText = card.latest_price !== null && card.latest_price !== undefined ? `${card.latest_price.toFixed(2)} €` : '-- €';
    const buyPrice = (card.purchase_price !== null && card.purchase_price !== undefined) 
      ? parseFloat(card.purchase_price) 
      : ((card.buy_price !== null && card.buy_price !== undefined) ? parseFloat(card.buy_price) : null);
    const basePrice = buyPrice !== null ? buyPrice : (card.baseline_price || 0);
    const latestPrice = card.latest_price || 0;
    
    let diffText = '...';
    let diffClass = '';
    
    const profit = latestPrice - basePrice;
    const profitPercent = basePrice > 0 ? (profit / basePrice) * 100 : 0;

    if (latestPrice > 0 && basePrice > 0) {
      if (profit >= 0) {
        diffText = `+${profitPercent.toFixed(2)}%`;
        diffClass = 'gain';
      } else {
        diffText = `${profitPercent.toFixed(2)}%`;
        diffClass = 'loss';
      }
    } else {
      diffText = '0.00%';
      diffClass = 'stable';
    }

    const titleInfo = splitCardTitle(card.card_id, card.tcg);

    wrapper.innerHTML = `
      <div class="watchlist-item-swipe-bg">
        <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="20" height="20">
          <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
        </svg>
        <span>Entfernen</span>
      </div>
      <div class="watchlist-item glass-panel" data-card-id="${card.id}" data-card-uuid="${card.card_id}">
        <div class="watchlist-item-img-container">
          <img class="watchlist-item-img ${titleInfo.isSealed ? 'is-sealed' : ''}" src="${getProxiedImageUrl(card.image_url)}" loading="lazy" decoding="async" fetchpriority="low" referrerpolicy="no-referrer" onerror="handleCardImageError(this)">
          ${desktopDeleteBtnHtml}
        </div>
        <div class="watchlist-item-info">
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
            <span class="watchlist-item-tcg">${card.tcg}</span>
            ${renderSealedTypeBadgeHtml(titleInfo)}
          </div>
          <span class="watchlist-item-name">${titleInfo.name}</span>
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px;">
            ${titleInfo.setName ? `<span style="font-size: 0.72rem; color: #a1a1aa;">📁 ${titleInfo.setName}</span>` : ''}
            ${titleInfo.number ? `<span class="watchlist-item-number" style="margin: 0;">${titleInfo.number}</span>` : ''}
            ${titleInfo.variant ? `<span style="font-size: 0.68rem; font-weight: 700; color: #d8b4fe; background: rgba(168, 85, 247, 0.15); border: 1px solid rgba(168, 85, 247, 0.3); padding: 1px 6px; border-radius: 4px;">${titleInfo.variant}</span>` : ''}
          </div>
          <span class="collection-item-purchase-price" style="font-size: 0.72rem; color: var(--primary); cursor: pointer; display: inline-flex; align-items: center; gap: 4px; margin-top: 4px; font-weight: 500; text-decoration: underline;" data-action="set-purchase-price">
            <svg style="width: 10px; height: 10px;" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487zm0 0L19.5 7.125" />
            </svg>
            EK: ${buyPrice !== null ? `${buyPrice.toFixed(2)} €` : '-- €'}
          </span>
        </div>
        <div class="watchlist-item-price-col">
          <span class="watchlist-item-price" id="collection-price-${card.id}">${priceText}</span>
          <span class="diff-badge ${diffClass}" id="collection-diff-${card.id}">${diffText}</span>
          <a href="${getTCGPlayerSearchUrl(titleInfo, card)}" target="_blank" rel="noopener noreferrer" class="tcgplayer-link-chip" style="font-size: 0.68rem; color: #60a5fa; margin-top: 2px; text-decoration: none; display: inline-flex; align-items: center; gap: 2px; font-weight: 600;" title="Auf TCGPlayer ansehen" onclick="event.stopPropagation();">
            TCGP ↗
          </a>
        </div>
      </div>
    `;
    list.appendChild(wrapper);

    wrapper.addEventListener('dragstart', (e) => {
      if (activeSortOption !== 'custom') {
        e.preventDefault();
        return;
      }
      if (e.target.closest('button, img, a')) {
        e.preventDefault();
        return;
      }
      draggedItem = wrapper;
      wrapper.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });

    wrapper.addEventListener('dragend', () => {
      wrapper.classList.remove('dragging');
      draggedItem = null;
      saveCollectionOrder();
    });

    const cardEl = wrapper.querySelector('.watchlist-item');
    let startX = 0;
    let startY = 0;
    let currentX = 0;
    let isDragging = false;
    let hasMoved = false;
    let isSwiping = false;
    let isSorting = false;
    let touchDraggedItem = null;
    const threshold = 120;
    let wrappers = [];
    let currentIndex = -1;
    let itemHeight = 0;

    const handleStart = (clientX, clientY) => {
      if (!checkIsMobile()) return;
      startX = clientX;
      startY = clientY;
      isDragging = true;
      hasMoved = false;
      isSwiping = false;
      isSorting = false;
      cardEl.style.transition = 'none';
      wrappers = [...list.querySelectorAll('.watchlist-item-wrapper')];
      currentIndex = wrappers.indexOf(wrapper);
      itemHeight = wrapper.offsetHeight;
    };

    const handleMove = (clientX, clientY) => {
      if (!isDragging) return;
      const deltaX = clientX - startX;
      const deltaY = clientY - startY;

      if (!isSwiping && !isSorting) {
        if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 10) {
          isSwiping = true;
        } else if (Math.abs(deltaY) > Math.abs(deltaX) && Math.abs(deltaY) > 10) {
          if (activeSortOption === 'custom') {
            isSorting = true;
            touchDraggedItem = wrapper;
            touchDraggedItem.classList.add('dragging');
            touchDraggedItem.style.zIndex = '1000';
          }
        }
      }

      if (isSwiping) {
        if (deltaX < 0) {
          currentX = deltaX;
          cardEl.style.transform = `translateX(${deltaX}px)`;
          if (Math.abs(deltaX) > 10) {
            hasMoved = true;
          }
        }
      } else if (isSorting && touchDraggedItem) {
        hasMoved = true;
        touchDraggedItem.style.transform = `translateY(${deltaY}px)`;

        const shift = Math.round(deltaY / itemHeight);
        const targetIndex = Math.max(0, Math.min(wrappers.length - 1, currentIndex + shift));

        wrappers.forEach((w, idx) => {
          if (w === wrapper) return;
          w.style.transition = 'transform 0.2s cubic-bezier(0.16, 1, 0.3, 1)';
          if (currentIndex < targetIndex) {
            if (idx > currentIndex && idx <= targetIndex) {
              w.style.transform = `translateY(${-itemHeight}px)`;
            } else {
              w.style.transform = '';
            }
          } else if (currentIndex > targetIndex) {
            if (idx < currentIndex && idx >= targetIndex) {
              w.style.transform = `translateY(${itemHeight}px)`;
            } else {
              w.style.transform = '';
            }
          } else {
            w.style.transform = '';
          }
        });
      }
    };

    const handleEnd = (changedTouches) => {
      if (!isDragging) return;
      isDragging = false;
      
      if (isSwiping) {
        cardEl.style.transition = 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1)';
        if (currentX < -threshold) {
          cardEl.style.transform = 'translateX(-100%)';
          setTimeout(async () => {
            if (confirm(`Möchtest du "${cleanCardName(card.card_id)}" wirklich aus deiner Sammlung entfernen?`)) {
              try {
                const { error } = await supabase
                  .from('collection_cards')
                  .delete()
                  .eq('user_id', currentUser.id)
                  .eq('card_id', card.card_id);

                if (error) throw error;
                await fetchCollectionCards();
                updateDashboardTabCounts();
                container.innerHTML = '';
                renderCollectionTab(container);
              } catch (err) {
                alert("Fehler beim Entfernen: " + err.message);
                cardEl.style.transform = 'translateX(0)';
              }
            } else {
              cardEl.style.transform = 'translateX(0)';
            }
          }, 150);
        } else {
          cardEl.style.transform = 'translateX(0)';
        }
      } else if (isSorting && touchDraggedItem) {
        touchDraggedItem.classList.remove('dragging');
        wrappers.forEach(w => {
          w.style.transform = '';
          w.style.transition = '';
          w.style.zIndex = '';
        });
        touchDraggedItem.style.transform = '';
        touchDraggedItem.style.zIndex = '';

        const clientY = (changedTouches && changedTouches[0]) ? changedTouches[0].clientY : startY;
        const finalDeltaY = clientY - startY;
        const finalShift = Math.round(finalDeltaY / itemHeight);
        const finalTargetIndex = Math.max(0, Math.min(wrappers.length - 1, currentIndex + finalShift));

        if (finalTargetIndex !== currentIndex) {
          if (finalTargetIndex === wrappers.length - 1) {
            list.appendChild(wrapper);
          } else {
            const referenceNode = wrappers[finalTargetIndex + (finalTargetIndex > currentIndex ? 1 : 0)];
            list.insertBefore(wrapper, referenceNode);
          }
          saveCollectionOrder();
        }
        touchDraggedItem = null;
      }
      currentX = 0;
      isSwiping = false;
      isSorting = false;
    };

    cardEl.addEventListener('touchstart', (e) => {
      handleStart(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });

    cardEl.addEventListener('touchmove', (e) => {
      if (!isDragging) return;
      const touch = e.touches[0];
      const deltaX = touch.clientX - startX;
      const deltaY = touch.clientY - startY;

      if (!isSwiping && !isSorting) {
        if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 10) {
          isSwiping = true;
        } else if (Math.abs(deltaY) > Math.abs(deltaX) && Math.abs(deltaY) > 10) {
          if (activeSortOption === 'custom') {
            isSorting = true;
            touchDraggedItem = wrapper;
            touchDraggedItem.classList.add('dragging');
            touchDraggedItem.style.zIndex = '1000';
          }
        }
      }

      if (isSorting) {
        if (e.cancelable) e.preventDefault();
        handleMove(touch.clientX, touch.clientY);
      } else if (isSwiping) {
        handleMove(touch.clientX, touch.clientY);
      }
    }, { passive: false });

    cardEl.addEventListener('touchend', (e) => handleEnd(e.changedTouches), { passive: true });

    const setPurchaseBtn = cardEl.querySelector('[data-action="set-purchase-price"]');
    if (setPurchaseBtn) {
      setPurchaseBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const currentVal = card.purchase_price !== null && card.purchase_price !== undefined ? card.purchase_price : '';
        const newPriceStr = prompt(`Gib deinen Einkaufspreis (EK) für "${cleanCardName(card.card_id)}" ein (€) (leer lassen zum Zurücksetzen):`, currentVal);
        if (newPriceStr === null) return; // Cancel
        
        let valToSet = null;
        if (newPriceStr.trim() !== '') {
          const parsed = parseFloat(newPriceStr.trim().replace(',', '.'));
          if (isNaN(parsed) || parsed < 0) {
            alert('Bitte gib eine gültige positive Zahl ein.');
            return;
          }
          valToSet = parsed;
        }

        try {
          const { error } = await supabase
            .from('collection_cards')
            .update({ purchase_price: valToSet })
            .eq('user_id', currentUser.id)
            .eq('card_id', card.card_id);

          if (error) throw error;

          // Fetch latest data and fully refresh the collection view
          await fetchCollectionCards();
          container.innerHTML = '';
          renderCollectionTab(container);
        } catch (err) {
          alert('Fehler beim Aktualisieren des Einkaufspreises: ' + err.message);
        }
      });
    }

    cardEl.addEventListener('click', () => {
      if (hasMoved) {
        hasMoved = false;
        return;
      }
      loadCardDetails(card.card_id, card.tcg, true, card.image_url);
    });

    const imgEl = cardEl.querySelector('.watchlist-item-img');
    if (imgEl) {
      imgEl.addEventListener('click', (e) => {
        e.stopPropagation();
        showLightbox(card.image_url || '/logo.png');
      });
    }

    const desktopDeleteBtn = cardEl.querySelector('.watchlist-item-desktop-delete');
    if (desktopDeleteBtn) {
      desktopDeleteBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (confirm(`Möchtest du "${cleanCardName(card.card_id)}" wirklich aus deiner Sammlung entfernen?`)) {
          try {
            desktopDeleteBtn.disabled = true;
            const { error } = await supabase
              .from('collection_cards')
              .delete()
              .eq('user_id', currentUser.id)
              .eq('card_id', card.card_id);

            if (error) throw error;
            await fetchCollectionCards();
            updateDashboardTabCounts();
            container.innerHTML = '';
            renderCollectionTab(container);
          } catch (err) {
            alert("Fehler beim Entfernen: " + err.message);
            desktopDeleteBtn.disabled = false;
          }
        }
      });
    }
  }
}

// Reusable Multi-Select Dropdown Component for Analytics Filters
function createMultiSelectDropdown({ label, options, selectedValues, onChange }) {
  const container = document.createElement('div');
  container.className = 'analytics-multiselect';
  container.style.cssText = 'position: relative; display: inline-block;';

  const updateTriggerText = () => {
    if (selectedValues.length === 0 || selectedValues.includes('ALL')) {
      return `Alle ${label}`;
    }
    if (selectedValues.length === 1) {
      const opt = options.find(o => o.value === selectedValues[0]);
      return `${label}: ${opt ? opt.short || opt.label : selectedValues[0]}`;
    }
    return `${label}: ${selectedValues.length} ausgewählt`;
  };

  const btn = document.createElement('button');
  btn.className = 'watchlist-sort-select';
  btn.style.cssText = 'padding: 6px 12px; font-size: 0.78rem; border-radius: 8px; background: rgba(255,255,255,0.06); color: #fff; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; border: 1px solid var(--border-glass); font-weight: 500; min-height: 32px;';
  btn.innerHTML = `<span>${updateTriggerText()}</span> <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 9l6 6 6-6"/></svg>`;

  const popover = document.createElement('div');
  popover.className = 'glass-panel';
  popover.style.cssText = 'display: none; position: absolute; top: calc(100% + 4px); left: 0; z-index: 1000; min-width: 200px; max-height: 260px; overflow-y: auto; padding: 8px; border-radius: 10px; background: rgba(20, 24, 33, 0.96); backdrop-filter: blur(16px); border: 1px solid rgba(255,255,255,0.14); box-shadow: 0 10px 30px rgba(0,0,0,0.6);';

  for (const opt of options) {
    const labelEl = document.createElement('label');
    labelEl.style.cssText = 'display: flex; align-items: center; gap: 8px; padding: 6px 8px; font-size: 0.78rem; cursor: pointer; color: #e2e8f0; border-radius: 6px; transition: background 0.15s; user-select: none; margin-bottom: 2px;';
    labelEl.addEventListener('mouseenter', () => labelEl.style.background = 'rgba(255,255,255,0.08)');
    labelEl.addEventListener('mouseleave', () => labelEl.style.background = 'transparent');

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.value = opt.value;
    chk.checked = selectedValues.includes(opt.value);
    chk.style.cssText = 'accent-color: #60a5fa; cursor: pointer; width: 14px; height: 14px;';

    chk.addEventListener('change', () => {
      if (opt.value === 'ALL') {
        if (chk.checked) {
          selectedValues.length = 0;
          selectedValues.push('ALL');
        } else {
          selectedValues.length = 0;
        }
      } else {
        const allIdx = selectedValues.indexOf('ALL');
        if (allIdx !== -1) selectedValues.splice(allIdx, 1);

        if (chk.checked) {
          if (!selectedValues.includes(opt.value)) selectedValues.push(opt.value);
        } else {
          const idx = selectedValues.indexOf(opt.value);
          if (idx !== -1) selectedValues.splice(idx, 1);
        }

        if (selectedValues.length === 0) {
          selectedValues.push('ALL');
        }
      }

      // Sync all checkbox states in popover
      const allChks = popover.querySelectorAll('input[type="checkbox"]');
      allChks.forEach(c => {
        if (c.value === 'ALL') {
          c.checked = selectedValues.includes('ALL') || selectedValues.length === 0;
        } else {
          c.checked = selectedValues.includes(c.value);
        }
      });

      btn.querySelector('span').textContent = updateTriggerText();
      onChange(selectedValues);
    });

    labelEl.appendChild(chk);
    labelEl.appendChild(document.createTextNode(opt.label));
    popover.appendChild(labelEl);
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isVisible = popover.style.display === 'block';
    document.querySelectorAll('.analytics-multiselect .glass-panel').forEach(p => p.style.display = 'none');
    popover.style.display = isVisible ? 'none' : 'block';
  });

  document.addEventListener('click', () => {
    popover.style.display = 'none';
  });

  popover.addEventListener('click', (e) => e.stopPropagation());

  container.appendChild(btn);
  container.appendChild(popover);
  return container;
}

// Sub-Tab Analytics & Search History Renderer
async function renderAnalyticsTab(container) {
  const dashboard = document.createElement('div');
  dashboard.className = 'dashboard-content analytics-tab-view';
  dashboard.innerHTML = '';
  container.appendChild(dashboard);

  // Render Filter Bar for Condition, Language, Seller Location, TCG (Multi-Select)
  const filterBar = document.createElement('div');
  filterBar.className = 'glass-panel';
  filterBar.style.cssText = 'display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 14px; margin-bottom: 16px; border-radius: 12px; z-index: 50; position: relative;';
  filterBar.innerHTML = `<div id="analytics-filter-controls" style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center; width: 100%;"></div>`;
  dashboard.appendChild(filterBar);

  const controlsContainer = filterBar.querySelector('#analytics-filter-controls');

  const onFilterChange = () => {
    container.innerHTML = '';
    renderAnalyticsTab(container);
  };

  // 1. TCG Multi-Select
  const tcgDropdown = createMultiSelectDropdown({
    label: 'TCGs',
    options: [
      { value: 'ALL', label: 'Alle TCGs' },
      { value: 'Pokemon', label: 'Pokémon' },
      { value: 'OnePiece', label: 'One Piece' }
    ],
    selectedValues: analyticsSelectedTCGs,
    onChange: onFilterChange
  });
  controlsContainer.appendChild(tcgDropdown);

  // 2. Condition Multi-Select
  const condDropdown = createMultiSelectDropdown({
    label: 'Zustände',
    options: [
      { value: 'ALL', label: 'Alle Zustände' },
      { value: 'SEALED', label: 'Sealed (OVP)', short: 'OVP' },
      { value: 'NM', label: 'Near Mint (NM)', short: 'NM' },
      { value: 'EX', label: 'Excellent (EX)', short: 'EX' },
      { value: 'GD', label: 'Good (GD)', short: 'GD' },
      { value: 'LP', label: 'Light Played (LP)', short: 'LP' },
      { value: 'PL', label: 'Played (PL)', short: 'PL' },
      { value: 'PO', label: 'Poor (PO)', short: 'PO' }
    ],
    selectedValues: analyticsSelectedConditions,
    onChange: onFilterChange
  });
  controlsContainer.appendChild(condDropdown);

  // 2b. Product Type Filter (Singles vs Sealed / Displays / UPCs / ETBs)
  const analyticsTypeContainer = document.createElement('div');
  analyticsTypeContainer.className = 'watchlist-sort-container';
  analyticsTypeContainer.innerHTML = `
    <svg style="width: 13px; height: 13px; color: var(--text-muted);" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
      <path d="m3.3 7 8.7 5 8.7-5"/>
      <path d="M12 22V12"/>
    </svg>
    <select id="select-analytics-type" class="watchlist-sort-select" aria-label="Produkttyp Filter" style="font-size: 0.78rem;">
      <option value="all" ${analyticsProductTypeFilter === 'all' ? 'selected' : ''}>Alle Typen</option>
      <option value="singles" ${analyticsProductTypeFilter === 'singles' ? 'selected' : ''}>Einzelkarten</option>
      <option value="sealed" ${analyticsProductTypeFilter === 'sealed' ? 'selected' : ''}>Alle Sealed</option>
      <option value="display" ${analyticsProductTypeFilter === 'display' ? 'selected' : ''}>Displays & Cases</option>
      <option value="upc-promo" ${analyticsProductTypeFilter === 'upc-promo' ? 'selected' : ''}>UPCs & Promo Boxen</option>
      <option value="etb" ${analyticsProductTypeFilter === 'etb' ? 'selected' : ''}>ETBs</option>
      <option value="tin-blister" ${analyticsProductTypeFilter === 'tin-blister' ? 'selected' : ''}>Tins & Blister</option>
      <option value="booster-deck" ${analyticsProductTypeFilter === 'booster-deck' ? 'selected' : ''}>Booster & Decks</option>
    </select>
  `;
  analyticsTypeContainer.querySelector('#select-analytics-type').addEventListener('change', (e) => {
    analyticsProductTypeFilter = e.target.value;
    onFilterChange();
  });
  controlsContainer.appendChild(analyticsTypeContainer);

  // 3. Language Multi-Select
  const langDropdown = createMultiSelectDropdown({
    label: 'Sprachen',
    options: [
      { value: 'ALL', label: 'Alle Sprachen' },
      { value: 'DE', label: 'Deutsch (DE)', short: 'DE' },
      { value: 'EN', label: 'Englisch (EN)', short: 'EN' },
      { value: 'JP', label: 'Japanisch (JP)', short: 'JP' },
      { value: 'FR', label: 'Französisch (FR)', short: 'FR' },
      { value: 'ES', label: 'Spanisch (ES)', short: 'ES' },
      { value: 'IT', label: 'Italienisch (IT)', short: 'IT' }
    ],
    selectedValues: analyticsSelectedLanguages,
    onChange: onFilterChange
  });
  controlsContainer.appendChild(langDropdown);

  // 4. Seller Location Multi-Select
  const locDropdown = createMultiSelectDropdown({
    label: 'Standorte',
    options: [
      { value: 'ALL', label: 'Alle Standorte' },
      { value: 'DE', label: 'Deutschland (DE)', short: 'DE' },
      { value: 'EN', label: 'Großbritannien / EU (EN)', short: 'UK/EU' },
      { value: 'AT', label: 'Österreich (AT)', short: 'AT' },
      { value: 'CH', label: 'Schweiz (CH)', short: 'CH' },
      { value: 'NL', label: 'Niederlande (NL)', short: 'NL' },
      { value: 'FR', label: 'Frankreich (FR)', short: 'FR' },
      { value: 'ES', label: 'Spanien (ES)', short: 'ES' },
      { value: 'IT', label: 'Italienisch (IT)', short: 'IT' }
    ],
    selectedValues: analyticsSelectedLocations,
    onChange: onFilterChange
  });
  controlsContainer.appendChild(locDropdown);

  if (activeSearchQuery) {
    const loadingBox = document.createElement('div');
    loadingBox.className = 'spinner-box';
    loadingBox.style.height = '150px';
    loadingBox.innerHTML = '<div class="spinner"></div>';
    dashboard.appendChild(loadingBox);

    try {
      const qClean = activeSearchQuery.replace(/[\/\\%_]/g, '');
      const altQ = activeSearchQuery.replace('/', '-');
      const numMatch = activeSearchQuery.match(/(\d+)/);
      const numOnly = numMatch ? numMatch[1] : '';

      const searchFilter = [
        `card_id.ilike.%${encodeURIComponent(activeSearchQuery)}%`,
        `card_id.ilike.%${encodeURIComponent(altQ)}%`,
        `card_id.ilike.%${encodeURIComponent(qClean)}%`,
        `comment.ilike.%${encodeURIComponent(activeSearchQuery)}%`
      ];

      const parsedComp = parseCardCodeComponents(activeSearchQuery);
      if (parsedComp) {
        if (parsedComp.fullVariantSlug) searchFilter.push(`card_id.ilike.%${encodeURIComponent(parsedComp.fullVariantSlug)}%`);
        if (parsedComp.setCardCode) searchFilter.push(`card_id.ilike.%${encodeURIComponent(parsedComp.setCardCode)}%`);
        if (parsedComp.searchCode) searchFilter.push(`card_id.ilike.%${encodeURIComponent(parsedComp.searchCode)}%`);
      }

      if (numOnly && numOnly.length >= 2) {
        searchFilter.push(`card_id.ilike.%${encodeURIComponent(numOnly)}%`);
      }

      const { data, error } = await supabase
        .from('price_history')
        .select('card_id, tcg, price, comment, scanned_at')
        .or(searchFilter.join(','))
        .order('scanned_at', { ascending: true });

      if (error) throw error;

      loadingBox.remove();

      const uniqueCardsMap = {};
      for (const row of data || []) {
        const item = parseHistoryItem(row);

        // Apply Multi-Select Condition Filter
        if (analyticsSelectedConditions.length > 0 && !analyticsSelectedConditions.includes('ALL')) {
          if (!item.matchedCondition || !analyticsSelectedConditions.includes(item.matchedCondition.toUpperCase())) {
            continue;
          }
        }

        // Apply Multi-Select Language Filter
        if (analyticsSelectedLanguages.length > 0 && !analyticsSelectedLanguages.includes('ALL')) {
          if (!item.matchedLanguage || !analyticsSelectedLanguages.includes(item.matchedLanguage.toUpperCase())) {
            continue;
          }
        }

        // Apply Multi-Select Seller Location Filter
        if (analyticsSelectedLocations.length > 0 && !analyticsSelectedLocations.includes('ALL')) {
          if (!item.matchedCountry || !analyticsSelectedLocations.includes(item.matchedCountry.toUpperCase())) {
            continue;
          }
        }

        if (!uniqueCardsMap[row.card_id]) {
          uniqueCardsMap[row.card_id] = {
            card_id: row.card_id,
            tcg: row.tcg,
            history: []
          };
        }
        uniqueCardsMap[row.card_id].history.push(item);
      }

      let scannedCards = Object.values(uniqueCardsMap).map(c => {
        const history = c.history;
        const latest = history[history.length - 1];
        const baseline = history[0];
        let img = null;
        for (let i = history.length - 1; i >= 0; i--) {
          if (history[i].imageUrl && !isPlaceholderImage(history[i].imageUrl)) {
            img = history[i].imageUrl;
            break;
          }
        }
        return {
          card_id: c.card_id,
          tcg: c.tcg,
          latest_price: latest ? latest.price : null,
          diff_percent: (baseline && latest && baseline.price > 0) ? ((latest.price - baseline.price) / baseline.price) * 100 : 0,
          image_url: img
        };
      });

      // Filter scanned cards by TCG and product type if specified
      if (analyticsSelectedTCGs.length > 0 && !analyticsSelectedTCGs.includes('ALL')) {
        scannedCards = scannedCards.filter(c => analyticsSelectedTCGs.includes(c.tcg));
      }
      if (analyticsProductTypeFilter !== 'all') {
        scannedCards = scannedCards.filter(c => matchesProductTypeFilter(c.card_id, analyticsProductTypeFilter));
      }

      // Enrich with global custom images
      const cardIdsToLookup = new Set();
      for (const c of scannedCards) {
        if (c.card_id) {
          cardIdsToLookup.add(c.card_id);
          if (c.card_id.startsWith('/')) {
            cardIdsToLookup.add(c.card_id.slice(1));
          } else {
            cardIdsToLookup.add('/' + c.card_id);
          }
        }
      }

      if (cardIdsToLookup.size > 0) {
        try {
          const { data: globalImages, error: globalImagesErr } = await supabase
            .from('card_images')
            .select('card_id, image_url')
            .in('card_id', Array.from(cardIdsToLookup));

          if (!globalImagesErr && globalImages) {
            const imageMap = {};
            for (const img of globalImages) {
              if (img.image_url && !isPlaceholderImage(img.image_url)) {
                imageMap[img.card_id] = img.image_url;
                if (img.card_id.startsWith('/')) {
                  imageMap[img.card_id.slice(1)] = img.image_url;
                } else {
                  imageMap['/' + img.card_id] = img.image_url;
                }
              }
            }
            for (const c of scannedCards) {
              if (imageMap[c.card_id]) {
                c.image_url = imageMap[c.card_id];
              }
            }
          }
        } catch (err) {
          console.error('Error fetching global card images in analytics:', err.message);
        }

        // Strict Set + Number Image Resolution for missing or placeholder images (0% false matching)
        const missingImgCards = scannedCards.filter(c => isPlaceholderImage(c.image_url));
        if (missingImgCards.length > 0) {
          for (const card of missingImgCards) {
            const meta = formatCardMeta(card.card_id, '', '', '', card.tcg);
            const parsed = parseCardCodeComponents(meta.cardCode, meta.nameEn, meta.setNameDe);
            const num = parsed?.cardNum || meta.cardCode.replace(/^[A-Za-z]+[-_\s]*/, '').split('/')[0].replace(/\D/g, '');
            const setSlug = (meta.setNameDe || parsed?.setCode || '').replace(/[-_\s]+/g, '-').trim();

            if (setSlug && num && num.length >= 1 && num.length <= 4) {
              try {
                const { data: matchedImg } = await supabase
                  .from('card_images')
                  .select('image_url')
                  .ilike('card_id', `%${setSlug}%`)
                  .ilike('card_id', `%${num}%`)
                  .limit(5);

                const validMatch = matchedImg?.find(m => m.image_url && !isPlaceholderImage(m.image_url));
                if (validMatch) {
                  card.image_url = validMatch.image_url;
                }
              } catch (err) {}
            }
          }
        }
      }

      // Also search catalog images from card_images so imported cards without price history appear
      try {
        const qClean = activeSearchQuery.replace(/[\/\\%_]/g, '');
        const { data: catalogImages } = await supabase
          .from('card_images')
          .select('card_id, image_url')
          .ilike('card_id', `%${qClean}%`)
          .limit(1000);

        if (catalogImages && catalogImages.length > 0) {
          // Filter out TCG Pocket mobile game cards (image_url or card_id containing /tcgp/)
          let filteredCatalog = catalogImages.filter(item => 
            !item.image_url.includes('/tcgp/') && 
            !item.card_id.includes('/tcgp/') && 
            !item.card_id.includes('PROMO-A') &&
            !isPlaceholderImage(item.image_url)
          );

          if (analyticsSelectedTCGs.length > 0 && !analyticsSelectedTCGs.includes('ALL')) {
            filteredCatalog = filteredCatalog.filter(item => {
              const cardIdLower = item.card_id.toLowerCase();
              const isOnePiece = cardIdLower.includes('onepiece') || cardIdLower.includes('optcg') || /^\/?(OP|ST|EB|PRB|onepiece_)/i.test(item.card_id);
              const itemTcg = isOnePiece ? 'OnePiece' : 'Pokemon';
              return analyticsSelectedTCGs.includes(itemTcg);
            });
          }

          // Deduplicate catalog entries sharing the exact same image_url, preferring full card_id with set name & fraction number
          const imageMapByUrl = new Map();
          for (const item of filteredCatalog) {
            const existing = imageMapByUrl.get(item.image_url);
            if (!existing) {
              imageMapByUrl.set(item.image_url, item);
            } else {
              const curScore = (item.card_id.includes('/') ? 2 : 0) + (/\d+[-/]\d+/.test(item.card_id) ? 3 : 0) + item.card_id.length;
              const oldScore = (existing.card_id.includes('/') ? 2 : 0) + (/\d+[-/]\d+/.test(existing.card_id) ? 3 : 0) + existing.card_id.length;
              if (curScore > oldScore) {
                imageMapByUrl.set(item.image_url, item);
              }
            }
          }

          const existingIds = new Set(scannedCards.map(c => c.card_id));
          for (const item of imageMapByUrl.values()) {
            if (!existingIds.has(item.card_id)) {
              existingIds.add(item.card_id);
              const cardIdLower = item.card_id.toLowerCase();
              const isOnePiece = cardIdLower.includes('onepiece') || cardIdLower.includes('optcg') || /^\/?(OP|ST|EB|PRB|onepiece_)/i.test(item.card_id);

              scannedCards.push({
                card_id: item.card_id,
                tcg: isOnePiece ? 'OnePiece' : 'Pokemon',
                latest_price: null,
                diff_percent: 0,
                image_url: item.image_url
              });
            }
          }
        }
      } catch (err) {}

      if (analyticsProductTypeFilter !== 'all') {
        scannedCards = scannedCards.filter(c => matchesProductTypeFilter(c.card_id, analyticsProductTypeFilter));
      }

      // Base-Layer Search: Official Cardmarket S3 Daily Price Guide (`cm_price_guide`)
      let guideResults = [];
      try {
        guideResults = await searchCardmarketGuide({
          query: activeSearchQuery,
          tcgs: analyticsSelectedTCGs,
          productType: analyticsProductTypeFilter,
          limit: 36
        });
      } catch (err) {
        guideResults = [];
      }

      if (scannedCards.length === 0 && guideResults.length === 0) {
        dashboard.innerHTML = `
          <div class="empty-state glass-panel" style="padding: 32px 16px;">
            <svg class="empty-state-icon" style="width: 32px; height: 32px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
            <p style="font-size: 0.85rem; margin-top: 8px;">Keine Karten oder Displays für "${activeSearchQuery}" in der Datenbank gefunden.</p>
            <button id="btn-clear-search-analytics" style="margin-top: 12px; background: rgba(255,255,255,0.08); border: 1px solid var(--border-glass); color: #fff; padding: 6px 14px; border-radius: 6px; font-size: 0.78rem; cursor: pointer;">Suche zurücksetzen</button>
          </div>
        `;
        const btnClear = dashboard.querySelector('#btn-clear-search-analytics');
        if (btnClear) {
          btnClear.addEventListener('click', () => {
            activeSearchQuery = '';
            const inpSearch = document.querySelector('#inp-search');
            if (inpSearch) inpSearch.value = '';
            container.innerHTML = '';
            renderAnalyticsTab(container);
          });
        }
        return;
      }

      if (scannedCards.length > 0) {
        const headerSec = document.createElement('div');
        headerSec.style.cssText = 'display: flex; justify-content: space-between; align-items: center; width: 100%; margin-bottom: 12px; padding: 0 4px;';
        headerSec.innerHTML = `
          <span style="font-size: 0.9rem; font-weight: 600; color: var(--text-secondary);">Gescannte Karten (${scannedCards.length})</span>
        `;
        dashboard.appendChild(headerSec);

        const list = document.createElement('div');
        list.className = 'watchlist-list';
        dashboard.appendChild(list);

        for (const card of scannedCards) {
          const priceText = card.latest_price !== null && card.latest_price !== undefined ? `${card.latest_price.toFixed(2)} €` : '-- €';
          let diffText = '0.00%';
          let diffClass = 'stable';
          if (card.diff_percent < 0) {
            diffText = `${card.diff_percent.toFixed(2)}%`;
            diffClass = 'gain';
          } else if (card.diff_percent > 0) {
            diffText = `+${card.diff_percent.toFixed(2)}%`;
            diffClass = 'loss';
          }

          const titleInfo = splitCardTitle(card.card_id, card.tcg);

          const itemEl = document.createElement('div');
          itemEl.className = 'watchlist-item-wrapper';
          itemEl.innerHTML = `
            <div class="watchlist-item glass-panel" data-card-id="${card.card_id}">
              <div class="watchlist-item-img-container">
                <img class="watchlist-item-img ${titleInfo.isSealed ? 'is-sealed' : ''}" src="${getProxiedImageUrl(card.image_url)}" loading="lazy" decoding="async" fetchpriority="low" referrerpolicy="no-referrer" onerror="handleCardImageError(this)">
              </div>
              <div class="watchlist-item-info">
                <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                  <span class="watchlist-item-tcg">${card.tcg}</span>
                  ${renderSealedTypeBadgeHtml(titleInfo)}
                </div>
                <span class="watchlist-item-name">${titleInfo.name}</span>
                <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px;">
                  ${titleInfo.setName ? `<span style="font-size: 0.72rem; color: #a1a1aa;">📁 ${titleInfo.setName}</span>` : ''}
                  ${titleInfo.number ? `<span class="watchlist-item-number" style="margin: 0;">${titleInfo.number}</span>` : ''}
                  ${titleInfo.variant ? `<span style="font-size: 0.68rem; font-weight: 700; color: #d8b4fe; background: rgba(168, 85, 247, 0.15); border: 1px solid rgba(168, 85, 247, 0.3); padding: 1px 6px; border-radius: 4px;">${titleInfo.variant}</span>` : ''}
                </div>
              </div>
              <div class="watchlist-item-price-col">
                <span class="watchlist-item-price">${priceText}</span>
                <span class="diff-badge ${diffClass}">${diffText}</span>
                <a href="${getTCGPlayerSearchUrl(titleInfo, card)}" target="_blank" rel="noopener noreferrer" class="tcgplayer-link-chip" style="font-size: 0.68rem; color: #60a5fa; margin-top: 2px; text-decoration: none; display: inline-flex; align-items: center; gap: 2px; font-weight: 600;" title="Auf TCGPlayer ansehen" onclick="event.stopPropagation();">
                  TCGP ↗
                </a>
              </div>
            </div>
          `;
          list.appendChild(itemEl);

          if (card.image_url) {
            try { localStorage.setItem(`img_cache_${card.card_id}`, card.image_url); } catch (e) {}
          }

          const cardEl = itemEl.querySelector('.watchlist-item');
          cardEl.addEventListener('click', () => {
            addToHistory(card.card_id, card.tcg);
            loadCardDetails(card.card_id, card.tcg, true, card.image_url);
          });

          const imgEl = itemEl.querySelector('.watchlist-item-img');
          if (imgEl) {
            imgEl.addEventListener('click', (e) => {
              e.stopPropagation();
              showLightbox(card.image_url || '/logo.png');
            });
          }
        }
      }

      if (guideResults.length > 0) {
        const guideHeader = document.createElement('div');
        guideHeader.className = 'cm-guide-section-header';
        guideHeader.style.marginTop = scannedCards.length > 0 ? '20px' : '0px';
        guideHeader.innerHTML = `
          <span style="font-size: 0.88rem; font-weight: 600; color: var(--text-secondary);">Cardmarket S3 Price Guide (${guideResults.length})</span>
          <span class="cm-guide-pill">Basis-Trend · Täglich</span>
        `;
        dashboard.appendChild(guideHeader);

        const guideList = document.createElement('div');
        guideList.className = 'watchlist-list';
        dashboard.appendChild(guideList);

        for (const gItem of guideResults) {
          const trendVal = gItem.primary_price;
          const priceText = trendVal !== null ? `${trendVal.toFixed(2)} €` : '-- €';
          const lowText = gItem.low !== null && gItem.low !== undefined ? `Ab ${parseFloat(gItem.low).toFixed(2)} €` : 'Tages-Trend';
          const sealedBadge = gItem.is_sealed
            ? renderSealedTypeBadgeHtml({ isSealed: true, productTypeLabel: gItem.product_type_label })
            : '';

          const rowEl = document.createElement('div');
          rowEl.className = 'watchlist-item-wrapper';
          rowEl.innerHTML = `
            <div class="watchlist-item glass-panel cm-guide-row" role="button" tabindex="0">
              <div class="cm-guide-icon-box ${gItem.is_sealed ? 'is-sealed' : ''}" aria-hidden="true">
                ${gItem.is_sealed
                  ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`
                  : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/></svg>`}
              </div>
              <div class="watchlist-item-info">
                <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                  <span class="watchlist-item-tcg">${gItem.tcg}</span>
                  ${sealedBadge}
                  <span class="cm-guide-badge">S3 Guide</span>
                </div>
                <span class="watchlist-item-name">${gItem.name}</span>
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 2px;">
                  <span style="font-size: 0.72rem; color: var(--text-muted);">${gItem.category_name || gItem.product_type_label}</span>
                  <span style="font-size: 0.7rem; color: var(--text-muted); font-variant-numeric: tabular-nums;">#${gItem.id_product}</span>
                </div>
              </div>
              <div class="watchlist-item-price-col">
                <span class="watchlist-item-price">${priceText}</span>
                <span class="cm-guide-subprice">${lowText}</span>
                <a href="${gItem.cardmarket_search_url}" target="_blank" rel="noopener noreferrer" class="tcgplayer-link-chip" style="font-size: 0.68rem; color: var(--text-secondary); margin-top: 2px; text-decoration: none; display: inline-flex; align-items: center; gap: 2px; font-weight: 600;" title="Auf Cardmarket öffnen" onclick="event.stopPropagation();">
                  CM ↗
                </a>
              </div>
            </div>
          `;
          guideList.appendChild(rowEl);

          const triggerOpen = () => openCardmarketGuideDetailModal(gItem);
          const cardBtn = rowEl.querySelector('.cm-guide-row');
          cardBtn.addEventListener('click', triggerOpen);
          cardBtn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              triggerOpen();
            }
          });
        }
      }
    } catch (err) {
      loadingBox.remove();
      dashboard.innerHTML = `<p style="color: #f87171; padding: 16px;">Fehler beim Laden: ${err.message}</p>`;
    }
    return;
  }

  const recentSearches = searchHistory.slice(0, 5);

  if (recentSearches.length === 0) {
    dashboard.innerHTML += `
      <div class="empty-state glass-panel" style="padding: 32px 16px;">
        <svg class="empty-state-icon" style="width: 32px; height: 32px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
        <p style="font-size: 0.85rem; margin-top: 8px;">Kein Suchverlauf vorhanden. Nutze das obere Suchfeld, um Karten zu suchen.</p>
      </div>
    `;
    return;
  }

  const list = document.createElement('div');
  list.className = 'analytics-history-list';
  dashboard.appendChild(list);

  recentSearches.forEach((item, idx) => {
    const cardId = typeof item === 'object' ? item.cardId : item;
    const tcg = typeof item === 'object' ? item.tcg : 'Unbekannt';

    const itemEl = document.createElement('div');
    itemEl.className = 'analytics-history-item glass-panel';
    itemEl.innerHTML = `
      <div class="analytics-history-item-left">
        <svg class="analytics-history-icon" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <div style="display: flex; flex-direction: column;">
          <span class="analytics-history-text">${cleanCardName(cardId)}</span>
          <span class="analytics-history-tcg">${tcg}</span>
        </div>
      </div>
      <button class="btn-delete-history-item" data-idx="${idx}" title="Eintrag löschen">
        <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="14" height="14">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    `;
    list.appendChild(itemEl);

    itemEl.addEventListener('click', async (e) => {
      if (e.target.closest('.btn-delete-history-item')) return;
      await loadCardDetails(cardId, tcg);
    });
    itemEl.querySelector('.btn-delete-history-item').addEventListener('click', (e) => {
      e.stopPropagation();
      searchHistory.splice(idx, 1);
      safeSaveSearchHistory();
      container.innerHTML = '';
      renderAnalyticsTab(container);
    });
  });
}

function buildCardmarketSearchUrl(item) {
  let cardId = '';
  let rawFullName = '';
  let code = '';
  let rawSet = '';
  let rawCond = 'NM';
  let rawLoc = 'DE';
  let rawLang = 'EN';

  if (typeof item === 'string') {
    cardId = item;
  } else if (item) {
    cardId = item.cardDetails?.cardmarket_url || item.cardId || item.card_id || '';
    rawFullName = item.detectedName || item.rawName || item.name || '';
    code = item.detectedCode || item.rawCode || item.code || '';
    rawSet = item.rawSet || item.cardDetails?.set_name || item.cardDetails?.expansion || '';
    rawCond = item.rawCondition || 'NM';
    rawLoc = item.rawLocation || 'DE';
    rawLang = item.rawLanguage || 'EN';
  }

  const CONDITION_URL_MAP = {
    "MT": "1", "NM": "2", "EX": "3", "GD": "4", "LP": "5", "PL": "6", "PO": "7"
  };
  const LANGUAGE_URL_MAP = {
    "EN": "1", "FR": "2", "DE": "3", "ES": "4", "IT": "5", "JP": "7", "ZH": "8", "KO": "10"
  };

  const minConditionVal = CONDITION_URL_MAP[rawCond] || '2';
  const sellerCountryVal = rawLoc === 'DE' ? '7' : '';
  const languageVal = LANGUAGE_URL_MAP[rawLang] || '1';

  const isSealedItem = classifyProductFromId(cardId).isSealed;

  // Direct Cardmarket URL path if matched in DB e.g. "/de/OnePiece/Products/Singles/..." or "https://www.cardmarket.com..."
  if (cardId && !cardId.startsWith('/Manual/') && (cardId.startsWith('/') || cardId.includes('cardmarket.com'))) {
    let baseUrl = cardId.startsWith('/') ? `https://www.cardmarket.com${cardId}` : cardId;
    try {
      const urlObj = new URL(baseUrl);
      if (!isSealedItem) {
        urlObj.searchParams.set('minCondition', minConditionVal);
      } else {
        urlObj.searchParams.delete('minCondition');
      }
      if (sellerCountryVal) urlObj.searchParams.set('sellerCountry', sellerCountryVal);
      if (languageVal) urlObj.searchParams.set('language', languageVal);
      return urlObj.toString();
    } catch (e) {}
  }

  // Parse details from cardId path if available e.g. "/Pokemon/Products/Singles/Obsidian-Flammen/Glurak-ex-183-165"
  if (cardId.includes('/') && !cardId.startsWith('/Manual/')) {
    const parts = cardId.split('/').filter(Boolean);
    const lastPart = parts.pop() || '';
    if (parts.length >= 1) {
      const setSlug = parts[parts.length - 1];
      if (setSlug && setSlug.toLowerCase() !== 'singles' && setSlug.toLowerCase() !== 'products') {
        if (!rawSet) rawSet = setSlug.replace(/[-_]/g, ' ').trim();
      }
    }
    if (!rawFullName) {
      rawFullName = lastPart.replace(/[-_]/g, ' ').trim();
    }
  }

  // Extract set name from parentheses if present
  if (!rawSet && rawFullName.includes('(')) {
    const match = rawFullName.match(/\(([^)]+)\)/);
    if (match && match[1]) rawSet = match[1].trim();
  }

  let cleanName = rawFullName.replace(/\([^)]*\)/g, '').split(/\s+LV\./i)[0].trim();
  if (!cleanName || cleanName.toLowerCase() === 'karte') cleanName = '';
  let cleanSet = (rawSet || '').trim();
  
  if (!code) {
    code = extractCardCode(rawFullName) || '';
  }

  let searchQuery = '';

  const parsedComp = parseCardCodeComponents(code, rawFullName, cleanSet);
  if (parsedComp) {
    const cardNum = parsedComp.cardNumPad || parsedComp.cardNum;
    // 1. Asian Compound Codes (e.g. CBB4C 2306/07 or CBB4C 2306 -> CBB4C23)
    if (parsedComp.isCompound && parsedComp.setCardCode) {
      searchQuery = parsedComp.setCardCode; // e.g. 'CBB4C23', 'CBB1C07'
    } else if (parsedComp.setCode && cardNum) {
      if (/^(OP|ST|EB|PRB|FB|FS|BT|RA|LOB|MP)\d*/i.test(parsedComp.setCode)) {
        searchQuery = `${parsedComp.setCode}-${cardNum}`;
      } else {
        searchQuery = `${parsedComp.setCode}${cardNum}`;
      }
    }
  }

  if (!searchQuery && code) {
    const setNumMatch = code.match(/^([A-Za-z0-9\-_]{2,10})[-\s]+(\d{1,4})(?:[\/-]\d{1,4})?$/);
    if (setNumMatch) {
      const setPrefix = setNumMatch[1].toUpperCase();
      const cardNum = setNumMatch[2];
      if (/^(OP|ST|EB|PRB|FB|FS|BT|RA|LOB|MP)\d*/i.test(setPrefix)) {
        searchQuery = `${setPrefix}-${cardNum}`;
      } else {
        searchQuery = `${setPrefix}${cardNum}`;
      }
    } else if (/^[A-Za-z0-9]{2,6}[-\s]+[A-Za-z0-9\-]+$/.test(code)) {
      searchQuery = code.replace(/\/\d+$/, '');
    } else if (/^\d{1,4}\/\d{2,4}$/.test(code) || /^\d+$/.test(code)) {
      searchQuery = cleanName ? `${cleanName} ${code}` : code;
    } else {
      searchQuery = code.replace(/^([A-Za-z0-9]{2,6})\s+(\d{1,4})/i, '$1$2');
    }
  } else if (!searchQuery) {
    searchQuery = [cleanName, cleanSet].filter(Boolean).join(' ') || 'Karte';
  }

  function getGameSlug(item, code = '') {
    const tcg = (item.detectedTcg || item.tcg || '').toLowerCase();
    const c = code.toUpperCase();
    if (tcg === 'onepiece' || tcg === 'one piece' || c.startsWith('OP') || c.startsWith('ST') || c.startsWith('EB') || c.startsWith('PRB')) return 'OnePiece';
    if (tcg === 'yugioh' || tcg === 'yu-gi-oh') return 'YuGiOh';
    if (tcg === 'lorcana') return 'Lorcana';
    if (tcg === 'dragonball' || tcg === 'dragon ball' || c.startsWith('FB') || c.startsWith('FS') || c.startsWith('BT')) return 'DragonBall';
    if (tcg === 'magic' || tcg === 'mtg') return 'Magic';
    if (tcg === 'starwarsunlimited' || tcg === 'star wars') return 'StarWarsUnlimited';
    if (tcg === 'digimon') return 'Digimon';
    return 'Pokemon';
  }

  const gameSlug = getGameSlug(item, code);
  const cmSearchUrl = new URL(`https://www.cardmarket.com/de/${gameSlug}/Products/Search`);
  cmSearchUrl.searchParams.set('searchString', searchQuery.trim());
  if (minConditionVal && !isSealedItem) cmSearchUrl.searchParams.set('minCondition', minConditionVal);
  if (sellerCountryVal) cmSearchUrl.searchParams.set('sellerCountry', sellerCountryVal);
  if (languageVal) cmSearchUrl.searchParams.set('language', languageVal);

  return cmSearchUrl.toString();
}

// Bulk Scan Tab Renderer
function renderBulkScanTab(container) {
  container.innerHTML = '';

  const wrapper = document.createElement('div');
  wrapper.className = 'dashboard-content bulk-scan-view';
  wrapper.innerHTML = `
    <div class="glass-panel bulk-scan-container">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.5rem; flex-wrap: wrap; gap: 1rem;">
        <div>
          <h2 style="font-size: 1.35rem; font-weight: 700; color: #fff; margin: 0 0 0.25rem 0; display: flex; align-items: center; gap: 10px;">
            <svg style="width: 22px; height: 22px; color: #a1a1aa;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            Bulk Scan & Whatnot CSV Importer
          </h2>
          <p style="color: #94a3b8; font-size: 0.9rem; margin: 0;">Lade eine Whatnot Bulk-Upload CSV (z. B. aus ScanConverter3000) oder PaperStream / TCG CSV hoch, um Kartendaten & Marktpreise abzufragen.</p>
        </div>
        <button class="shadcn-btn shadcn-btn-secondary" id="btn-new-csv-upload" style="display: none;">
          <svg style="width: 14px; height: 14px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
          </svg>
          Neue CSV laden
        </button>
      </div>

      <div class="dropzone-box" id="csv-dropzone" style="cursor: pointer;">
        <div class="dropzone-icon" style="margin-bottom: 12px;">
          <svg style="width: 44px; height: 44px; color: #71717a; margin: 0 auto; display: block;" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
          </svg>
        </div>
        <h3 style="color: #f8fafc; font-size: 1.15rem; margin: 0 0 0.5rem 0; font-weight: 700;">Whatnot / ScanConverter3000 / TCG CSV-Datei hier ablegen</h3>
        <p style="color: #94a3b8; font-size: 0.9rem; margin: 0 0 1.25rem 0;">oder Klicke auf die gesamte Fläche zum Durchsuchen deiner Dateien</p>
        <input type="file" id="csv-file-input" accept=".csv,.txt" style="display: none;" />
        <button class="shadcn-btn shadcn-btn-primary" id="btn-select-csv" type="button">
          <svg style="width: 15px; height: 15px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
          </svg>
          CSV-Datei auswählen
        </button>
      </div>

      <div id="bulk-processing-indicator" style="display: none; text-align: center; padding: 2.5rem 1.5rem;">
        <div class="spinner" style="margin: 0 auto 1.25rem auto;"></div>
        <p id="bulk-progress-text" style="color: #e2e8f0; font-size: 1rem; font-weight: 600; margin: 0 0 0.75rem 0;">Analysiere Scans & frage Cardmarket Live-Preise ab...</p>
        <div style="max-width: 380px; height: 8px; background: rgba(255,255,255,0.08); border-radius: 999px; margin: 0 auto; overflow: hidden; border: 1px solid rgba(255,255,255,0.1);">
          <div id="bulk-progress-bar" style="width: 0%; height: 100%; background: linear-gradient(90deg, #3b82f6, #60a5fa); transition: width 0.1s ease; border-radius: 999px;"></div>
        </div>
      </div>

      <div id="bulk-results-area" style="display: none;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin: 1.5rem 0 1rem 0; flex-wrap: wrap; gap: 1rem;">
          <h3 style="color: #fff; font-size: 1.15rem; margin: 0; font-weight: 700;" id="scan-summary-title">Gescannt: 0 Karten</h3>
          <div style="display: flex; gap: 0.75rem; flex-wrap: wrap; align-items: center;">
            <button class="shadcn-btn shadcn-btn-secondary" id="btn-open-set-builder" type="button" title="Pipeline Builder: Karten in konfigurierbare Sets & Mystery Packs aufteilen und sortieren" style="border-color: rgba(168, 85, 247, 0.4); color: #d8b4fe;">
              <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
              </svg>
              Pipeline Builder
            </button>
            <button class="shadcn-btn shadcn-btn-secondary" id="btn-fetch-tcggo-missing" type="button" title="Fragt fehlende CM-Preise für alle noch unbewerteten Karten gezielt über TCGGO Ultra (Near Mint) ab" style="border-color: rgba(56, 189, 248, 0.4); color: #7dd3fc;">
              <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
              </svg>
              TCGGO Preise abfragen
            </button>
            <button class="shadcn-btn shadcn-btn-secondary" id="btn-refresh-bulk-db" type="button" title="Fragt Supabase neu ab nach kürzlich gescannten Preisen & Bildern">
              <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              DB-Daten aktualisieren
            </button>
            <button class="shadcn-btn shadcn-btn-primary" id="btn-send-to-overlay" type="button">
              <svg style="width: 15px; height: 15px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <line x1="8" y1="21" x2="16" y2="21" />
                <line x1="12" y1="17" x2="12" y2="21" />
              </svg>
              An Stream Overlay senden
            </button>
            <button class="shadcn-btn shadcn-btn-secondary" id="btn-save-scans-coll" type="button">
              <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
              </svg>
              In Sammlung speichern
            </button>
            <button class="shadcn-btn shadcn-btn-secondary" id="btn-export-enriched-csv" type="button">
              <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
              </svg>
              CSV herunterladen
            </button>
          </div>
        </div>

        <!-- Pipeline Value & Price Coverage Summary -->
        <div class="bulk-pipeline-summary" id="bulk-pipeline-summary">
          <div class="bulk-kpi-card is-primary">
            <span class="bulk-kpi-eyebrow">Gesamtwert Pipeline</span>
            <span class="bulk-kpi-value is-success" id="bulk-kpi-total-value">0,00 €</span>
            <span class="bulk-kpi-sub" id="bulk-kpi-total-sub">0 von 0 Karten bewertet</span>
          </div>
          <div class="bulk-kpi-card">
            <span class="bulk-kpi-eyebrow">Ø Wert / Karte</span>
            <span class="bulk-kpi-value" id="bulk-kpi-avg-value">0,00 €</span>
            <span class="bulk-kpi-sub" id="bulk-kpi-avg-sub">über bewertete Karten</span>
          </div>
          <div class="bulk-kpi-card">
            <span class="bulk-kpi-eyebrow">Mit CM Preis</span>
            <span class="bulk-kpi-value" id="bulk-kpi-priced-value">0</span>
            <span class="bulk-kpi-sub" id="bulk-kpi-priced-sub">0 % abgedeckt</span>
          </div>
          <button type="button" class="bulk-kpi-card is-interactive" id="bulk-kpi-missing-btn" aria-pressed="false" title="Klicken, um nur Karten ohne CM Preis anzuzeigen">
            <span class="bulk-kpi-eyebrow">Ohne CM Preis</span>
            <span class="bulk-kpi-value is-warn" id="bulk-kpi-missing-value">0</span>
            <span class="bulk-kpi-sub" id="bulk-kpi-missing-sub">Klicken zum Filtern</span>
          </button>
        </div>

        <!-- Filter & Auto-Refresh Toolbar -->
        <div class="bulk-filter-toolbar" id="bulk-filter-toolbar">
          <div class="bulk-filter-group" role="group" aria-label="Karten nach Cardmarket-Preis filtern">
            <button type="button" class="bulk-filter-pill active" data-bulk-filter="all" aria-pressed="true">
              <span>Alle</span>
              <span class="bulk-filter-count" id="bulk-filter-count-all">0</span>
            </button>
            <button type="button" class="bulk-filter-pill" data-bulk-filter="no-cm-price" aria-pressed="false">
              <span class="bulk-filter-dot is-warn" aria-hidden="true"></span>
              <span>Ohne CM Preis</span>
              <span class="bulk-filter-count is-warn" id="bulk-filter-count-missing">0</span>
            </button>
            <button type="button" class="bulk-filter-pill" data-bulk-filter="has-cm-price" aria-pressed="false">
              <span class="bulk-filter-dot is-ok" aria-hidden="true"></span>
              <span>Mit CM Preis</span>
              <span class="bulk-filter-count is-ok" id="bulk-filter-count-priced">0</span>
            </button>
          </div>
          <div class="bulk-filter-meta">
            <span class="bulk-auto-refresh-pill" id="bulk-auto-refresh-status" aria-live="polite" style="display: none;"></span>
            <div class="bulk-delta-unit-switch" id="bulk-delta-unit-toggle" role="group" aria-label="Preisänderung anzeigen in Prozent oder Euro" style="display: none;">
              <button type="button" class="bulk-delta-unit-opt ${bulkDeltaDisplayMode === 'percent' ? 'active' : ''}" data-delta-unit="percent" aria-pressed="${bulkDeltaDisplayMode === 'percent' ? 'true' : 'false'}" title="Preisänderung in Prozent anzeigen">Δ %</button>
              <button type="button" class="bulk-delta-unit-opt ${bulkDeltaDisplayMode === 'eur' ? 'active' : ''}" data-delta-unit="eur" aria-pressed="${bulkDeltaDisplayMode === 'eur' ? 'true' : 'false'}" title="Preisänderung in Euro anzeigen">Δ €</button>
            </div>
            <span class="bulk-visible-count" id="bulk-visible-count">0 Karten angezeigt</span>
          </div>
        </div>

        <div class="review-table-container glass-panel">
          <table class="review-table">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Karte / Code</th>
                <th scope="col">Titel</th>
                <th scope="col">Letzter CM Preis</th>
                <th scope="col">Letzter Check & Filter</th>
                <th scope="col">Status</th>
                <th scope="col" style="text-align: right;">Cardmarket</th>
              </tr>
            </thead>
            <tbody id="scan-review-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `;
  container.appendChild(wrapper);

  const dropzone = wrapper.querySelector('#csv-dropzone');
  const fileInput = wrapper.querySelector('#csv-file-input');
  const btnSelect = wrapper.querySelector('#btn-select-csv');
  const btnNewUpload = wrapper.querySelector('#btn-new-csv-upload');
  const btnRefreshBulkDb = wrapper.querySelector('#btn-refresh-bulk-db');
  const btnFetchTcggoMissing = wrapper.querySelector('#btn-fetch-tcggo-missing');
  const btnOpenSetBuilder = wrapper.querySelector('#btn-open-set-builder');
  const processingInd = wrapper.querySelector('#bulk-processing-indicator');
  const resultsArea = wrapper.querySelector('#bulk-results-area');
  const tbody = wrapper.querySelector('#scan-review-tbody');
  const summaryTitle = wrapper.querySelector('#scan-summary-title');
  const btnSendOverlay = wrapper.querySelector('#btn-send-to-overlay');
  const btnSaveColl = wrapper.querySelector('#btn-save-scans-coll');
  const btnExportCsv = wrapper.querySelector('#btn-export-enriched-csv');
  const kpiTotalValue = wrapper.querySelector('#bulk-kpi-total-value');
  const kpiTotalSub = wrapper.querySelector('#bulk-kpi-total-sub');
  const kpiAvgValue = wrapper.querySelector('#bulk-kpi-avg-value');
  const kpiAvgSub = wrapper.querySelector('#bulk-kpi-avg-sub');
  const kpiPricedValue = wrapper.querySelector('#bulk-kpi-priced-value');
  const kpiPricedSub = wrapper.querySelector('#bulk-kpi-priced-sub');
  const kpiMissingBtn = wrapper.querySelector('#bulk-kpi-missing-btn');
  const kpiMissingValue = wrapper.querySelector('#bulk-kpi-missing-value');
  const kpiMissingSub = wrapper.querySelector('#bulk-kpi-missing-sub');
  const filterButtons = wrapper.querySelectorAll('[data-bulk-filter]');
  const filterCountAll = wrapper.querySelector('#bulk-filter-count-all');
  const filterCountMissing = wrapper.querySelector('#bulk-filter-count-missing');
  const filterCountPriced = wrapper.querySelector('#bulk-filter-count-priced');
  const autoRefreshStatusEl = wrapper.querySelector('#bulk-auto-refresh-status');
  const deltaUnitToggleEl = wrapper.querySelector('#bulk-delta-unit-toggle');
  const visibleCountEl = wrapper.querySelector('#bulk-visible-count');

  function syncDeltaUnitToggleUi(items = bulkScannerInstance.scanItems || []) {
    if (!deltaUnitToggleEl) return;
    const hasAnyDelta = items.some((it) => Boolean(it && it.priceDelta && !it.isManualPrice && hasBulkCardmarketPrice(it)));
    deltaUnitToggleEl.style.display = hasAnyDelta ? 'inline-flex' : 'none';
    deltaUnitToggleEl.querySelectorAll('[data-delta-unit]').forEach((btn) => {
      const isAct = btn.getAttribute('data-delta-unit') === bulkDeltaDisplayMode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
    });
  }

  function setBulkDeltaDisplayMode(nextMode) {
    const resolved = nextMode === 'eur' || nextMode === 'percent'
      ? nextMode
      : (bulkDeltaDisplayMode === 'percent' ? 'eur' : 'percent');
    bulkDeltaDisplayMode = resolved;
    try {
      localStorage.setItem('bulk_delta_display_mode', resolved);
    } catch (e) {}

    const itemsById = new Map((bulkScannerInstance.scanItems || []).map((it) => [String(it.id), it]));
    tbody.querySelectorAll('.bulk-price-delta-btn[data-delta-item-id]').forEach((btn) => {
      const id = btn.getAttribute('data-delta-item-id');
      const item = itemsById.get(String(id));
      const pres = getBulkDeltaPresentation(item, resolved);
      if (!pres) return;
      const valSpan = btn.querySelector('.bulk-delta-value');
      if (valSpan) valSpan.textContent = pres.displayText;
      btn.setAttribute('aria-pressed', pres.useEur ? 'true' : 'false');
      btn.setAttribute('aria-label', pres.ariaLabel);
      btn.setAttribute('title', pres.tooltip);
    });
    syncDeltaUnitToggleUi(bulkScannerInstance.scanItems || []);
  }

  if (deltaUnitToggleEl) {
    deltaUnitToggleEl.querySelectorAll('[data-delta-unit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetMode = btn.getAttribute('data-delta-unit');
        if (targetMode && targetMode !== bulkDeltaDisplayMode) {
          setBulkDeltaDisplayMode(targetMode);
        }
      });
    });
  }

  function updateAutoRefreshStatus(state, count = 0) {
    if (!autoRefreshStatusEl) return;
    if (state === 'checking') {
      autoRefreshStatusEl.style.display = 'inline-flex';
      autoRefreshStatusEl.className = 'bulk-auto-refresh-pill is-checking';
      autoRefreshStatusEl.innerHTML = `
        <span class="bulk-mini-spinner" aria-hidden="true"></span>
        <span>${count > 1 ? `Prüfe ${count} CM-Preise...` : 'Prüfe CM-Preis...'}</span>
      `;
    } else if (state === 'waiting' && count > 0) {
      autoRefreshStatusEl.style.display = 'inline-flex';
      autoRefreshStatusEl.className = 'bulk-auto-refresh-pill is-waiting';
      autoRefreshStatusEl.innerHTML = `
        <span class="bulk-pulse-dot" aria-hidden="true"></span>
        <span>Auto-Refresh bereit (${count === 1 ? '1 CM-Tab' : `${count} CM-Tabs`})</span>
      `;
    } else {
      autoRefreshStatusEl.style.display = 'none';
      autoRefreshStatusEl.textContent = '';
    }
  }

  function updatePipelineSummaryAndFilters(items = []) {
    const stats = calculateBulkPipelineStats(items);
    summaryTitle.textContent = `Gescannt: ${stats.totalCards} Karten • Pipeline: ${formatBulkEuro(stats.totalValue)}`;

    if (kpiTotalValue) kpiTotalValue.textContent = formatBulkEuro(stats.totalValue);
    if (kpiTotalSub) {
      kpiTotalSub.textContent =
        stats.totalUnits > stats.totalCards
          ? `${stats.pricedCount} von ${stats.totalCards} Karten (${stats.totalUnits} Stk.)`
          : `${stats.pricedCount} von ${stats.totalCards} Karten bewertet`;
    }

    if (kpiAvgValue) kpiAvgValue.textContent = formatBulkEuro(stats.avgPriced);
    if (kpiAvgSub) {
      kpiAvgSub.textContent =
        stats.missingCount > 0
          ? `Ø gesamt: ${formatBulkEuro(stats.avgOverall)}`
          : `über alle ${stats.totalCards} Karten`;
    }

    if (kpiPricedValue) {
      kpiPricedValue.innerHTML = `${stats.pricedCount} <span class="bulk-kpi-denom">/ ${stats.totalCards}</span>`;
    }
    if (kpiPricedSub) kpiPricedSub.textContent = `${stats.coveragePct} % abgedeckt`;

    if (kpiMissingValue) {
      kpiMissingValue.textContent = String(stats.missingCount);
      kpiMissingValue.classList.toggle('is-warn', stats.missingCount > 0);
      kpiMissingValue.classList.toggle('is-success', stats.missingCount === 0);
    }
    const isMissingFilterActive = bulkScanPriceFilter === 'no-cm-price';
    if (kpiMissingBtn) {
      kpiMissingBtn.classList.toggle('is-active', isMissingFilterActive);
      kpiMissingBtn.setAttribute('aria-pressed', isMissingFilterActive ? 'true' : 'false');
    }
    if (kpiMissingSub) {
      if (isMissingFilterActive) {
        kpiMissingSub.textContent = 'Filter aktiv (Klicken für Alle)';
      } else if (stats.missingCount === 0) {
        kpiMissingSub.textContent = 'Alle Preise erfasst';
      } else {
        kpiMissingSub.textContent = 'Klicken zum Filtern';
      }
    }

    if (filterCountAll) filterCountAll.textContent = String(stats.totalCards);
    if (filterCountMissing) filterCountMissing.textContent = String(stats.missingCount);
    if (filterCountPriced) filterCountPriced.textContent = String(stats.pricedCount);

    filterButtons.forEach((btn) => {
      const val = btn.getAttribute('data-bulk-filter');
      const isActive = val === bulkScanPriceFilter;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
  }

  function applyBulkPriceFilter(nextFilter) {
    bulkScanPriceFilter = nextFilter;
    // Clicking any filter resets recently-resolved pinning so "Ohne CM Preis" cleanly shows remaining missing items
    bulkRecentlyRefreshedIds.clear();
    renderResults(bulkScannerInstance.scanItems || []);
  }

  filterButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextFilter = btn.getAttribute('data-bulk-filter') || 'all';
      applyBulkPriceFilter(nextFilter);
    });
  });

  if (kpiMissingBtn) {
    kpiMissingBtn.addEventListener('click', () => {
      applyBulkPriceFilter(bulkScanPriceFilter === 'no-cm-price' ? 'all' : 'no-cm-price');
    });
  }

  activeBulkScanStatusUpdater = updateAutoRefreshStatus;
  activeBulkScanRefreshRenderer = () => {
    if (document.body.contains(wrapper) && bulkScannerInstance.scanItems && bulkScannerInstance.scanItems.length > 0) {
      renderResults(bulkScannerInstance.scanItems);
    }
  };

  if (btnOpenSetBuilder) {
    btnOpenSetBuilder.addEventListener('click', () => {
      openSetBuilderModal(setBuilderInstance.getSets().length > 0 ? 'overview' : 'generate');
    });
  }

  btnRefreshBulkDb.addEventListener('click', async () => {
    if (!bulkScannerInstance.scanItems || bulkScannerInstance.scanItems.length === 0) return;
    btnRefreshBulkDb.disabled = true;
    const origText = btnRefreshBulkDb.textContent;
    btnRefreshBulkDb.textContent = '🔄 DB wird durchsucht...';
    try {
      // Always force-refresh the remote `/Manual/*` index from Supabase before scanning items
      await fetchRemoteManualPricesIndex(true);
      const items = bulkScannerInstance.scanItems;
      const CONCURRENCY = 6;
      let currentIndex = 0;
      let refreshedCount = 0;
      const worker = async () => {
        while (currentIndex < items.length) {
          const idx = currentIndex++;
          const it = items[idx];
          const beforeSnap = {
            price: hasBulkCardmarketPrice(it) ? Number(it.lastPrice) : null,
            checkDate: it.lastCheckDate || null,
            checkRelative: it.lastCheckRelative || null,
            scannedAt: it.lastScannedAt || null,
            source: it.priceSource || null,
            baselinePrice:
              it.previousPrice !== null && it.previousPrice !== undefined && Number.isFinite(Number(it.previousPrice))
                ? Number(it.previousPrice)
                : null,
            baselineCheckDate: it.previousCheckDate || null,
            baselineCheckRelative: it.previousCheckRelative || null,
            baselineScannedAt: it.previousScannedAt || null,
            baselineSource: it.priceDelta?.source || null
          };
          await bulkScannerInstance.enrichItemWithMarketData(it);
          const nowHas = hasBulkCardmarketPrice(it);
          const dateChanged = it.lastCheckDate !== beforeSnap.checkDate;
          const priceChanged = nowHas && beforeSnap.price !== null && Math.abs(Number(it.lastPrice) - beforeSnap.price) > 0.004;
          if (nowHas && !it.isManualPrice && !it.priceDelta && (priceChanged || dateChanged)) {
            if (beforeSnap.baselinePrice !== null) {
              it.previousPrice = beforeSnap.baselinePrice;
              it.previousCheckDate = beforeSnap.baselineCheckDate;
              it.previousCheckRelative = beforeSnap.baselineCheckRelative;
              it.previousScannedAt = beforeSnap.baselineScannedAt;
              it.priceDelta = computePriceDelta(it.lastPrice, beforeSnap.baselinePrice, {
                previousDate: it.previousCheckDate,
                previousRelative: it.previousCheckRelative,
                previousScannedAt: it.previousScannedAt,
                source: beforeSnap.baselineSource || 'live_sync'
              });
            } else if (beforeSnap.price !== null) {
              it.previousPrice = beforeSnap.price;
              it.previousCheckDate = beforeSnap.checkDate;
              it.previousCheckRelative =
                beforeSnap.checkRelative ||
                (beforeSnap.source === 'tcggo'
                  ? 'TCGGO NM'
                  : beforeSnap.source === 'cm_s3_guide'
                    ? 'CM S3 Guide'
                    : null);
              it.previousScannedAt = beforeSnap.scannedAt;
              it.priceDelta = computePriceDelta(it.lastPrice, beforeSnap.price, {
                previousDate: it.previousCheckDate,
                previousRelative: it.previousCheckRelative,
                previousScannedAt: it.previousScannedAt,
                source:
                  beforeSnap.source === 'tcggo'
                    ? 'tcggo_fallback'
                    : beforeSnap.source === 'cm_s3_guide'
                      ? 's3_fallback'
                      : 'live_sync'
              });
            }
          }
          if (nowHas && (beforeSnap.price === null || priceChanged || dateChanged)) {
            bulkRecentlyRefreshedIds.add(it.id);
            refreshedCount++;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
      renderResults(bulkScannerInstance.scanItems);
      if (refreshedCount > 0) {
        showToast(`${refreshedCount} ${refreshedCount === 1 ? 'Preis' : 'Preise'} aus DB aktualisiert!`);
      }

      // If Stream Overlay is currently active, sync updated queue to cloud & connected devices
      if (activeStreamQueue && activeStreamQueue.length > 0) {
        await pushNewStreamQueue(bulkScannerInstance.scanItems, {
          index: streamOverlayInstance?.currentIndex ?? activeStreamIndex ?? 0,
          silentToast: true
        });
      }
    } catch (e) {
      console.error('Error refreshing DB market data:', e);
    } finally {
      btnRefreshBulkDb.disabled = false;
      btnRefreshBulkDb.textContent = origText;
    }
  });

  if (btnFetchTcggoMissing) {
    btnFetchTcggoMissing.addEventListener('click', async () => {
      const items = bulkScannerInstance.scanItems || [];
      if (items.length === 0) return;

      const missingItems = items.filter(
        (it) => !it.isManualPrice && it.priceSource !== 'cm_db' && !hasBulkCardmarketPrice(it)
      );
      const tcggoItems = items.filter((it) => !it.isManualPrice && it.priceSource === 'tcggo');
      const targetItems = missingItems.length > 0 ? missingItems : tcggoItems;

      if (targetItems.length === 0) {
        showToast('Alle Karten haben bereits einen CM-Preis.');
        return;
      }

      btnFetchTcggoMissing.disabled = true;
      const origHtml = btnFetchTcggoMissing.innerHTML;
      btnFetchTcggoMissing.textContent = `TCGGO: 0/${targetItems.length}...`;

      const beforeIdsWithPrice = new Set(
        targetItems.filter((it) => hasBulkCardmarketPrice(it)).map((it) => it.id)
      );

      try {
        const res = await batchEnrichItemsWithTcgGo(targetItems, {
          forceRefresh: true,
          onProgress: (done, total) => {
            btnFetchTcggoMissing.textContent = `TCGGO: ${done}/${total}...`;
          },
        });

        for (const it of targetItems) {
          if (hasBulkCardmarketPrice(it) && !beforeIdsWithPrice.has(it.id)) {
            bulkRecentlyRefreshedIds.add(it.id);
          }
        }

        renderResults(bulkScannerInstance.scanItems);

        if (res.lastError && res.matched === 0) {
          showToast(`TCGGO Fehler: ${res.lastError}`, 'error');
        } else {
          showToast(
            `TCGGO: ${res.matched} von ${res.total} Preisen gefunden (${res.callsUsed} API-Calls, ${res.cacheHits} Cache)`
          );
        }

        if (activeStreamQueue && activeStreamQueue.length > 0) {
          await pushNewStreamQueue(bulkScannerInstance.scanItems, {
            index: streamOverlayInstance?.currentIndex ?? activeStreamIndex ?? 0,
            silentToast: true,
          });
        }
      } catch (err) {
        console.error('TCGGO trigger error:', err);
        showToast(`TCGGO Fehler: ${err?.message || 'Unbekannter Fehler'}`, 'error');
      } finally {
        btnFetchTcggoMissing.disabled = false;
        btnFetchTcggoMissing.innerHTML = origHtml;
      }
    });
  }

  // Entire dropzone area opens file picker on click (with event recursion check)
  dropzone.addEventListener('click', (e) => {
    if (e.target === fileInput) return;
    fileInput.click();
  });

  btnSelect.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  btnNewUpload.addEventListener('click', () => {
    dropzone.style.display = 'block';
    resultsArea.style.display = 'none';
    btnNewUpload.style.display = 'none';
    fileInput.value = '';
    bulkScanPriceFilter = 'all';
    bulkPendingCmRefreshMap.clear();
    bulkRefreshingIds.clear();
    bulkRecentlyRefreshedIds.clear();
    bulkReceivedCmScanByItemId.clear();
    updateAutoRefreshStatus('idle', 0);
    setBuilderInstance.clearAllSets(bulkScannerInstance.scanItems || []);
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });

  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('drag-over');
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFile(e.dataTransfer.files[0]);
    }
  });

  fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) {
      handleFile(e.target.files[0]);
    }
  });

  async function processRawCsvText(text, fileName = 'upload.csv', { recordUpload = true, existingUploadedAt = null } = {}) {
    if (!text) return;
    dropzone.style.display = 'none';
    resultsArea.style.display = 'none';
    processingInd.style.display = 'block';

    const progressText = wrapper.querySelector('#bulk-progress-text');
    const progressBar = wrapper.querySelector('#bulk-progress-bar');
    if (progressBar) progressBar.style.width = '0%';
    if (progressText) progressText.textContent = 'Analysiere Scans & CSV-Daten...';

    const onProgress = (current, total, cardName) => {
      if (progressText && progressBar) {
        const pct = total > 0 ? Math.round((current / total) * 100) : 0;
        progressText.textContent = `Verarbeite ${current} von ${total} Karten (${cardName || ''})... ${pct}%`;
        progressBar.style.width = `${pct}%`;
      }
    };

    try {
      bulkScanPriceFilter = 'all';
      bulkPendingCmRefreshMap.clear();
      bulkRefreshingIds.clear();
      bulkRecentlyRefreshedIds.clear();
      bulkReceivedCmScanByItemId.clear();
      updateAutoRefreshStatus('idle', 0);

      const items = await bulkScannerInstance.processCSVText(text, onProgress);
      setBuilderInstance.clearAllSets(items);

      const uploadTimestamp = existingUploadedAt || new Date().toISOString();
      lastUploadedCsvMeta = {
        fileName: fileName || 'upload.csv',
        uploadedAt: uploadTimestamp,
      };

      if (recordUpload) {
        const previewCards = (items || [])
          .slice(0, 5)
          .map((it) => it.nameDe || it.detectedName || it.rawName || it.detectedCode)
          .filter(Boolean);
        const recorded = recordCsvHistoryEntry(currentUser?.id, {
          displayName: String(fileName || 'CSV Upload').replace(/\.csv$/i, ''),
          fileName: fileName || `upload_${Date.now()}.csv`,
          actionType: 'upload',
          sourceType: 'Bulk Scan Upload',
          cardCount: Array.isArray(items) ? items.length : 0,
          uploadedAt: uploadTimestamp,
          downloadedAt: null,
          previewCards,
          csvContent: text,
          items: items || [],
        });
        activeBulkHistoryEntryId = recorded?.id || null;
        lastExportedHistoryEntryId = null;
        updateDashboardTabCounts();
      } else {
        // Loaded an older CSV from history: keep historical snapshot untouched
        activeBulkHistoryEntryId = null;
        lastExportedHistoryEntryId = null;
      }

      processingInd.style.display = 'none';
      resultsArea.style.display = 'block';
      btnNewUpload.style.display = 'inline-block';
      renderResults(items);
    } catch (err) {
      console.error('Error processing CSV:', err);
      alert('Fehler beim Verarbeiten der CSV-Datei: ' + err.message);
      processingInd.style.display = 'none';
      dropzone.style.display = 'block';
    }
  }

  async function handleFile(file) {
    if (!file) return;
    dropzone.style.display = 'none';
    processingInd.style.display = 'block';

    try {
      const reader = new FileReader();
      reader.onload = async (event) => {
        const text = event.target.result;
        await processRawCsvText(text, file.name || 'upload.csv', { recordUpload: true });
      };
      reader.onerror = (e) => {
        console.error('FileReader error:', e);
        alert('Fehler beim Lesen der Datei.');
        processingInd.style.display = 'none';
        dropzone.style.display = 'block';
      };
      reader.readAsText(file);
    } catch (e) {
      console.error('handleFile exception:', e);
      processingInd.style.display = 'none';
      dropzone.style.display = 'block';
    }
  }

  // Active popover tracker for closing when clicking outside
  let activeSetAssignPopover = null;
  document.addEventListener('click', (e) => {
    if (activeSetAssignPopover && !activeSetAssignPopover.contains(e.target) && !e.target.closest('.btn-table-set-assign')) {
      activeSetAssignPopover.remove();
      activeSetAssignPopover = null;
    }
  });

  function renderResults(items) {
    updatePipelineSummaryAndFilters(items);
    syncDeltaUnitToggleUi(items);
    tbody.innerHTML = '';

    const visibleEntries = items
      .map((item, originalArrayIdx) => ({ item, originalArrayIdx }))
      .filter(({ item }) => {
        if (bulkScanPriceFilter === 'no-cm-price') {
          // Keep freshly auto-refreshed items visible until filter re-click so the user directly sees the fetched CM price
          return !hasBulkCardmarketPrice(item) || bulkRecentlyRefreshedIds.has(item.id);
        }
        if (bulkScanPriceFilter === 'has-cm-price') {
          return hasBulkCardmarketPrice(item);
        }
        return true;
      });

    if (visibleCountEl) {
      visibleCountEl.textContent =
        visibleEntries.length === items.length
          ? `${items.length} Karten angezeigt`
          : `Zeige ${visibleEntries.length} von ${items.length} Karten`;
    }

    if (visibleEntries.length === 0) {
      const emptyTr = document.createElement('tr');
      const emptyMsg =
        bulkScanPriceFilter === 'no-cm-price'
          ? 'Alle Karten in dieser Pipeline haben bereits einen CM-Preis.'
          : bulkScanPriceFilter === 'has-cm-price'
            ? 'Noch keine Karten mit CM-Preis in dieser Pipeline gefunden.'
            : 'Keine Karten vorhanden.';
      emptyTr.innerHTML = `
        <td colspan="7" class="bulk-empty-filter-cell">
          <div>${emptyMsg}</div>
          ${bulkScanPriceFilter !== 'all' ? `<button type="button" class="shadcn-btn shadcn-btn-secondary btn-reset-bulk-filter" style="margin-top: 10px; padding: 6px 12px; font-size: 0.8rem;">Alle Karten anzeigen</button>` : ''}
        </td>
      `;
      emptyTr.querySelector('.btn-reset-bulk-filter')?.addEventListener('click', () => applyBulkPriceFilter('all'));
      tbody.appendChild(emptyTr);
      return;
    }

    visibleEntries.forEach(({ item, originalArrayIdx: index }) => {
      const tr = document.createElement('tr');
      const isRefreshingThisRow = bulkRefreshingIds.has(item.id);
      const isRecentlyUpdated = bulkRecentlyRefreshedIds.has(item.id) && hasBulkCardmarketPrice(item);
      if (isRecentlyUpdated) {
        tr.classList.add('bulk-row-just-updated');
      }

      const hasFoundPrice = hasBulkCardmarketPrice(item) && !item.isManualPrice;
      const isManualPrice = item.isManualPrice === true;
      const priceVal = hasBulkCardmarketPrice(item) ? Number(item.lastPrice).toFixed(2).replace('.', ',') : '';
      const checkRelative = item.lastCheckRelative || item.lastCheckDate;
      const checkDetails = checkRelative ? `${checkRelative} • ${item.filterInfo || 'Standard'}` : 'Keine DB-Daten';
      const isMatched = item.status === 'matched';
      const cmUrl = buildCardmarketSearchUrl(item);
      const imgMarkup = item.imageUrl ? `<img src="${getProxiedImageUrl(item.imageUrl)}" class="scan-card-thumb" style="width: 28px; height: 38px; object-fit: cover; border-radius: 4px; cursor: pointer; border: 1px solid rgba(255,255,255,0.2);" alt="Kartenbild" title="Klicken für Großansicht" />` : '';

      const nameDe = item.nameDe || item.detectedName || item.rawName || 'Karte';
      const nameEn = item.nameEn || item.detectedName || '';
      const setNameDe = item.setNameDe || item.rawSet || '';

      const currentSet = item.setId ? setBuilderInstance.getSet(item.setId) : null;
      const setBadgeHtml = currentSet
        ? `<button type="button" class="card-set-badge assigned btn-table-set-assign" data-card-id="${item.id}" title="Aktuell in Set '${currentSet.name}'. Klicken zum Verschieben oder Entfernen.">📦 ${currentSet.name} ▾</button>`
        : `<button type="button" class="card-set-badge unassigned btn-table-set-assign" data-card-id="${item.id}" title="Zu einem Set hinzufügen">+ Set</button>`;

      const priceInputStateClass = isManualPrice
        ? 'is-manual'
        : hasFoundPrice
          ? 'is-db'
          : 'is-empty';

      const deltaButtonHtml = buildBulkPriceDeltaButtonHtml(item, isRecentlyUpdated);

      const priceCellHtml = isRefreshingThisRow
        ? `<div class="bulk-price-checking"><span class="bulk-mini-spinner" aria-hidden="true"></span><span>Prüfe CM...</span></div>`
        : `
          <div class="bulk-price-edit-wrap">
            <div class="bulk-price-input-group ${priceInputStateClass}">
              <input
                type="text"
                inputmode="decimal"
                autocomplete="off"
                class="form-input manual-price-input ${priceInputStateClass}"
                placeholder="0,00"
                value="${priceVal}"
                data-initial-price="${hasBulkCardmarketPrice(item) ? Number(item.lastPrice).toFixed(2) : ''}"
                aria-label="Cardmarket Preis für ${nameDe} (klicken zum Überschreiben)"
                title="${isManualPrice ? 'Manuell überschriebener CM-Preis (klicken zum Ändern)' : hasFoundPrice ? 'CM-Preis aus DB (klicken zum manuellen Überschreiben)' : 'CM-Preis manuell eintragen'}"
              />
              <span class="bulk-price-currency">€</span>
            </div>
            ${isManualPrice ? `<button type="button" class="btn-reset-manual-price" title="Manuellen Preis entfernen & wieder DB-Preis laden" aria-label="Manuellen Preis zurücksetzen">↺</button>` : ''}
            ${deltaButtonHtml}
            ${isRecentlyUpdated && !deltaButtonHtml ? `<span class="bulk-new-price-pill">Neu</span>` : ''}
          </div>
        `;

      const origIdx = item.originalIndex !== undefined ? item.originalIndex : index + 1;
      const bulkCardTags = getEffectiveCardTags(item);
      const bulkCardTagsHtml = renderCardTagPillsHtml(bulkCardTags, {
        size: 'sm',
        maxVisible: 3,
        tagSource: item.tagSource || null,
        wrapperClass: 'bulk-card-tags-row',
      });

      tr.innerHTML = `
        <td><strong style="color: #38bdf8;">#${origIdx}</strong></td>
        <td>
          <div style="display: flex; align-items: center; gap: 8px;">
            ${imgMarkup}
            <div>
              <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 3px; flex-wrap: wrap;">
                <input type="text" class="form-input code-input" value="${item.detectedCode ? item.detectedCode.replace(/^([A-Za-z0-9]{2,6})\s+(\d{1,4})/i, '$1$2') : ''}" style="min-width: 95px; max-width: 125px; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); color: #fff; border-radius: 6px; padding: 3px 6px; font-size: 0.8rem;" />
                ${setBadgeHtml}
              </div>
              ${item.variant ? `<div style="font-size: 0.68rem; font-weight: 700; color: #d8b4fe; background: rgba(168, 85, 247, 0.15); border: 1px solid rgba(168, 85, 247, 0.3); padding: 1px 5px; border-radius: 4px; display: inline-block; margin-top: 2px;">${item.variant.replace(/\D/g, '') ? `Version ${item.variant.replace(/\D/g, '')}` : item.variant}</div>` : ''}
            </div>
          </div>
        </td>
        <td>
          <div>
            <strong>${nameDe}</strong>
            ${nameEn && nameEn !== nameDe ? `<span style="color: #a1a1aa; font-size: 0.75rem; margin-left: 4px;">(${nameEn})</span>` : ''}
          </div>
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 3px;">
            ${setNameDe ? `<span style="color: #71717a; font-size: 0.75rem;">📁 ${setNameDe}</span>` : ''}
            ${bulkCardTagsHtml}
          </div>
        </td>
        <td>
          ${priceCellHtml}
          ${item.tcgplayerPrice ? `<div style="font-size: 0.72rem; color: #60a5fa; font-weight: 600; margin-top: 2px;">${item.tcgplayerCurrency === 'EUR' ? `€ ${Number(item.tcgplayerPrice).toFixed(2)} (TCGP)` : `$ ${Number(item.tcgplayerPrice).toFixed(2)} (USD)`}</div>` : ''}
        </td>
        <td class="bulk-check-details-cell" style="color: #94a3b8; font-size: 0.85rem;">${checkDetails}</td>
        <td class="bulk-status-cell">
          <span class="status-badge ${isMatched ? 'matched' : 'needs_review'}" style="display: inline-flex; align-items: center; gap: 6px;">
            <span style="display: inline-block; width: 6px; height: 6px; border-radius: 50%; background-color: ${isMatched ? '#22c55e' : '#a1a1aa'};"></span>
            ${isMatched ? (item.priceSource === 'tcggo' ? 'TCGGO NM' : 'In DB') : 'Nicht in DB'}
          </span>
        </td>
        <td style="text-align: right;">
          <div style="display: inline-flex; align-items: center; gap: 6px; justify-content: flex-end; flex-wrap: nowrap;">
            ${!isMatched ? `
              <button type="button" class="btn btn-secondary btn-sm btn-find-card-analytics" style="padding: 4px 8px; font-size: 0.75rem; cursor: pointer; font-weight: 500; display: inline-flex; align-items: center; gap: 4px;" title="Sucht nach dieser Karte im Analytics & DB-Tab">
                <svg style="width: 11px; height: 11px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                Finden
              </button>
            ` : ''}
            <a href="${item.tcgplayerUrl || getTCGPlayerSearchUrl(null, item)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="padding: 4px 8px; font-size: 0.75rem; border-color: rgba(59, 130, 246, 0.4); color: #93c5fd;" title="Auf TCGPlayer ansehen">
              TCGP ↗
            </a>
            <a href="${cmUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm cm-check-link" style="padding: 4px 8px; font-size: 0.75rem;">
              CM ↗
            </a>
          </div>
        </td>
      `;

      // Set Assignment Popover button handler
      const btnSetAssign = tr.querySelector('.btn-table-set-assign');
      if (btnSetAssign) {
        btnSetAssign.addEventListener('click', (e) => {
          e.stopPropagation();
          if (activeSetAssignPopover) {
            activeSetAssignPopover.remove();
            activeSetAssignPopover = null;
          }

          const existingSets = setBuilderInstance.getSets();
          const popover = document.createElement('div');
          popover.className = 'set-assign-popover';

          let setOptionsHtml = '';
          if (existingSets.length === 0) {
            setOptionsHtml = `<div style="padding: 6px 10px; color: var(--theme-muted); font-size: 0.75rem;">Noch keine Sets erstellt.</div>`;
          } else {
            setOptionsHtml = existingSets.map((s) => {
              const isCurr = item.setId === s.id;
              return `
                <div class="set-assign-option ${isCurr ? 'current' : ''}" data-set-id="${s.id}">
                  <span>📦 ${s.name}</span>
                  <span style="font-size: 0.72rem; color: var(--theme-muted);">${s.cards.length}/${s.targetSize}</span>
                </div>
              `;
            }).join('');
          }

          popover.innerHTML = `
            <div style="padding: 4px 8px 6px 8px; border-bottom: 1px solid rgba(255,255,255,0.08); font-size: 0.72rem; font-weight: 700; color: #a1a1aa; text-transform: uppercase;">
              Set für Karte #${origIdx} wählen
            </div>
            <div style="display: flex; flex-direction: column; gap: 2px; margin: 4px 0;">
              ${setOptionsHtml}
            </div>
            <div style="border-top: 1px solid rgba(255,255,255,0.08); padding-top: 4px; display: flex; flex-direction: column; gap: 2px;">
              <div class="set-assign-option" id="popover-create-new-set" style="color: #60a5fa;">
                <span>➕ Neues Set erstellen</span>
              </div>
              ${item.setId ? `
                <div class="set-assign-option" id="popover-remove-from-set" style="color: #ef4444;">
                  <span>❌ Aus Set entfernen</span>
                </div>
              ` : ''}
            </div>
          `;

          // Position popover relative to button
          document.body.appendChild(popover);
          const rect = btnSetAssign.getBoundingClientRect();
          popover.style.position = 'fixed';
          popover.style.top = `${Math.min(window.innerHeight - 260, rect.bottom + 6)}px`;
          popover.style.left = `${Math.max(10, Math.min(window.innerWidth - 240, rect.left))}px`;
          activeSetAssignPopover = popover;

          // Event handlers for popover options
          popover.querySelectorAll('.set-assign-option[data-set-id]').forEach((opt) => {
            opt.addEventListener('click', (ev) => {
              ev.stopPropagation();
              const targetSetId = opt.getAttribute('data-set-id');
              const targetSet = setBuilderInstance.getSet(targetSetId);
              if (!targetSet) return;

              if (item.setId && item.setId !== targetSetId) {
                const oldSet = setBuilderInstance.getSet(item.setId);
                const oldSetName = oldSet ? oldSet.name : 'anderem Set';
                const confirmed = confirm(`Möchtest du diese Karte #${origIdx} (${nameDe}) wirklich aus '${oldSetName}' nach '${targetSet.name}' verschieben?`);
                if (!confirmed) return;
              }

              setBuilderInstance.assignCardToSet(item, targetSetId);
              popover.remove();
              activeSetAssignPopover = null;
              renderResults(bulkScannerInstance.scanItems);
              showToast(`Karte #${origIdx} zu '${targetSet.name}' hinzugefügt!`);
            });
          });

          const optCreateNew = popover.querySelector('#popover-create-new-set');
          if (optCreateNew) {
            optCreateNew.addEventListener('click', (ev) => {
              ev.stopPropagation();
              const defaultName = `Set #${setBuilderInstance.getSets().length + 1}`;
              const newName = prompt('Name für das neue Set:', defaultName);
              if (newName && newName.trim()) {
                const created = setBuilderInstance.createEmptySet(newName.trim());
                setBuilderInstance.assignCardToSet(item, created.id);
                popover.remove();
                activeSetAssignPopover = null;
                renderResults(bulkScannerInstance.scanItems);
                showToast(`Neues Set '${created.name}' erstellt und Karte #${origIdx} hinzugefügt!`);
              }
            });
          }

          const optRemove = popover.querySelector('#popover-remove-from-set');
          if (optRemove) {
            optRemove.addEventListener('click', (ev) => {
              ev.stopPropagation();
              setBuilderInstance.removeCardFromSet(item);
              popover.remove();
              activeSetAssignPopover = null;
              renderResults(bulkScannerInstance.scanItems);
              showToast(`Karte #${origIdx} aus Set entfernt.`);
            });
          }
        });
      }

      const btnFindCard = tr.querySelector('.btn-find-card-analytics');
      if (btnFindCard) {
        btnFindCard.addEventListener('click', async (e) => {
          e.stopPropagation();
          let rawCode = (item.detectedCode || item.rawCode || '').trim();
          let rawName = item.nameDe || item.detectedName || item.rawName || '';
          if (rawName.toLowerCase() === 'karte') rawName = '';

          const parsed = parseCardCodeComponents(rawCode, rawName, item.setNameDe || item.rawSet);
          let searchTerm = '';
          if (parsed?.setCardCode) {
            searchTerm = parsed.setCardCode;
          } else if (rawName && rawCode) {
            searchTerm = `${rawName} ${rawCode}`.trim();
          } else {
            searchTerm = rawCode || rawName || '';
          }

          activeSearchQuery = searchTerm;
          const inpSearch = document.querySelector('#inp-search');
          if (inpSearch) inpSearch.value = searchTerm;
          await navigate('/analytics');
        });
      }

      const cmCheckLink = tr.querySelector('.cm-check-link');
      if (cmCheckLink) {
        const registerExternalCmOpen = () => {
          const cardCode = (item.detectedCode || item.rawCode || '').trim();
          bulkPendingCmRefreshMap.set(item.id, {
            item,
            openedAt: Date.now(),
            cardCode
          });
          document.dispatchEvent(new CustomEvent('TCG_TRACKER_PREPARE_CM_OPEN', {
            detail: {
              cardCode: cardCode || null,
              cardmarketUrl: item.cardDetails?.cardmarket_url || null,
              condition: item.rawCondition || 'NM',
              location: item.rawLocation || 'DE',
              language: item.rawLanguage || 'EN',
              bulkItemId: item.id
            }
          }));
          updateAutoRefreshStatus('waiting', bulkPendingCmRefreshMap.size);
        };

        cmCheckLink.addEventListener('click', registerExternalCmOpen);
        cmCheckLink.addEventListener('auxclick', (e) => {
          if (e.button === 1) registerExternalCmOpen();
        });
      }

      const thumbImg = tr.querySelector('.scan-card-thumb');
      if (thumbImg) {
        thumbImg.addEventListener('click', (e) => {
          e.stopPropagation();
          showLightbox(item.imageUrl);
        });
      }

      const codeInput = tr.querySelector('.code-input');
      if (codeInput) {
        codeInput.addEventListener('change', async (e) => {
          item.detectedCode = e.target.value;
          await bulkScannerInstance.enrichItemWithMarketData(item);
          renderResults(bulkScannerInstance.scanItems);
        });
      }

      const deltaToggleBtn = tr.querySelector('.bulk-price-delta-btn');
      if (deltaToggleBtn) {
        deltaToggleBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          setBulkDeltaDisplayMode();
        });
      }

      const manualPriceInput = tr.querySelector('.manual-price-input');
      const btnResetManualPrice = tr.querySelector('.btn-reset-manual-price');
      const checkDetailsCell = tr.querySelector('.bulk-check-details-cell');
      const statusCell = tr.querySelector('.bulk-status-cell');
      const codeKeyForPrice = (item.detectedCode || item.rawCode || item.detectedName || item.rawName || '').trim();

      const syncBulkRowStatusCells = () => {
        if (checkDetailsCell) {
          const rel = item.lastCheckRelative || item.lastCheckDate;
          checkDetailsCell.textContent = rel ? `${rel} • ${item.filterInfo || 'Standard'}` : 'Keine DB-Daten';
        }
        if (statusCell) {
          const matchedNow = item.status === 'matched';
          statusCell.innerHTML = `
            <span class="status-badge ${matchedNow ? 'matched' : 'needs_review'}" style="display: inline-flex; align-items: center; gap: 6px;">
              <span style="display: inline-block; width: 6px; height: 6px; border-radius: 50%; background-color: ${matchedNow ? '#22c55e' : '#a1a1aa'};"></span>
              ${matchedNow ? 'In DB' : 'Nicht in DB'}
            </span>
          `;
        }
      };

      if (btnResetManualPrice) {
        btnResetManualPrice.addEventListener('click', async (e) => {
          e.stopPropagation();
          btnResetManualPrice.disabled = true;
          if (codeKeyForPrice) {
            await removeManualPrice(codeKeyForPrice);
          }
          item.isManualPrice = false;
          item.lastPrice = null;
          item.lastCheckDate = null;
          item.lastCheckRelative = null;
          item.filterInfo = null;
          await bulkScannerInstance.enrichItemWithMarketData(item);
          renderResults(bulkScannerInstance.scanItems || []);
          showToast(`Manueller Preis für ${nameDe} zurückgesetzt.`);
          if (activeBulkHistoryEntryId) {
            scheduleSyncCsvHistoryCards(activeBulkHistoryEntryId, bulkScannerInstance.scanItems || []);
          }
          if (activeStreamQueue && activeStreamQueue.length > 0) {
            pushNewStreamQueue(bulkScannerInstance.scanItems, {
              index: streamOverlayInstance?.currentIndex ?? activeStreamIndex ?? 0,
              silentToast: true
            }).catch(() => {});
          }
        });
      }

      if (manualPriceInput) {
        manualPriceInput.addEventListener('focus', () => {
          manualPriceInput.select();
        });

        manualPriceInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            manualPriceInput.blur();
          } else if (e.key === 'Escape') {
            const orig = manualPriceInput.dataset.initialPrice || '';
            manualPriceInput.value = orig ? orig.replace('.', ',') : '';
            manualPriceInput.blur();
          }
        });

        manualPriceInput.addEventListener('input', (e) => {
          const raw = e.target.value.trim().replace(/[^0-9,\.]/g, '').replace(',', '.');
          if (raw === '') {
            item.lastPrice = null;
            updatePipelineSummaryAndFilters(bulkScannerInstance.scanItems || []);
            return;
          }
          const parsedPrice = parseFloat(raw);
          if (!isNaN(parsedPrice) && parsedPrice >= 0) {
            item.lastPrice = parsedPrice;
            updatePipelineSummaryAndFilters(bulkScannerInstance.scanItems || []);
          }
        });

        manualPriceInput.addEventListener('change', async (e) => {
          const raw = e.target.value.trim().replace(/[^0-9,\.]/g, '').replace(',', '.');
          const initialStr = manualPriceInput.dataset.initialPrice || '';

          if (raw === '') {
            if (item.isManualPrice && codeKeyForPrice) {
              await removeManualPrice(codeKeyForPrice);
            }
            item.lastPrice = null;
            item.isManualPrice = false;
            item.lastCheckDate = null;
            item.lastCheckRelative = null;
            item.filterInfo = null;
            item.status = 'needs_review';
            await bulkScannerInstance.enrichItemWithMarketData(item);
            renderResults(bulkScannerInstance.scanItems || []);
            if (activeBulkHistoryEntryId) {
              scheduleSyncCsvHistoryCards(activeBulkHistoryEntryId, bulkScannerInstance.scanItems || []);
            }
            return;
          }

          const parsedPrice = parseFloat(raw);
          if (isNaN(parsedPrice) || parsedPrice < 0) {
            manualPriceInput.value = initialStr ? initialStr.replace('.', ',') : '';
            item.lastPrice = initialStr ? parseFloat(initialStr) : null;
            updatePipelineSummaryAndFilters(bulkScannerInstance.scanItems || []);
            return;
          }

          const formattedDot = parsedPrice.toFixed(2);
          manualPriceInput.value = formattedDot.replace('.', ',');

          // Avoid converting an untouched DB price into a manual override if the value didn't change
          if (!item.isManualPrice && initialStr !== '' && formattedDot === initialStr) {
            item.lastPrice = parsedPrice;
            updatePipelineSummaryAndFilters(bulkScannerInstance.scanItems || []);
            return;
          }

          item.lastPrice = parsedPrice;
          item.isManualPrice = true;
          item.priceSource = 'manual';
          item.priceDelta = null;
          item.status = 'matched';
          item.lastCheckRelative = 'Manuell';
          item.filterInfo = 'Manuell hinterlegt';
          manualPriceInput.dataset.initialPrice = formattedDot;

          if (codeKeyForPrice) {
            saveManualPrice(codeKeyForPrice, parsedPrice, {
              name: item.detectedName || item.rawName,
              set: item.setNameDe || item.rawSet,
              tcg: item.tcg,
              language: item.rawLanguage,
              condition: item.rawCondition,
              cardmarket_url: item.cardDetails?.cardmarket_url
            });
          }

          syncBulkRowStatusCells();
          updatePipelineSummaryAndFilters(bulkScannerInstance.scanItems || []);

          // Re-render to display the manual accent + reset button cleanly if it was previously DB/empty
          const groupEl = tr.querySelector('.bulk-price-input-group');
          if (groupEl && !groupEl.classList.contains('is-manual')) {
            renderResults(bulkScannerInstance.scanItems || []);
          }

          if (activeBulkHistoryEntryId) {
            scheduleSyncCsvHistoryCards(activeBulkHistoryEntryId, bulkScannerInstance.scanItems || []);
          }

          if (activeStreamQueue && activeStreamQueue.length > 0) {
            pushNewStreamQueue(bulkScannerInstance.scanItems, {
              index: streamOverlayInstance?.currentIndex ?? activeStreamIndex ?? 0,
              silentToast: true
            }).catch(() => {});
          }
        });
      }

      tbody.appendChild(tr);
    });
  }

  // Auto-load CSV queued from CSV History tab, or restore scanned items in memory
  if (pendingBulkCsvImport && pendingBulkCsvImport.csvText) {
    const queued = pendingBulkCsvImport;
    pendingBulkCsvImport = null;
    processRawCsvText(queued.csvText, queued.fileName || 'verlauf.csv', {
      recordUpload: false,
      existingUploadedAt: queued.uploadedAt || null,
    });
  } else if (bulkScannerInstance.scanItems && bulkScannerInstance.scanItems.length > 0) {
    dropzone.style.display = 'none';
    resultsArea.style.display = 'block';
    btnNewUpload.style.display = 'inline-block';
    if (isBulkExternalAutoRefreshing) {
      updateAutoRefreshStatus('checking', bulkRefreshingIds.size || 1);
    } else if (bulkPendingCmRefreshMap.size > 0) {
      updateAutoRefreshStatus('waiting', bulkPendingCmRefreshMap.size);
    }
    renderResults(bulkScannerInstance.scanItems);
  }

  btnSendOverlay.addEventListener('click', async () => {
    if (!bulkScannerInstance.scanItems || bulkScannerInstance.scanItems.length === 0) {
      alert('Keine gescannten Karten zum Senden vorhanden.');
      return;
    }
    const origHtml = btnSendOverlay.innerHTML;
    btnSendOverlay.disabled = true;
    btnSendOverlay.textContent = 'Wird an Stream gesendet...';
    try {
      activeStreamHistoryEntryId = lastExportedHistoryEntryId || activeBulkHistoryEntryId || null;
      await pushNewStreamQueue(bulkScannerInstance.scanItems, { index: 0 });
      navigate('/stream-overlay');
    } finally {
      btnSendOverlay.disabled = false;
      btnSendOverlay.innerHTML = origHtml;
    }
  });

  btnSaveColl.addEventListener('click', async () => {
    if (bulkScannerInstance.scanItems.length === 0) return;
    if (!currentUser?.id) {
      alert('Bitte logge dich ein, um Karten in deiner Sammlung zu speichern!');
      return;
    }

    btnSaveColl.disabled = true;
    const origText = btnSaveColl.textContent;
    btnSaveColl.textContent = '💾 Wird gespeichert...';

    try {
      const inserts = bulkScannerInstance.scanItems.map(item => {
        const cardId = item.cardDetails?.cardmarket_url || item.detectedCode || item.rawCode || `SCAN_${Date.now()}`;
        return {
          user_id: currentUser.id,
          card_id: cardId,
          tcg: 'OnePiece',
          image_url: item.imageUrl || null,
          comment: formatCollectionMetaComment(
            item.rawCondition || 'NM',
            item.rawLanguage || 'EN',
            item.rawLocation || 'DE'
          )
        };
      });

      // Upsert / Insert ignore duplicates into Supabase
      const { error } = await supabase
        .from('collection_cards')
        .upsert(inserts, { onConflict: 'user_id,card_id', ignoreDuplicates: true });

      if (error) {
        // Fallback insert if upsert fails
        const { error: insertErr } = await supabase
          .from('collection_cards')
          .insert(inserts);
        if (insertErr && insertErr.code !== '23505') throw insertErr;
      }

      await fetchCollectionCards();
      saveCachedUserData(currentUser.id);
      showToast(`${inserts.length} Karten erfolgreich in deiner Sammlung gespeichert!`);
    } catch (err) {
      console.error('Error saving bulk scans to collection:', err);
      alert('Fehler beim Speichern in der Sammlung: ' + (err.message || 'Unbekannter Fehler'));
    } finally {
      btnSaveColl.disabled = false;
      btnSaveColl.textContent = origText;
    }
  });

  function triggerTrackedCsvDownload({ csvContent, fileName, sourceType, items = [], displayName = '' }) {
    if (!csvContent) return;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', fileName);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    const previewCards = (items || [])
      .slice(0, 5)
      .map((it) => it.nameDe || it.detectedName || it.rawName || it.detectedCode)
      .filter(Boolean);
    const fallbackName =
      displayName ||
      (lastUploadedCsvMeta?.fileName
        ? `${lastUploadedCsvMeta.fileName.replace(/\.csv$/i, '')} (${sourceType})`
        : fileName.replace(/\.csv$/i, ''));

    const recorded = recordCsvHistoryEntry(currentUser?.id, {
      displayName: fallbackName,
      fileName,
      actionType: 'download',
      sourceType,
      cardCount: Array.isArray(items) ? items.length : 0,
      uploadedAt: lastUploadedCsvMeta?.uploadedAt || null,
      downloadedAt: new Date().toISOString(),
      previewCards,
      csvContent,
      items: items || [],
    });
    if (recorded?.id) {
      lastExportedHistoryEntryId = recorded.id;
    }
    updateDashboardTabCounts();
  }

  btnExportCsv.addEventListener('click', () => {
    const hasWhatnot = bulkScannerInstance.scanItems.some(item => item.whatnot && (item.whatnot.titel || item.whatnot.unterkategorie));
    const csvContent = hasWhatnot ? bulkScannerInstance.exportWhatnotCSV() : bulkScannerInstance.exportEnrichedCSV();
    if (!csvContent) return;
    const fileName = hasWhatnot ? `whatnot_upload_${Date.now()}.csv` : `card_tracker_scans_${Date.now()}.csv`;
    triggerTrackedCsvDownload({
      csvContent,
      fileName,
      sourceType: hasWhatnot ? 'Whatnot CSV' : 'Standard CSV',
      items: bulkScannerInstance.scanItems || [],
    });
    showToast('CSV heruntergeladen & im CSV-Verlauf gespeichert.');
  });

  /**
   * Set Builder Modal Controller (Generator, Sets Overview, Drag & Drop Detail)
   */
  function openSetBuilderModal(initialTab = 'generate', initialSetId = null) {
    const existingModal = document.querySelector('.set-builder-modal-backdrop');
    if (existingModal) existingModal.remove();

    let currentModalTab = initialTab; // 'generate', 'overview', 'detail'
    let currentDetailSetId = initialSetId;

    const modalBackdrop = document.createElement('div');
    modalBackdrop.className = 'set-builder-modal-backdrop';

    const dialog = document.createElement('div');
    dialog.className = 'set-builder-modal-dialog';
    modalBackdrop.appendChild(dialog);
    document.body.appendChild(modalBackdrop);

    function closeModal() {
      modalBackdrop.remove();
      renderResults(bulkScannerInstance.scanItems);
    }

    modalBackdrop.addEventListener('click', (e) => {
      if (e.target === modalBackdrop) closeModal();
    });

    function renderModalContent() {
      const allCards = bulkScannerInstance.scanItems || [];
      const sets = setBuilderInstance.getSets();
      const assignedCount = allCards.filter(c => c.setId).length;
      const poolStats = calculateBulkPipelineStats(allCards);

      dialog.innerHTML = `
        <div class="set-builder-header">
          <div>
            <h3 style="color: #fff; font-size: 1.15rem; font-weight: 700; margin: 0 0 4px 0; display: flex; align-items: center; gap: 8px;">
              <span style="color: #c084fc;">📦</span> Pipeline Builder
            </h3>
            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.8rem; color: #a1a1aa;">
              <span>Pool: <strong style="color: #38bdf8;">${allCards.length} Karten</strong></span>
              <span>•</span>
              <span>Gesamtwert: <strong style="color: #4ade80;">${formatBulkEuro(poolStats.totalValue)}</strong></span>
              <span>•</span>
              <span>In Sets: <strong style="color: #4ade80;">${assignedCount} Karten</strong></span>
              <span>•</span>
              <span>Sets: <strong style="color: #c084fc;">${sets.length}</strong></span>
            </div>
          </div>
          <button class="shadcn-btn shadcn-btn-secondary btn-close-modal" type="button" style="padding: 6px 10px; border-radius: 8px; font-size: 1.1rem; line-height: 1;">✕</button>
        </div>

        <div class="set-builder-nav-tabs">
          <button class="set-builder-nav-tab ${currentModalTab === 'generate' ? 'active' : ''}" data-tab="generate">
            ⚙️ Pipeline Generator
          </button>
          <button class="set-builder-nav-tab ${currentModalTab === 'overview' ? 'active' : ''}" data-tab="overview">
            📦 Pipeline Sets (${sets.length})
          </button>
          ${currentDetailSetId ? `
            <button class="set-builder-nav-tab ${currentModalTab === 'detail' ? 'active' : ''}" data-tab="detail">
              👁️ Set sortieren (Drag & Drop)
            </button>
          ` : ''}
        </div>

        <div class="set-builder-body" id="set-builder-body-container"></div>
      `;

      dialog.querySelector('.btn-close-modal').addEventListener('click', closeModal);

      dialog.querySelectorAll('.set-builder-nav-tab').forEach(tabBtn => {
        tabBtn.addEventListener('click', () => {
          currentModalTab = tabBtn.getAttribute('data-tab');
          renderModalContent();
        });
      });

      const bodyContainer = dialog.querySelector('#set-builder-body-container');

      if (currentModalTab === 'generate') {
        renderGeneratorTab(bodyContainer);
      } else if (currentModalTab === 'overview') {
        renderOverviewTab(bodyContainer);
      } else if (currentModalTab === 'detail') {
        renderDetailTab(bodyContainer, currentDetailSetId);
      }
    }

    // Generator State across renders
    let generatorMode = 'custom'; // 'uniform' | 'custom'
    let selectedPackSize = 100;
    let customPipelines = [
      { id: 'p_1', name: 'Set #1', size: 100 },
      { id: 'p_2', name: 'Set #2', size: 100 },
      { id: 'p_3', name: 'Set #3', size: 200 },
    ];

    // --- Tab 1: Generator ---
    function renderGeneratorTab(container) {
      const allCards = bulkScannerInstance.scanItems || [];
      const currentSets = setBuilderInstance.getSets();
      let useHitRule = true;
      let hitsPerSet = 1;
      let minHitPrice = 5.0;
      let proportionalHits = true;
      let useBaseRange = false;
      let minBasePrice = 0.0;
      let maxBasePrice = 4.99;
      let strategy = 'balanced';
      let namePrefix = 'Set #';

      // Smart initial pipeline setup if customPipelines is empty or total cards matches
      const isAppend = false;
      const availablePool = allCards.filter((c) => !c.setId);
      const poolCount = availablePool.length;

      if (customPipelines.length === 0) {
        if (poolCount >= 400) {
          customPipelines = [
            { id: `p_${Date.now()}_1`, name: 'Set #1', size: 100 },
            { id: `p_${Date.now()}_2`, name: 'Set #2', size: 100 },
            { id: `p_${Date.now()}_3`, name: 'Set #3', size: 200 },
          ];
        } else if (poolCount >= 200) {
          customPipelines = [
            { id: `p_${Date.now()}_1`, name: 'Set #1', size: 100 },
            { id: `p_${Date.now()}_2`, name: 'Set #2', size: 100 },
          ];
        } else if (poolCount > 0) {
          customPipelines = [
            { id: `p_${Date.now()}_1`, name: 'Set #1', size: Math.min(poolCount, 100) },
          ];
        }
      }

      // Generate split template suggestions for current pool count
      const getTemplatesForPool = (N) => {
        const templates = [];
        if (N >= 400) {
          templates.push({ label: '2x 100 + 1x 200', sets: [100, 100, 200] });
          templates.push({ label: '1x 300 + 1x 100', sets: [300, 100] });
          templates.push({ label: '4x 100', sets: [100, 100, 100, 100] });
          templates.push({ label: '2x 200', sets: [200, 200] });
          templates.push({ label: '8x 50', sets: Array(8).fill(50) });
        } else if (N >= 300) {
          templates.push({ label: '1x 200 + 1x 100', sets: [200, 100] });
          templates.push({ label: '3x 100', sets: [100, 100, 100] });
          templates.push({ label: '6x 50', sets: Array(6).fill(50) });
        } else if (N >= 200) {
          templates.push({ label: '2x 100', sets: [100, 100] });
          templates.push({ label: '1x 150 + 1x 50', sets: [150, 50] });
          templates.push({ label: '4x 50', sets: [50, 50, 50, 50] });
        } else if (N >= 100) {
          templates.push({ label: '1x 100', sets: [100] });
          templates.push({ label: '2x 50', sets: [50, 50] });
          templates.push({ label: '4x 25', sets: [25, 25, 25, 25] });
        } else if (N > 0) {
          templates.push({ label: `1x ${N}`, sets: [N] });
          if (N >= 20) templates.push({ label: `2x ${Math.floor(N / 2)}`, sets: [Math.floor(N / 2), Math.ceil(N / 2)] });
        }
        return templates;
      };

      const splitTemplates = getTemplatesForPool(poolCount || allCards.length);

      container.innerHTML = `
        <div style="display: flex; flex-direction: column; gap: 20px;">
          <!-- Mode Switcher -->
          <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 16px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; flex-wrap: wrap; gap: 8px;">
              <label style="font-weight: 700; font-size: 0.95rem; color: #fff; margin: 0;">
                1. Aufteilungsmodus für Pipelines & Sets
              </label>
              <span style="font-size: 0.8rem; color: #38bdf8; font-weight: 600;">Kartenpool: ${poolCount} Karten verfügbar</span>
            </div>

            <div class="pipeline-mode-toggle">
              <button type="button" class="pipeline-mode-btn ${generatorMode === 'custom' ? 'active' : ''}" id="btn-mode-custom">
                🎨 Individuelle Pipeline-Größen (z. B. 2x 100 + 1x 200)
              </button>
              <button type="button" class="pipeline-mode-btn ${generatorMode === 'uniform' ? 'active' : ''}" id="btn-mode-uniform">
                🔘 Gleichmäßige Sets (Alle Sets gleiche Größe)
              </button>
            </div>

            <!-- UNIFORM MODE VIEW -->
            <div id="view-mode-uniform" style="display: ${generatorMode === 'uniform' ? 'block' : 'none'}; margin-top: 16px;">
              <p style="color: #94a3b8; font-size: 0.82rem; margin: 0 0 10px 0;">
                Wähle eine einheitliche Kartengröße pro Set:
              </p>
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <button type="button" class="set-preset-chip ${selectedPackSize === 10 ? 'active' : ''}" data-size="10">10 Karten</button>
                <button type="button" class="set-preset-chip ${selectedPackSize === 20 ? 'active' : ''}" data-size="20">20 Karten</button>
                <button type="button" class="set-preset-chip ${selectedPackSize === 50 ? 'active' : ''}" data-size="50">50 Karten</button>
                <button type="button" class="set-preset-chip ${selectedPackSize === 100 ? 'active' : ''}" data-size="100">100 Karten</button>
                <button type="button" class="set-preset-chip ${selectedPackSize === 200 ? 'active' : ''}" data-size="200">200 Karten</button>
                <div style="display: inline-flex; align-items: center; gap: 6px; margin-left: 8px;">
                  <span style="font-size: 0.82rem; color: #a1a1aa;">Custom:</span>
                  <input type="number" id="inp-custom-pack-size" min="1" max="1000" value="${selectedPackSize}" class="form-input" style="width: 70px; padding: 5px 8px; font-size: 0.85rem; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #fff;" />
                </div>
              </div>
            </div>

            <!-- CUSTOM MODE VIEW -->
            <div id="view-mode-custom" style="display: ${generatorMode === 'custom' ? 'block' : 'none'}; margin-top: 16px;">
              <!-- Quick Split Templates -->
              ${splitTemplates.length > 0 ? `
                <div style="margin-bottom: 14px;">
                  <div style="font-size: 0.78rem; font-weight: 700; color: #a1a1aa; text-transform: uppercase; margin-bottom: 6px; display: flex; align-items: center; gap: 6px;">
                    <span>⚡ Schnellauswahl für ${poolCount} Karten:</span>
                  </div>
                  <div style="display: flex; gap: 8px; flex-wrap: wrap;" id="template-chips-container">
                    ${splitTemplates.map((t, idx) => `
                      <button type="button" class="split-template-chip" data-template-idx="${idx}">
                        ⚡ ${t.label}
                      </button>
                    `).join('')}
                  </div>
                </div>
              ` : ''}

              <!-- Pipeline Definitions List -->
              <div style="margin-bottom: 12px;">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                  <span style="font-size: 0.82rem; font-weight: 600; color: #cbd5e1;">Definierte Pipelines / Sets:</span>
                  <span style="font-size: 0.78rem; color: #a1a1aa;">Anzahl: <strong style="color: #fff;" id="custom-pipeline-count">${customPipelines.length}</strong></span>
                </div>
                <div class="custom-pipeline-list" id="custom-pipeline-list-container">
                  <!-- Dynamic rows rendered here -->
                </div>
              </div>

              <!-- Pipeline List Action Buttons -->
              <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; align-items: center;">
                <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-add-custom-set" style="padding: 6px 12px; font-size: 0.8125rem; border-color: rgba(168, 85, 247, 0.4); color: #d8b4fe;">
                  ➕ Weiteres Set hinzufügen
                </button>
                <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-add-remaining-as-set" style="padding: 6px 12px; font-size: 0.8125rem; border-color: rgba(56, 189, 248, 0.4); color: #38bdf8;">
                  ➕ Restkarten als Set anlegen
                </button>
                <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-clear-custom-sets" style="padding: 6px 12px; font-size: 0.8125rem; color: #71717a; margin-left: auto;">
                  🗑️ Zurücksetzen
                </button>
              </div>

              <!-- Capacity Progress Meter -->
              <div style="background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 12px;">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-size: 0.82rem;">
                  <span style="color: #cbd5e1;">Kapazitäts-Auslastung:</span>
                  <span id="custom-capacity-text" style="font-weight: 700; color: #fff;">0 / 0</span>
                </div>
                <div class="pool-capacity-meter">
                  <div class="pool-capacity-meter-bar" id="custom-capacity-bar" style="width: 0%; background: #4ade80;"></div>
                </div>
                <div id="custom-capacity-status" style="margin-top: 6px; font-size: 0.78rem; font-weight: 600;"></div>
              </div>
            </div>
          </div>

          <!-- 2. Hit Rules & Value Distribution -->
          <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 18px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
              <label style="font-weight: 700; font-size: 0.95rem; color: #fff; display: flex; align-items: center; gap: 8px; cursor: pointer;">
                <input type="checkbox" id="chk-use-hit-rule" checked style="width: 16px; height: 16px; accent-color: #a855f7; cursor: pointer;" />
                2. Garantierte Hit-Karten pro Set festlegen
              </label>
              <span class="hit-slot-badge">⚡ Hit Feature</span>
            </div>
            <p style="color: #94a3b8; font-size: 0.82rem; margin: 0 0 14px 0;">
              Definiere, wie viele wertvolle Karten garantiert in jedem Set enthalten sein sollen.
            </p>
            <div id="hit-rule-fields" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px;">
              <div>
                <label style="display: block; font-size: 0.8rem; color: #cbd5e1; margin-bottom: 4px; font-weight: 600;">Basis-Hits pro Set:</label>
                <input type="number" id="inp-hits-per-set" min="1" max="50" value="1" class="form-input" style="width: 100%; padding: 6px 10px; font-size: 0.875rem; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #facc15; font-weight: 700;" />
              </div>
              <div>
                <label style="display: block; font-size: 0.8rem; color: #cbd5e1; margin-bottom: 4px; font-weight: 600;">Mindestwert für Hits (CM Preis in €):</label>
                <div style="position: relative;">
                  <input type="number" id="inp-min-hit-price" step="0.5" min="0.1" value="5.00" class="form-input" style="width: 100%; padding: 6px 28px 6px 10px; font-size: 0.875rem; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #4ade80; font-weight: 700;" />
                  <span style="position: absolute; right: 10px; top: 7px; color: #94a3b8; font-size: 0.85rem;">€</span>
                </div>
              </div>
            </div>
            <div style="margin-top: 12px; display: flex; align-items: center; gap: 8px;">
              <input type="checkbox" id="chk-proportional-hits" checked style="width: 15px; height: 15px; accent-color: #a855f7; cursor: pointer;" />
              <label for="chk-proportional-hits" style="font-size: 0.82rem; color: #d8b4fe; cursor: pointer; user-select: none;">
                Hits proportional zur Set-Größe skalieren (z. B. ein 200er Set erhält doppelt so viele Hits wie ein 100er Set)
              </label>
            </div>
          </div>

          <!-- 3. Duplicate Limiter -->
          <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 18px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px;">
              <label style="font-weight: 700; font-size: 0.95rem; color: #fff; display: flex; align-items: center; gap: 8px; cursor: pointer;">
                <input type="checkbox" id="chk-use-max-dup" checked style="width: 16px; height: 16px; accent-color: #38bdf8; cursor: pointer;" />
                3. Maximale Duplikate pro Karte im Set begrenzen
              </label>
              <span class="hit-slot-badge" style="background: rgba(56, 189, 248, 0.15); border-color: rgba(56, 189, 248, 0.3); color: #38bdf8;">Anti-Cluster</span>
            </div>
            <p style="color: #94a3b8; font-size: 0.82rem; margin: 0 0 14px 0;">
              Verhindert, dass dieselbe Karte (anhand von Name & Set-Nummer) zu oft im selben Set landet.
            </p>
            <div id="dup-rule-fields" style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
              <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                <button type="button" class="dup-preset-chip active" data-dup="1">Max 1x (Keine Duplikate)</button>
                <button type="button" class="dup-preset-chip" data-dup="2">Max 2x</button>
                <button type="button" class="dup-preset-chip" data-dup="3">Max 3x</button>
                <button type="button" class="dup-preset-chip" data-dup="4">Max 4x</button>
              </div>
              <div style="display: inline-flex; align-items: center; gap: 6px; margin-left: 4px;">
                <span style="font-size: 0.82rem; color: #a1a1aa;">Eigene Zahl:</span>
                <input type="number" id="inp-max-dup" min="1" max="100" value="1" class="form-input" style="width: 65px; padding: 5px 8px; font-size: 0.85rem; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #fff;" />
              </div>
            </div>
          </div>

          <!-- 4. Base Card Price Filter -->
          <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 18px;">
            <label style="font-weight: 700; font-size: 0.95rem; color: #fff; display: flex; align-items: center; gap: 8px; cursor: pointer; margin-bottom: 8px;">
              <input type="checkbox" id="chk-use-base-range" style="width: 16px; height: 16px; accent-color: #3b82f6; cursor: pointer;" />
              4. Preisbereich für Basis-Karten (Filler Slots) begrenzen
            </label>
            <div id="base-range-fields" style="display: none; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; margin-top: 10px;">
              <div>
                <label style="display: block; font-size: 0.8rem; color: #cbd5e1; margin-bottom: 4px;">Min. Preis (€):</label>
                <input type="number" id="inp-min-base-price" step="0.1" min="0" value="0.00" class="form-input" style="width: 100%; padding: 6px 10px; font-size: 0.85rem; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #fff;" />
              </div>
              <div>
                <label style="display: block; font-size: 0.8rem; color: #cbd5e1; margin-bottom: 4px;">Max. Preis (€):</label>
                <input type="number" id="inp-max-base-price" step="0.1" min="0.1" value="4.99" class="form-input" style="width: 100%; padding: 6px 10px; font-size: 0.85rem; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #fff;" />
              </div>
            </div>
          </div>

          <!-- 5. Distribution Strategy & Prefix -->
          <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 18px;">
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 12px;">
              <div>
                <label style="display: block; font-weight: 700; font-size: 0.85rem; color: #fff; margin-bottom: 6px;">
                  5. Verteilungslogik:
                </label>
                <select id="sel-strategy" class="form-input" style="width: 100%; padding: 6px 10px; font-size: 0.85rem; background: rgba(0,0,0,0.4); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #fff;">
                  <option value="balanced" selected>⚖️ Ausbalanciert (Gleichmäßiger Ø-Wert pro Karte über alle Sets)</option>
                  <option value="sequential">📋 Original-Reihenfolge (Sequentiell aus CSV)</option>
                  <option value="random">🎲 Zufällig durchmischen (Mystery Pack)</option>
                </select>
              </div>
              <div>
                <label style="display: block; font-weight: 700; font-size: 0.85rem; color: #fff; margin-bottom: 6px;">
                  Set-Name Standardpräfix:
                </label>
                <input type="text" id="inp-set-prefix" value="Set #" class="form-input" style="width: 100%; padding: 6px 10px; font-size: 0.85rem; background: rgba(0,0,0,0.4); border: 1px solid rgba(255,255,255,0.15); border-radius: 6px; color: #fff;" />
              </div>
            </div>
            <div style="background: rgba(168, 85, 247, 0.1); border: 1px solid rgba(168, 85, 247, 0.25); border-radius: 8px; padding: 8px 12px; font-size: 0.8rem; color: #e9d5ff;">
              💡 <strong>Ausbalancierter Modus:</strong> Verteilt wertvolle Hits und Basiskarten so auf alle Sets, dass jedes Set einen fairen, nahezu identischen Durchschnittswert (€ pro Karte) erzielt.
            </div>
          </div>

          <!-- Simulation Preview Bar -->
          <div id="simulation-summary-box" style="background: rgba(168, 85, 247, 0.08); border: 1px solid rgba(168, 85, 247, 0.25); border-radius: 12px; padding: 14px 18px; display: flex; flex-direction: column; gap: 8px;">
            <div style="font-size: 0.8rem; font-weight: 700; color: #d8b4fe; text-transform: uppercase; letter-spacing: 0.04em;">
              📊 Live-Simulation für den aktuellen Kartenpool:
            </div>
            <div id="sim-stats-container" style="display: flex; gap: 14px; flex-wrap: wrap; font-size: 0.875rem; color: #f1f5f9;">
              <!-- Dynamic stats -->
            </div>
          </div>

          ${currentSets.length > 0 ? `
            <div style="display: flex; align-items: center; gap: 8px; background: rgba(59, 130, 246, 0.08); border: 1px solid rgba(59, 130, 246, 0.25); border-radius: 8px; padding: 10px 14px;">
              <input type="checkbox" id="chk-append-sets" checked style="width: 16px; height: 16px; accent-color: #3b82f6; cursor: pointer;" />
              <label for="chk-append-sets" style="font-size: 0.85rem; color: #93c5fd; cursor: pointer; user-select: none;">
                An bestehende Sets anhängen (${currentSets.length} Sets bereits vorhanden)
              </label>
            </div>
          ` : ''}

          <!-- Action Buttons -->
          <div id="action-buttons-container" style="margin-top: 4px;">
            <!-- Rendered dynamically depending on mode -->
          </div>
        </div>
      `;

      // Elements
      const btnModeCustom = container.querySelector('#btn-mode-custom');
      const btnModeUniform = container.querySelector('#btn-mode-uniform');
      const viewModeCustom = container.querySelector('#view-mode-custom');
      const viewModeUniform = container.querySelector('#view-mode-uniform');

      const chipButtons = container.querySelectorAll('.set-preset-chip');
      const customSizeInput = container.querySelector('#inp-custom-pack-size');
      const customPipelineList = container.querySelector('#custom-pipeline-list-container');
      const customPipelineCount = container.querySelector('#custom-pipeline-count');
      const customCapacityText = container.querySelector('#custom-capacity-text');
      const customCapacityBar = container.querySelector('#custom-capacity-bar');
      const customCapacityStatus = container.querySelector('#custom-capacity-status');
      const btnAddCustomSet = container.querySelector('#btn-add-custom-set');
      const btnAddRemainingAsSet = container.querySelector('#btn-add-remaining-as-set');
      const btnClearCustomSets = container.querySelector('#btn-clear-custom-sets');

      const chkUseHit = container.querySelector('#chk-use-hit-rule');
      const inpHitsPerSet = container.querySelector('#inp-hits-per-set');
      const inpMinHitPrice = container.querySelector('#inp-min-hit-price');
      const chkProportionalHits = container.querySelector('#chk-proportional-hits');
      const chkUseMaxDup = container.querySelector('#chk-use-max-dup');
      const dupChipButtons = container.querySelectorAll('.dup-preset-chip');
      const inpMaxDup = container.querySelector('#inp-max-dup');
      const chkUseBase = container.querySelector('#chk-use-base-range');
      const baseFields = container.querySelector('#base-range-fields');
      const inpMinBasePrice = container.querySelector('#inp-min-base-price');
      const inpMaxBasePrice = container.querySelector('#inp-max-base-price');
      const selStrategy = container.querySelector('#sel-strategy');
      const inpPrefix = container.querySelector('#inp-set-prefix');
      const simContainer = container.querySelector('#sim-stats-container');
      const chkAppend = container.querySelector('#chk-append-sets');
      const actionButtonsContainer = container.querySelector('#action-buttons-container');

      let selectedMaxDup = 1;

      // Mode Switch Handlers
      btnModeCustom.addEventListener('click', () => {
        generatorMode = 'custom';
        btnModeCustom.classList.add('active');
        btnModeUniform.classList.remove('active');
        viewModeCustom.style.display = 'block';
        viewModeUniform.style.display = 'none';
        renderCustomPipelineList();
        updateSimulation();
      });

      btnModeUniform.addEventListener('click', () => {
        generatorMode = 'uniform';
        btnModeUniform.classList.add('active');
        btnModeCustom.classList.remove('active');
        viewModeUniform.style.display = 'block';
        viewModeCustom.style.display = 'none';
        updateSimulation();
      });

      // Render Custom Pipeline Rows
      function renderCustomPipelineList() {
        if (!customPipelineList) return;
        customPipelineList.innerHTML = '';
        if (customPipelineCount) customPipelineCount.textContent = customPipelines.length;

        if (customPipelines.length === 0) {
          customPipelineList.innerHTML = `
            <div style="padding: 16px; text-align: center; color: #71717a; font-size: 0.82rem; background: rgba(0,0,0,0.2); border-radius: 8px;">
              Noch keine Pipelines angelegt. Klicke auf eine Schnellauswahl oben oder auf "➕ Weiteres Set hinzufügen".
            </div>
          `;
          return;
        }

        customPipelines.forEach((pipeline, idx) => {
          const row = document.createElement('div');
          row.className = 'custom-pipeline-row';

          row.innerHTML = `
            <span class="custom-pipeline-idx">#${idx + 1}</span>
            <input type="text" class="custom-pipeline-name-input" value="${pipeline.name || `Set #${idx + 1}`}" placeholder="Set Name" />
            <div style="display: flex; align-items: center; gap: 4px;">
              <span style="font-size: 0.8rem; color: #94a3b8;">Größe:</span>
              <input type="number" class="custom-pipeline-size-input" min="1" max="5000" value="${pipeline.size || 100}" />
              <span style="font-size: 0.78rem; color: #71717a;">Karten</span>
            </div>
            <div style="display: flex; gap: 4px; align-items: center; margin-left: auto;">
              <button type="button" class="custom-pipeline-quick-btn btn-quick-add" data-delta="50">+50</button>
              <button type="button" class="custom-pipeline-quick-btn btn-quick-add" data-delta="100">+100</button>
              <button type="button" class="custom-pipeline-quick-btn btn-quick-sub" data-delta="50">-50</button>
              <button type="button" class="custom-pipeline-del-btn" title="Dieses Set entfernen">✕</button>
            </div>
          `;

          const nameInp = row.querySelector('.custom-pipeline-name-input');
          const sizeInp = row.querySelector('.custom-pipeline-size-input');
          const delBtn = row.querySelector('.custom-pipeline-del-btn');
          const quickBtns = row.querySelectorAll('.btn-quick-add, .btn-quick-sub');

          nameInp.addEventListener('input', () => {
            pipeline.name = nameInp.value;
          });

          sizeInp.addEventListener('input', () => {
            const val = parseInt(sizeInp.value, 10);
            if (!isNaN(val) && val > 0) {
              pipeline.size = val;
              updateSimulation();
            }
          });

          quickBtns.forEach((qb) => {
            qb.addEventListener('click', () => {
              const delta = parseInt(qb.getAttribute('data-delta'), 10) || 50;
              const isSub = qb.classList.contains('btn-quick-sub');
              const newSize = isSub ? Math.max(10, (pipeline.size || 100) - delta) : (pipeline.size || 100) + delta;
              pipeline.size = newSize;
              sizeInp.value = newSize;
              updateSimulation();
            });
          });

          delBtn.addEventListener('click', () => {
            customPipelines.splice(idx, 1);
            renderCustomPipelineList();
            updateSimulation();
          });

          customPipelineList.appendChild(row);
        });
      }

      // Add Set Handler
      btnAddCustomSet.addEventListener('click', () => {
        const isAppendActive = chkAppend ? chkAppend.checked : false;
        const currentPool = isAppendActive ? allCards.filter((c) => !c.setId) : allCards;
        const totalPlanned = customPipelines.reduce((s, p) => s + (p.size || 0), 0);
        const remaining = Math.max(0, currentPool.length - totalPlanned);

        const newSize = remaining >= 100 ? 100 : remaining > 0 ? remaining : 100;
        customPipelines.push({
          id: `p_${Date.now()}_${customPipelines.length + 1}`,
          name: `Set #${customPipelines.length + 1}`,
          size: newSize,
        });
        renderCustomPipelineList();
        updateSimulation();
      });

      // Add Remaining as Set
      btnAddRemainingAsSet.addEventListener('click', () => {
        const isAppendActive = chkAppend ? chkAppend.checked : false;
        const currentPool = isAppendActive ? allCards.filter((c) => !c.setId) : allCards;
        const totalPlanned = customPipelines.reduce((s, p) => s + (p.size || 0), 0);
        const remaining = Math.max(0, currentPool.length - totalPlanned);

        if (remaining <= 0) {
          showToast('Keine unverteilten Restkarten mehr im Pool vorhanden.');
          return;
        }

        customPipelines.push({
          id: `p_${Date.now()}_${customPipelines.length + 1}`,
          name: `Set #${customPipelines.length + 1}`,
          size: remaining,
        });
        renderCustomPipelineList();
        updateSimulation();
      });

      // Clear Custom Sets
      btnClearCustomSets.addEventListener('click', () => {
        customPipelines = [];
        renderCustomPipelineList();
        updateSimulation();
      });

      // Split Template Chips Handler
      container.querySelectorAll('.split-template-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
          const tIdx = parseInt(chip.getAttribute('data-template-idx'), 10);
          const template = splitTemplates[tIdx];
          if (template && Array.isArray(template.sets)) {
            customPipelines = template.sets.map((sz, i) => ({
              id: `p_${Date.now()}_${i + 1}`,
              name: `Set #${i + 1}`,
              size: sz,
            }));
            renderCustomPipelineList();
            updateSimulation();
          }
        });
      });

      function updateSimulation() {
        useHitRule = chkUseHit.checked;
        hitsPerSet = parseInt(inpHitsPerSet.value, 10) || 1;
        minHitPrice = parseFloat(inpMinHitPrice.value) || 5.0;
        proportionalHits = chkProportionalHits ? chkProportionalHits.checked : true;
        const useDupLimit = chkUseMaxDup ? chkUseMaxDup.checked : true;
        const maxDup = useDupLimit ? parseInt(inpMaxDup.value, 10) || 1 : null;
        useBaseRange = chkUseBase.checked;
        minBasePrice = parseFloat(inpMinBasePrice.value) || 0;
        maxBasePrice = parseFloat(inpMaxBasePrice.value) || Infinity;
        strategy = selStrategy.value;
        namePrefix = inpPrefix.value || 'Set #';

        const isAppendActive = chkAppend ? chkAppend.checked : false;
        const availablePool = isAppendActive ? allCards.filter((c) => !c.setId) : allCards;

        const hitCandidates = availablePool.filter((c) => (c.lastPrice || 0) >= minHitPrice);
        const baseCandidates = availablePool.filter((c) => {
          const p = c.lastPrice || 0;
          if (useHitRule && p >= minHitPrice) return false;
          if (useBaseRange) return p >= minBasePrice && p <= maxBasePrice;
          return true;
        });

        if (generatorMode === 'custom') {
          const totalPlanned = customPipelines.reduce((sum, p) => sum + (p.size || 0), 0);
          const totalAvailable = availablePool.length;
          const remaining = totalAvailable - totalPlanned;
          const pct = totalAvailable > 0 ? Math.min(100, Math.round((totalPlanned / totalAvailable) * 100)) : 0;

          if (customCapacityText) {
            customCapacityText.textContent = `${totalPlanned} / ${totalAvailable} Karten (${pct}%)`;
          }

          if (customCapacityBar) {
            customCapacityBar.style.width = `${Math.min(100, pct)}%`;
            if (totalPlanned === totalAvailable) {
              customCapacityBar.style.background = '#4ade80';
            } else if (totalPlanned < totalAvailable) {
              customCapacityBar.style.background = '#38bdf8';
            } else {
              customCapacityBar.style.background = '#ef4444';
            }
          }

          if (customCapacityStatus) {
            if (totalPlanned === totalAvailable && totalAvailable > 0) {
              customCapacityStatus.innerHTML = `<span style="color: #4ade80;">✅ Perfekt aufgeteilt! Alle ${totalAvailable} Karten aus dem Pool sind exakt verplant.</span>`;
            } else if (totalPlanned < totalAvailable) {
              customCapacityStatus.innerHTML = `<span style="color: #facc15;">⚠️ Noch ${remaining} Restkarten im Pool unverteilt.</span>`;
            } else {
              customCapacityStatus.innerHTML = `<span style="color: #ef4444;">🛑 Geplante Karten (${totalPlanned}) überschreiten den verfügbaren Pool (${totalAvailable}) um ${Math.abs(remaining)} Karten!</span>`;
            }
          }

          simContainer.innerHTML = `
            <div>⚡ Gefundene Hits (≥ ${minHitPrice.toFixed(2)} €): <strong style="color: #facc15;">${hitCandidates.length}</strong></div>
            <div>🃏 Basis-Karten: <strong style="color: #38bdf8;">${baseCandidates.length}</strong></div>
            <div>🛡️ Duplikat-Limit: <strong style="color: #38bdf8;">${useDupLimit ? `Max ${maxDup}x` : 'Unbegrenzt'}</strong></div>
            <div>📦 Geplante Sets: <strong style="color: #c084fc;">${customPipelines.length} Sets (${customPipelines.map((p) => p.size).join(' + ')} Karten)</strong></div>
          `;

          // Action Button in custom mode
          const isValid = customPipelines.length > 0 && totalPlanned <= totalAvailable && totalPlanned > 0;
          actionButtonsContainer.innerHTML = `
            <button type="button" id="btn-run-generate-custom" class="shadcn-btn shadcn-btn-primary" style="width: 100%; padding: 14px 20px; font-size: 1rem; justify-content: center; font-weight: 700; background: linear-gradient(135deg, #a855f7, #6366f1) !important; color: #fff !important; border: none !important;" ${!isValid ? 'disabled style="opacity: 0.5;"' : ''}>
              ${isValid ? `🚀 Alle ${customPipelines.length} definierten Pipelines (${totalPlanned} Karten) generieren` : '⚠️ Pipeline-Größe ungültig oder übersteigt Pool'}
            </button>
          `;

          const btnRunCustom = actionButtonsContainer.querySelector('#btn-run-generate-custom');
          if (btnRunCustom && isValid) {
            btnRunCustom.addEventListener('click', () => executeCustomGeneration());
          }
        } else {
          // UNIFORM MODE
          let maxSets = 0;
          if (useHitRule && hitsPerSet > 0) {
            maxSets = calculateMaxPossibleSets(hitCandidates, baseCandidates, selectedPackSize, hitsPerSet, maxDup);
          } else {
            maxSets = calculateMaxPossibleSets([], hitCandidates.concat(baseCandidates), selectedPackSize, 0, maxDup);
          }

          const totalUsed = maxSets * selectedPackSize;
          const remaining = Math.max(0, availablePool.length - totalUsed);

          simContainer.innerHTML = `
            <div>⚡ Gefundene Hits (≥ ${minHitPrice.toFixed(2)} €): <strong style="color: #facc15;">${hitCandidates.length}</strong></div>
            <div>🃏 Basis-Karten: <strong style="color: #38bdf8;">${baseCandidates.length}</strong></div>
            <div>🛡️ Duplikat-Limit: <strong style="color: #38bdf8;">${useDupLimit ? `Max ${maxDup}x` : 'Unbegrenzt'}</strong></div>
            <div>📦 Mögliche Sets: <strong style="color: #4ade80;">${maxSets} Sets à ${selectedPackSize} Karten</strong></div>
            <div>⚠️ Nicht zugeordnete Restkarten: <strong style="color: #cbd5e1;">${remaining}</strong></div>
          `;

          actionButtonsContainer.innerHTML = `
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
              <button type="button" id="btn-run-generate-single-set" class="shadcn-btn shadcn-btn-secondary" style="padding: 12px 16px; font-size: 0.9375rem; justify-content: center; font-weight: 700; border-color: rgba(168, 85, 247, 0.5); color: #d8b4fe; background: rgba(168, 85, 247, 0.12);" ${maxSets <= 0 ? 'disabled style="opacity: 0.5;"' : ''}>
                📦 Nur 1 Set (${selectedPackSize} Karten)
              </button>
              <button type="button" id="btn-run-generate-all-sets" class="shadcn-btn shadcn-btn-primary" style="padding: 12px 16px; font-size: 0.9375rem; justify-content: center; font-weight: 700; background: linear-gradient(135deg, #a855f7, #6366f1) !important; color: #fff !important; border: none !important;" ${maxSets <= 0 ? 'disabled style="opacity: 0.5;"' : ''}>
                ${maxSets > 0 ? `🚀 Alle ${maxSets} Sets generieren` : '⚠️ Keine vollständigen Sets möglich'}
              </button>
            </div>
          `;

          const btnRunSingle = actionButtonsContainer.querySelector('#btn-run-generate-single-set');
          const btnRunAll = actionButtonsContainer.querySelector('#btn-run-generate-all-sets');

          if (btnRunSingle && maxSets > 0) {
            btnRunSingle.addEventListener('click', () => executeUniformGeneration(1));
          }
          if (btnRunAll && maxSets > 0) {
            btnRunAll.addEventListener('click', () => executeUniformGeneration(null));
          }
        }
      }

      chipButtons.forEach((btn) => {
        btn.addEventListener('click', () => {
          chipButtons.forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          selectedPackSize = parseInt(btn.getAttribute('data-size'), 10);
          if (customSizeInput) customSizeInput.value = selectedPackSize;
          updateSimulation();
        });
      });

      if (customSizeInput) {
        customSizeInput.addEventListener('input', () => {
          const val = parseInt(customSizeInput.value, 10);
          if (!isNaN(val) && val > 0) {
            selectedPackSize = val;
            chipButtons.forEach((b) => {
              if (parseInt(b.getAttribute('data-size'), 10) === val) b.classList.add('active');
              else b.classList.remove('active');
            });
            updateSimulation();
          }
        });
      }

      chkUseHit.addEventListener('change', () => {
        container.querySelector('#hit-rule-fields').style.opacity = chkUseHit.checked ? '1' : '0.4';
        updateSimulation();
      });

      if (chkUseMaxDup) {
        chkUseMaxDup.addEventListener('change', () => {
          container.querySelector('#dup-rule-fields').style.opacity = chkUseMaxDup.checked ? '1' : '0.4';
          updateSimulation();
        });
      }

      dupChipButtons.forEach((btn) => {
        btn.addEventListener('click', () => {
          dupChipButtons.forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          selectedMaxDup = parseInt(btn.getAttribute('data-dup'), 10);
          inpMaxDup.value = selectedMaxDup;
          updateSimulation();
        });
      });

      inpMaxDup.addEventListener('input', () => {
        const val = parseInt(inpMaxDup.value, 10);
        if (!isNaN(val) && val > 0) {
          selectedMaxDup = val;
          dupChipButtons.forEach((b) => {
            if (parseInt(b.getAttribute('data-dup'), 10) === val) b.classList.add('active');
            else b.classList.remove('active');
          });
          updateSimulation();
        }
      });

      chkUseBase.addEventListener('change', () => {
        baseFields.style.display = chkUseBase.checked ? 'grid' : 'none';
        updateSimulation();
      });

      if (chkAppend) {
        chkAppend.addEventListener('change', updateSimulation);
      }

      inpHitsPerSet.addEventListener('input', updateSimulation);
      inpMinHitPrice.addEventListener('input', updateSimulation);
      if (chkProportionalHits) chkProportionalHits.addEventListener('change', updateSimulation);
      inpMinBasePrice.addEventListener('input', updateSimulation);
      inpMaxBasePrice.addEventListener('input', updateSimulation);
      selStrategy.addEventListener('change', updateSimulation);
      inpPrefix.addEventListener('input', updateSimulation);

      renderCustomPipelineList();
      updateSimulation();

      // Custom Pipeline Execution
      function executeCustomGeneration() {
        const isAppendActive = chkAppend ? chkAppend.checked : false;
        const useDupLimit = chkUseMaxDup ? chkUseMaxDup.checked : true;
        const maxDup = useDupLimit ? parseInt(inpMaxDup.value, 10) || 1 : null;

        const config = {
          customSets: customPipelines.map((p, idx) => ({
            name: (p.name || `Set #${idx + 1}`).trim(),
            targetSize: parseInt(p.size, 10) || 10,
          })),
          useHitRule: chkUseHit.checked,
          hitsPerSet: parseInt(inpHitsPerSet.value, 10) || 1,
          minHitPrice: parseFloat(inpMinHitPrice.value) || 5.0,
          proportionalHits: chkProportionalHits ? chkProportionalHits.checked : true,
          useMaxDuplicates: useDupLimit,
          maxDuplicates: maxDup,
          useBaseRange: chkUseBase.checked,
          minBasePrice: parseFloat(inpMinBasePrice.value) || 0,
          maxBasePrice: parseFloat(inpMaxBasePrice.value) || Infinity,
          strategy: selStrategy.value,
          namePrefix: inpPrefix.value || 'Set #',
          append: isAppendActive,
        };

        const result = setBuilderInstance.generateSets(allCards, config);
        if (result.totalSets > 0) {
          currentModalTab = 'overview';
          renderModalContent();
          showToast(`🎉 ${result.totalSets} Pipelines (${customPipelines.map((p) => p.size).join(' + ')} Karten) erfolgreich erstellt!`);
        } else {
          alert(result.error || 'Fehler beim Generieren der Sets.');
        }
      }

      // Uniform Execution
      function executeUniformGeneration(maxSets = null) {
        const isAppendActive = chkAppend ? chkAppend.checked : false;
        const useDupLimit = chkUseMaxDup ? chkUseMaxDup.checked : true;
        const maxDup = useDupLimit ? parseInt(inpMaxDup.value, 10) || 1 : null;

        const config = {
          packSize: selectedPackSize,
          useHitRule: chkUseHit.checked,
          hitsPerSet: parseInt(inpHitsPerSet.value, 10) || 1,
          minHitPrice: parseFloat(inpMinHitPrice.value) || 5.0,
          proportionalHits: false,
          useMaxDuplicates: useDupLimit,
          maxDuplicates: maxDup,
          useBaseRange: chkUseBase.checked,
          minBasePrice: parseFloat(inpMinBasePrice.value) || 0,
          maxBasePrice: parseFloat(inpMaxBasePrice.value) || Infinity,
          strategy: selStrategy.value,
          namePrefix: inpPrefix.value || 'Set #',
          maxSets: maxSets,
          append: isAppendActive,
        };

        const result = setBuilderInstance.generateSets(allCards, config);
        if (result.totalSets > 0) {
          currentModalTab = 'overview';
          renderModalContent();
          if (maxSets === 1) {
            showToast(`🎉 1 Set mit ${selectedPackSize} Karten erfolgreich erstellt!`);
          } else {
            showToast(`🎉 ${result.totalSets} Sets mit je ${selectedPackSize} Karten erfolgreich erstellt!`);
          }
        } else {
          alert(result.error || 'Fehler beim Generieren der Sets.');
        }
      }
    }

    // --- Tab 2: Sets Übersicht ---
    function renderOverviewTab(container) {
      const sets = setBuilderInstance.getSets();
      const allCards = bulkScannerInstance.scanItems || [];
      const assignedCount = allCards.filter((c) => c.setId).length;

      // Compute overview analytics across all sets
      let totalValueAllSets = 0;
      let totalCardsInSets = 0;
      const setAverages = [];

      sets.forEach((s) => {
        const st = setBuilderInstance.calculateSetStats(s);
        totalValueAllSets += st.totalValue;
        totalCardsInSets += st.cardCount;
        if (st.cardCount > 0) setAverages.push(st.avgPrice);
      });

      const overallAvg = totalCardsInSets > 0 ? totalValueAllSets / totalCardsInSets : 0;
      const minAvg = setAverages.length > 0 ? Math.min(...setAverages) : 0;
      const maxAvg = setAverages.length > 0 ? Math.max(...setAverages) : 0;
      const avgSpread = maxAvg - minAvg;

      container.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; flex-wrap: wrap; gap: 12px;">
          <div>
            <h4 style="font-size: 1.05rem; font-weight: 700; color: #fff; margin: 0 0 2px 0;">
              Pipeline Sets (${sets.length})
            </h4>
            <p style="color: #94a3b8; font-size: 0.82rem; margin: 0;">
              ${assignedCount} von ${allCards.length} Karten in ${sets.length} Sets zugeordnet.
            </p>
          </div>
          <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center;">
            <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-overview-create-set" style="padding: 6px 12px; font-size: 0.8125rem;">
              ➕ Neues Set
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-overview-balance-values" style="padding: 6px 12px; font-size: 0.8125rem; border-color: rgba(168, 85, 247, 0.4); color: #d8b4fe;" ${sets.length <= 1 ? 'disabled' : ''} title="Gleicht die Durchschnittspreise pro Karte über alle Sets gleichmäßig an">
              ⚖️ Werte über Sets ausgleichen
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-overview-separate-duplicates-all" style="padding: 6px 12px; font-size: 0.8125rem; border-color: rgba(56, 189, 248, 0.4); color: #38bdf8;" ${sets.length === 0 ? 'disabled' : ''} title="Ordnet alle Sets so an, dass keine Duplikate direkt hintereinander liegen">
              🔀 Duplikate entzerren (Alle)
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-overview-export-whatnot" style="padding: 6px 12px; font-size: 0.8125rem;" ${sets.length === 0 ? 'disabled' : ''}>
              📥 Whatnot CSV Export
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-overview-export-enriched" style="padding: 6px 12px; font-size: 0.8125rem;" ${sets.length === 0 ? 'disabled' : ''}>
              📥 Standard CSV Export
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-overview-clear-all" style="padding: 6px 12px; font-size: 0.8125rem; color: #ef4444; border-color: rgba(239, 68, 68, 0.3);" ${sets.length === 0 ? 'disabled' : ''}>
              🗑️ Alle leeren
            </button>
          </div>
        </div>

        ${sets.length > 0 ? `
          <!-- Value Balance Analytics Banner -->
          <div style="background: rgba(168, 85, 247, 0.08); border: 1px solid rgba(168, 85, 247, 0.2); border-radius: 10px; padding: 10px 16px; margin-bottom: 20px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;">
            <div style="display: flex; align-items: center; gap: 16px; flex-wrap: wrap; font-size: 0.82rem;">
              <span>📦 Gesamtwert: <strong style="color: #4ade80;">${totalValueAllSets.toFixed(2)} €</strong></span>
              <span>•</span>
              <span>Ø pro Karte: <strong style="color: #38bdf8;">${overallAvg.toFixed(2)} €</strong></span>
              <span>•</span>
              <span>Ø-Spanne: <strong style="${avgSpread < 0.2 ? 'color: #4ade80;' : 'color: #facc15;'}">${minAvg.toFixed(2)} € – ${maxAvg.toFixed(2)} € (Diff: ${avgSpread.toFixed(2)} €)</strong></span>
            </div>
            ${avgSpread <= 0.2 ? `
              <span class="hit-slot-badge" style="background: rgba(74, 222, 128, 0.15); border-color: rgba(74, 222, 128, 0.4); color: #4ade80;">
                ✓ Optimal ausbalanciert
              </span>
            ` : `
              <span class="hit-slot-badge" style="background: rgba(250, 204, 21, 0.15); border-color: rgba(250, 204, 21, 0.4); color: #facc15;">
                ⚖️ Klicke 'Werte über Sets ausgleichen' zum Feinabgleich
              </span>
            `}
          </div>
        ` : ''}

        <div id="overview-sets-grid-container"></div>
      `;

      const gridContainer = container.querySelector('#overview-sets-grid-container');

      if (sets.length === 0) {
        gridContainer.innerHTML = `
          <div style="text-align: center; padding: 48px 16px; background: rgba(255,255,255,0.02); border: 1px dashed rgba(255,255,255,0.12); border-radius: 12px;">
            <p style="font-size: 1.1rem; color: #e2e8f0; font-weight: 600; margin: 0 0 8px 0;">Noch keine Sets angelegt</p>
            <p style="color: #94a3b8; font-size: 0.875rem; margin: 0 0 16px 0;">Wechsle zum Tab "Pipeline Generator", um deine ${allCards.length} Karten in gleichmäßige oder individuelle Sets aufzuteilen.</p>
            <button type="button" class="shadcn-btn shadcn-btn-primary" id="btn-empty-switch-generate">
              ⚙️ Jetzt Sets generieren
            </button>
          </div>
        `;
        gridContainer.querySelector('#btn-empty-switch-generate')?.addEventListener('click', () => {
          currentModalTab = 'generate';
          renderModalContent();
        });
        return;
      }

      const grid = document.createElement('div');
      grid.className = 'set-card-grid';

      sets.forEach((set, setIndex) => {
        const stats = setBuilderInstance.calculateSetStats(set);
        const cardEl = document.createElement('div');
        cardEl.className = 'set-card-item';

        const topCardsPreviewHtml = set.cards.slice(0, 4).map((c) => `
          <div style="display: flex; align-items: center; gap: 6px; font-size: 0.75rem; color: #cbd5e1; background: rgba(0,0,0,0.3); padding: 3px 6px; border-radius: 4px;" title="${c.detectedName || c.rawName}">
            <span class="csv-index-badge" style="font-size: 0.68rem; padding: 1px 4px;">CSV #${c.originalIndex || c.index}</span>
            <span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 130px;">${c.nameDe || c.detectedName || c.rawName}</span>
            <span style="color: #4ade80; font-weight: 700; margin-left: auto;">${c.lastPrice !== null && c.lastPrice !== undefined ? c.lastPrice.toFixed(2) + '€' : '-'}</span>
          </div>
        `).join('');

        cardEl.innerHTML = `
          <div>
            <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 10px;">
              <div>
                <h5 style="color: #fff; font-size: 1rem; font-weight: 700; margin: 0 0 2px 0;">📦 ${set.name}</h5>
                <span class="set-card-badge">${set.cards.length} / ${set.targetSize} Karten</span>
              </div>
              <button type="button" class="btn-delete-set" data-set-id="${set.id}" title="Set löschen" style="background: transparent; border: none; color: #71717a; cursor: pointer; padding: 4px; font-size: 0.9rem; transition: color 0.15s ease;">
                🗑️
              </button>
            </div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 12px; background: rgba(0,0,0,0.25); border-radius: 8px; padding: 8px 10px;">
              <div>
                <div style="font-size: 0.7rem; color: #94a3b8; text-transform: uppercase;">Gesamtwert:</div>
                <div style="font-size: 0.95rem; font-weight: 700; color: #4ade80;">${stats.totalValue.toFixed(2)} €</div>
              </div>
              <div>
                <div style="font-size: 0.7rem; color: #94a3b8; text-transform: uppercase;">Ø pro Karte:</div>
                <div style="font-size: 0.95rem; font-weight: 700; color: #38bdf8;">${stats.avgPrice.toFixed(2)} €</div>
              </div>
            </div>

            ${set.cards.length > 0 ? `
              <div style="display: flex; flex-direction: column; gap: 4px; margin-bottom: 14px;">
                <div style="font-size: 0.7rem; color: #a1a1aa; font-weight: 600;">Karten-Vorschau (CSV-Originalnummern):</div>
                ${topCardsPreviewHtml}
                ${set.cards.length > 4 ? `<div style="font-size: 0.72rem; color: #71717a; text-align: center;">+ ${set.cards.length - 4} weitere Karten</div>` : ''}
              </div>
            ` : `
              <div style="padding: 16px; text-align: center; color: #71717a; font-size: 0.8rem;">Dieses Set ist noch leer.</div>
            `}
          </div>

          <div style="display: flex; gap: 6px; flex-wrap: wrap; border-top: 1px solid rgba(255,255,255,0.06); padding-top: 12px; margin-top: auto;">
            <button type="button" class="shadcn-btn shadcn-btn-primary btn-inspect-set" data-set-id="${set.id}" style="flex: 1; padding: 6px 10px; font-size: 0.8rem; justify-content: center;">
              👁️ Sortieren & Drag & Drop
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary btn-separate-duplicates-single" data-set-id="${set.id}" title="Duplikate in diesem Set entzerren (nicht direkt hintereinander)" style="padding: 6px 8px; font-size: 0.8rem; border-color: rgba(56, 189, 248, 0.35); color: #38bdf8;">
              🔀 Entzerren
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary btn-export-single-set" data-set-id="${set.id}" title="Als Whatnot CSV exportieren" style="padding: 6px 8px; font-size: 0.8rem;">
              📥 CSV
            </button>
            <button type="button" class="shadcn-btn shadcn-btn-secondary btn-stream-single-set" data-set-id="${set.id}" title="Dieses Set in Stream Overlay laden" style="padding: 6px 8px; font-size: 0.8rem; color: #60a5fa;">
              📺 Overlay
            </button>
          </div>
        `;

        // Action Handlers
        cardEl.querySelector('.btn-inspect-set').addEventListener('click', () => {
          currentDetailSetId = set.id;
          currentModalTab = 'detail';
          renderModalContent();
        });

        cardEl.querySelector('.btn-separate-duplicates-single')?.addEventListener('click', () => {
          setBuilderInstance.separateDuplicates(set.id);
          renderModalContent();
          showToast(`Duplikate in Set '${set.name}' wurden erfolgreich entzerrt!`);
        });

        cardEl.querySelector('.btn-delete-set').addEventListener('click', () => {
          if (confirm(`Set '${set.name}' wirklich löschen? Die Karten werden wieder freigegeben.`)) {
            setBuilderInstance.deleteSet(set.id, allCards);
            renderModalContent();
          }
        });

        cardEl.querySelector('.btn-export-single-set').addEventListener('click', () => {
          const csvContent = setBuilderInstance.exportSetToWhatnotCSV(set);
          if (!csvContent) return;
          triggerTrackedCsvDownload({
            csvContent,
            fileName: `${set.name.replace(/[^A-Za-z0-9]/g, '_')}_whatnot.csv`,
            displayName: `${set.name} (Whatnot CSV)`,
            sourceType: 'Set Whatnot CSV',
            items: set.cards || [],
          });
          showToast(`"${set.name}" heruntergeladen & im CSV-Verlauf gespeichert.`);
        });

        cardEl.querySelector('.btn-stream-single-set').addEventListener('click', async (ev) => {
          if (set.cards.length === 0) {
            alert('Dieses Set hat keine Karten.');
            return;
          }
          const btn = ev.currentTarget;
          const origHtml = btn ? btn.innerHTML : '';
          if (btn) {
            btn.disabled = true;
            btn.textContent = 'Wird gesendet...';
          }
          try {
            activeStreamHistoryEntryId = lastExportedHistoryEntryId || null;
            await pushNewStreamQueue(set.cards, { index: 0 });
            closeModal();
            navigate('/stream-overlay');
          } finally {
            if (btn) {
              btn.disabled = false;
              btn.innerHTML = origHtml;
            }
          }
        });

        grid.appendChild(cardEl);
      });

      gridContainer.appendChild(grid);

      // Top action bar handlers
      container.querySelector('#btn-overview-create-set')?.addEventListener('click', () => {
        const name = prompt('Name für das neue Set:', `Set #${sets.length + 1}`);
        if (name && name.trim()) {
          setBuilderInstance.createEmptySet(name.trim());
          renderModalContent();
        }
      });

      container.querySelector('#btn-overview-balance-values')?.addEventListener('click', () => {
        setBuilderInstance.balanceExistingSets(allCards, 1);
        renderModalContent();
        showToast(`✓ Durchschnittswerte über alle ${sets.length} Sets wurden erfolgreich angeglichen!`);
      });

      container.querySelector('#btn-overview-separate-duplicates-all')?.addEventListener('click', () => {
        const count = setBuilderInstance.separateDuplicatesInAllSets();
        renderModalContent();
        showToast(`Duplikate in allen ${count} Sets wurden erfolgreich entzerrt!`);
      });

      container.querySelector('#btn-overview-export-whatnot')?.addEventListener('click', () => {
        const csvContent = setBuilderInstance.exportAllSetsToWhatnotCSV();
        if (!csvContent) return;
        const allSetCards = sets.flatMap((s) => s.cards || []);
        triggerTrackedCsvDownload({
          csvContent,
          fileName: `all_sets_whatnot_${Date.now()}.csv`,
          displayName: `Alle Sets (${sets.length} Sets · Whatnot)`,
          sourceType: 'Alle Sets Whatnot CSV',
          items: allSetCards,
        });
        showToast('Alle Sets als Whatnot CSV heruntergeladen & im Verlauf gespeichert.');
      });

      container.querySelector('#btn-overview-export-enriched')?.addEventListener('click', () => {
        const csvContent = setBuilderInstance.exportAllSetsToEnrichedCSV();
        if (!csvContent) return;
        const allSetCards = sets.flatMap((s) => s.cards || []);
        triggerTrackedCsvDownload({
          csvContent,
          fileName: `all_sets_overview_${Date.now()}.csv`,
          displayName: `Alle Sets (${sets.length} Sets · Übersicht)`,
          sourceType: 'Alle Sets Standard CSV',
          items: allSetCards,
        });
        showToast('Alle Sets als Standard CSV heruntergeladen & im Verlauf gespeichert.');
      });

      container.querySelector('#btn-overview-clear-all')?.addEventListener('click', () => {
        if (confirm('Wirklich ALLE Sets löschen und alle Karten wieder in den Pool freigeben?')) {
          setBuilderInstance.clearAllSets(allCards);
          renderModalContent();
        }
      });
    }

    // --- Tab 3: Set Detail & Drag & Drop Reordering ---
    function renderDetailTab(container, setId) {
      const set = setBuilderInstance.getSet(setId);
      if (!set) {
        container.innerHTML = `<div style="padding: 24px; color: #ef4444;">Set nicht gefunden.</div>`;
        return;
      }

      const stats = setBuilderInstance.calculateSetStats(set);

      container.innerHTML = `
        <div style="display: flex; flex-direction: column; gap: 16px;">
          <!-- Top Bar -->
          <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;">
            <div style="display: flex; align-items: center; gap: 10px;">
              <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-detail-back-overview" style="padding: 6px 12px; font-size: 0.8125rem;">
                ← Zurück zur Übersicht
              </button>
              <h4 style="font-size: 1.15rem; font-weight: 700; color: #fff; margin: 0;">
                📦 ${set.name}
              </h4>
            </div>

            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <div style="background: rgba(0,0,0,0.35); border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; padding: 4px 10px; font-size: 0.8rem; display: flex; gap: 10px;">
                <span>Karten: <strong style="color: #38bdf8;">${set.cards.length} / ${set.targetSize}</strong></span>
                <span>Gesamtwert: <strong style="color: #4ade80;">${stats.totalValue.toFixed(2)} €</strong></span>
                <span>Ø: <strong style="color: #facc15;">${stats.avgPrice.toFixed(2)} €</strong></span>
              </div>
            </div>
          </div>

          <!-- Quick Reorder Chips -->
          <div style="background: rgba(255,255,255,0.02); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 10px 14px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px;">
            <div style="font-size: 0.8rem; font-weight: 600; color: #a1a1aa; display: flex; align-items: center; gap: 6px;">
              <span>Schnell-Sortierung:</span>
            </div>
            <div style="display: flex; gap: 6px; flex-wrap: wrap;">
              <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-reorder-separate-duplicates" style="padding: 4px 10px; font-size: 0.78rem; border-color: rgba(56, 189, 248, 0.4); color: #38bdf8;" title="Verteilt Duplikate so, dass keine gleichen Karten direkt hintereinander liegen">
                🔀 Duplikate entzerren
              </button>
              <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-reorder-hits-end" style="padding: 4px 10px; font-size: 0.78rem; border-color: rgba(234, 179, 8, 0.4); color: #facc15;">
                🔀 Hits ans Ende (Pack Hype)
              </button>
              <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-reorder-interleave" style="padding: 4px 10px; font-size: 0.78rem;">
                🔀 Hits gleichmäßig verteilen
              </button>
              <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-reorder-csv-order" style="padding: 4px 10px; font-size: 0.78rem; color: #a1a1aa;">
                🔄 Original CSV-Reihenfolge
              </button>
              <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-detail-export-csv" style="padding: 4px 10px; font-size: 0.78rem;">
                📥 CSV Export
              </button>
              <button type="button" class="shadcn-btn shadcn-btn-primary" id="btn-detail-stream-overlay" style="padding: 4px 10px; font-size: 0.78rem;">
                📺 Streamen
              </button>
            </div>
          </div>

          <div style="font-size: 0.8rem; color: #94a3b8; display: flex; justify-content: space-between; align-items: center;">
            <span>Ziehe Karten per <strong>Drag & Drop</strong>, nutze die Pfeiltasten oder <strong>klicke auf die Positionsnummer (#)</strong>, um Plätze direkt zu tauschen.</span>
            <span style="color: #38bdf8; font-weight: 600;">Jede Karte behält ihre originale CSV-Nummer (#)</span>
          </div>

          <!-- Drag and Drop List Container -->
          <div class="set-dnd-list" id="set-dnd-list-container"></div>
        </div>
      `;

      container.querySelector('#btn-detail-back-overview').addEventListener('click', () => {
        currentModalTab = 'overview';
        renderModalContent();
      });

      container.querySelector('#btn-reorder-separate-duplicates')?.addEventListener('click', () => {
        setBuilderInstance.separateDuplicates(set.id);
        renderDndCardsList();
        showToast('Duplikate wurden entzerrt (keine gleichen Karten direkt hintereinander)!');
      });

      container.querySelector('#btn-reorder-hits-end').addEventListener('click', () => {
        setBuilderInstance.moveHitsToEnd(set.id, 5.0);
        renderDndCardsList();
        showToast('Hits wurden an das Ende des Sets verschoben!');
      });

      container.querySelector('#btn-reorder-interleave').addEventListener('click', () => {
        setBuilderInstance.interleaveHits(set.id, 5.0);
        renderDndCardsList();
        showToast('Hits wurden gleichmäßig über das Set verteilt!');
      });

      container.querySelector('#btn-reorder-csv-order').addEventListener('click', () => {
        setBuilderInstance.resetSetToOriginalOrder(set.id);
        renderDndCardsList();
        showToast('Set zurück auf originale CSV-Reihenfolge sortiert!');
      });

      container.querySelector('#btn-detail-export-csv').addEventListener('click', () => {
        const csvContent = setBuilderInstance.exportSetToWhatnotCSV(set);
        if (!csvContent) return;
        triggerTrackedCsvDownload({
          csvContent,
          fileName: `${set.name.replace(/[^A-Za-z0-9]/g, '_')}_whatnot.csv`,
          displayName: `${set.name} (Whatnot CSV)`,
          sourceType: 'Set Whatnot CSV',
          items: set.cards || [],
        });
        showToast(`"${set.name}" heruntergeladen & im CSV-Verlauf gespeichert.`);
      });

      container.querySelector('#btn-detail-stream-overlay').addEventListener('click', async (ev) => {
        if (set.cards.length === 0) return;
        const btn = ev.currentTarget;
        const origHtml = btn ? btn.innerHTML : '';
        if (btn) {
          btn.disabled = true;
          btn.textContent = 'Wird gesendet...';
        }
        try {
          activeStreamHistoryEntryId = lastExportedHistoryEntryId || null;
          await pushNewStreamQueue(set.cards, { index: 0 });
          closeModal();
          navigate('/stream-overlay');
        } finally {
          if (btn) {
            btn.disabled = false;
            btn.innerHTML = origHtml;
          }
        }
      });

      const dndListContainer = container.querySelector('#set-dnd-list-container');

      function renderDndCardsList() {
        dndListContainer.innerHTML = '';

        if (set.cards.length === 0) {
          dndListContainer.innerHTML = `
            <div style="padding: 32px; text-align: center; color: #71717a; border: 1px dashed rgba(255,255,255,0.1); border-radius: 8px;">
              Dieses Set ist leer. Füge Karten in der Haupttabelle über den Button "+ Set" hinzu.
            </div>
          `;
          return;
        }

        let draggedIndex = null;

        set.cards.forEach((card, index) => {
          const itemEl = document.createElement('div');
          itemEl.className = 'set-dnd-item';
          itemEl.setAttribute('draggable', 'true');
          itemEl.setAttribute('data-index', index);

          const origIdx = card.originalIndex !== undefined ? card.originalIndex : card.index || index + 1;
          const isHit = (card.lastPrice || 0) >= 5.0;
          const imgMarkup = card.imageUrl ? `<img src="${getProxiedImageUrl(card.imageUrl)}" style="width: 32px; height: 44px; object-fit: cover; border-radius: 4px; border: 1px solid rgba(255,255,255,0.2); cursor: pointer;" alt="Card" />` : '';

          itemEl.innerHTML = `
            <div class="set-drag-handle" title="Ziehen zum Neuanordnen">
              <svg style="width: 16px; height: 16px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 8h16M4 16h16" />
              </svg>
            </div>

            <div class="set-pos-badge-container" title="Klicke hier, um die Position zu ändern (tauscht die Plätze mit der Zielposition)">
              <span class="set-pos-prefix">#</span>
              <input type="number" class="set-pos-input" value="${index + 1}" min="1" max="${set.cards.length}" data-index="${index}" title="Position eingeben und Enter drücken zum Plätze-Tauschen" />
            </div>

            <span class="csv-index-badge" title="Ursprüngliche Nummer in der importierten CSV-Datei">
              CSV #${origIdx}
            </span>

            ${imgMarkup}

            <div style="flex: 1; min-width: 0;">
              <div style="display: flex; align-items: center; gap: 6px;">
                <span style="font-weight: 700; color: #fff; font-size: 0.875rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                  ${card.nameDe || card.detectedName || card.rawName}
                </span>
                ${card.detectedCode ? `<span style="font-size: 0.75rem; color: #a1a1aa; font-family: monospace;">(${card.detectedCode})</span>` : ''}
                ${isHit ? `<span class="hit-slot-badge">⚡ Hit</span>` : ''}
              </div>
              <div style="font-size: 0.75rem; color: #71717a; display: flex; gap: 8px;">
                <span>${card.setNameDe || card.rawSet || 'TCG'}</span>
                <span>•</span>
                <span>${card.rawCondition || 'NM'}</span>
                <span>•</span>
                <span>${card.rawLanguage || 'EN'}</span>
              </div>
            </div>

            <div style="text-align: right; margin-right: 8px;">
              <div style="font-size: 0.9375rem; font-weight: 700; color: #4ade80;">
                ${card.lastPrice !== null && card.lastPrice !== undefined ? card.lastPrice.toFixed(2) + ' €' : '-'}
              </div>
              ${card.tcgplayerPrice ? `<div style="font-size: 0.72rem; color: #60a5fa;">$${Number(card.tcgplayerPrice).toFixed(2)}</div>` : ''}
            </div>

            <div style="display: flex; align-items: center; gap: 4px;">
              <button type="button" class="btn-dnd-move-up" style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); color: #cbd5e1; border-radius: 4px; padding: 3px 6px; cursor: pointer; font-size: 0.75rem;" title="Nach oben">▲</button>
              <button type="button" class="btn-dnd-move-down" style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); color: #cbd5e1; border-radius: 4px; padding: 3px 6px; cursor: pointer; font-size: 0.75rem;" title="Nach unten">▼</button>
              <button type="button" class="btn-dnd-remove" style="background: rgba(239,68,68,0.1); border: 1px solid rgba(239,68,68,0.3); color: #f87171; border-radius: 4px; padding: 3px 6px; cursor: pointer; font-size: 0.75rem; margin-left: 4px;" title="Aus Set entfernen">✕</button>
            </div>
          `;

          const posContainer = itemEl.querySelector('.set-pos-badge-container');
          const posInput = itemEl.querySelector('.set-pos-input');

          const applySwap = (rawVal) => {
            const targetPos = parseInt(rawVal, 10);
            if (isNaN(targetPos) || targetPos < 1 || targetPos > set.cards.length) {
              showToast(`⚠️ Ungültige Position: Bitte eine Zahl zwischen 1 und ${set.cards.length} eingeben.`);
              if (posInput) posInput.value = index + 1;
              return;
            }
            if (targetPos === index + 1) {
              if (posInput) posInput.value = index + 1;
              return;
            }
            const targetIndex = targetPos - 1;
            const success = setBuilderInstance.swapCards(set.id, index, targetIndex);
            if (success) {
              renderDndCardsList();
              showToast(`🔄 Plätze getauscht: #${index + 1} ⇄ #${targetPos}`);
            }
          };

          if (posInput) {
            posInput.addEventListener('mousedown', (e) => {
              e.stopPropagation();
            });
            posInput.addEventListener('click', (e) => {
              e.stopPropagation();
              posInput.select();
            });
            posInput.addEventListener('keydown', (e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                posInput.blur();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                posInput.value = index + 1;
                posInput.blur();
              }
            });
            posInput.addEventListener('blur', () => {
              if (posInput.value && parseInt(posInput.value, 10) !== index + 1) {
                applySwap(posInput.value);
              } else {
                posInput.value = index + 1;
              }
            });
            posInput.addEventListener('dragstart', (e) => {
              e.preventDefault();
              e.stopPropagation();
            });
          }

          if (posContainer && posInput) {
            posContainer.addEventListener('click', (e) => {
              e.stopPropagation();
              posInput.focus();
              posInput.select();
            });
            posContainer.addEventListener('mousedown', (e) => {
              e.stopPropagation();
            });
          }

          if (imgMarkup) {
            itemEl.querySelector('img')?.addEventListener('click', (e) => {
              e.stopPropagation();
              showLightbox(card.imageUrl);
            });
          }

          itemEl.querySelector('.btn-dnd-move-up').addEventListener('click', (e) => {
            e.stopPropagation();
            if (index > 0) {
              setBuilderInstance.reorderCard(set.id, index, index - 1);
              renderDndCardsList();
            }
          });

          itemEl.querySelector('.btn-dnd-move-down').addEventListener('click', (e) => {
            e.stopPropagation();
            if (index < set.cards.length - 1) {
              setBuilderInstance.reorderCard(set.id, index, index + 1);
              renderDndCardsList();
            }
          });

          itemEl.querySelector('.btn-dnd-remove').addEventListener('click', (e) => {
            e.stopPropagation();
            setBuilderInstance.removeCardFromSet(card);
            renderDndCardsList();
            showToast(`Karte #${origIdx} aus Set '${set.name}' entfernt.`);
          });

          // Drag & Drop event bindings
          itemEl.addEventListener('dragstart', (e) => {
            draggedIndex = index;
            itemEl.classList.add('is-dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(index));
          });

          itemEl.addEventListener('dragend', () => {
            itemEl.classList.remove('is-dragging');
            dndListContainer.querySelectorAll('.set-dnd-item').forEach(el => {
              el.classList.remove('drag-target-top', 'drag-target-bottom');
            });
          });

          itemEl.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const rect = itemEl.getBoundingClientRect();
            const offset = e.clientY - rect.top;
            if (offset < rect.height / 2) {
              itemEl.classList.add('drag-target-top');
              itemEl.classList.remove('drag-target-bottom');
            } else {
              itemEl.classList.add('drag-target-bottom');
              itemEl.classList.remove('drag-target-top');
            }
          });

          itemEl.addEventListener('dragleave', () => {
            itemEl.classList.remove('drag-target-top', 'drag-target-bottom');
          });

          itemEl.addEventListener('drop', (e) => {
            e.preventDefault();
            itemEl.classList.remove('drag-target-top', 'drag-target-bottom');
            if (draggedIndex === null || draggedIndex === index) return;

            const rect = itemEl.getBoundingClientRect();
            const offset = e.clientY - rect.top;
            let targetIdx = index;
            if (offset > rect.height / 2 && draggedIndex < index) {
              targetIdx = index;
            } else if (offset > rect.height / 2 && draggedIndex > index) {
              targetIdx = index + 1;
            }

            setBuilderInstance.reorderCard(set.id, draggedIndex, targetIdx);
            draggedIndex = null;
            renderDndCardsList();
          });

          dndListContainer.appendChild(itemEl);
        });
      }

      renderDndCardsList();
    }

    renderModalContent();
  }
}

// Authoritative Cloud DB + Realtime Sync for Cross-Device Stream Overlay (Mac <-> iPad / other devices)
let streamChannel = null;
let streamSyncPollInterval = null;
let streamSyncWriteChain = Promise.resolve();
let streamSyncWriteSeq = 0;
let streamSyncInFlightCount = 0;
let hasUnsyncedLocalStreamWrite = false;
let streamPullInFlight = null;

function stopStreamSyncPolling() {
  if (streamSyncPollInterval) {
    clearInterval(streamSyncPollInterval);
    streamSyncPollInterval = null;
  }
  if (streamChannel) {
    try { supabase.removeChannel(streamChannel); } catch (e) {}
    streamChannel = null;
  }
}

function resetStreamQueueState() {
  stopStreamSyncPolling();
  activeStreamQueue = [];
  activeStreamIndex = 0;
  activeStreamUpdatedAt = 0;
  activeStreamRevisionId = null;
  activeStreamCloudCreatedAt = null;
  hasUnsyncedLocalStreamWrite = false;
  lastUploadedCsvMeta = null;
  activeBulkHistoryEntryId = null;
  lastExportedHistoryEntryId = null;
  activeStreamHistoryEntryId = null;
  if (csvHistoryCardsSyncTimer) {
    clearTimeout(csvHistoryCardsSyncTimer);
    csvHistoryCardsSyncTimer = null;
  }
  clearCsvHistoryMemory();
  clearCardRatingsMemory();
  clearCardTypesMemory();
  if (streamOverlayInstance) {
    streamOverlayInstance.destroy();
    streamOverlayInstance = null;
  }
}

function sanitizeStreamQueueItem(item) {
  if (!item || typeof item !== 'object') return item;
  const safeImg = (val) => {
    if (!val || typeof val !== 'string') return null;
    // Never ship giant inline base64 data URIs inside the cross-device JSON payload
    if (val.startsWith('data:') && val.length > 32000) return null;
    return val;
  };
  const compactWhatnot = item.whatnot ? {
    titel: item.whatnot.titel || '',
    beschreibung: item.whatnot.beschreibung || '',
    unterkategorie: item.whatnot.unterkategorie || '',
    zustand: item.whatnot.zustand || '',
    preis: item.whatnot.preis ?? '',
    stueckpreis: item.whatnot.stueckpreis ?? '',
    artikelnummer: item.whatnot.artikelnummer || ''
  } : undefined;

  const compactCardDetails = item.cardDetails ? {
    cardmarket_url: item.cardDetails.cardmarket_url || null,
    image_url: safeImg(item.cardDetails.image_url),
    set_name: item.cardDetails.set_name || null,
    expansion: item.cardDetails.expansion || null,
    name_de: item.cardDetails.name_de || null,
    name: item.cardDetails.name || null
  } : null;

  return {
    id: item.id,
    index: item.index,
    originalIndex: item.originalIndex,
    rawCode: item.rawCode || '',
    rawName: item.rawName || '',
    rawSet: item.rawSet || '',
    nameDe: item.nameDe || '',
    setNameDe: item.setNameDe || '',
    nameEn: item.nameEn || '',
    variant: item.variant || null,
    setCardCode: item.setCardCode || null,
    fullVariantSlug: item.fullVariantSlug || null,
    rawFile: item.rawFile || '',
    rawCondition: item.rawCondition || 'NM',
    rawLanguage: item.rawLanguage || 'EN',
    rawLocation: item.rawLocation || 'DE',
    rawPrice: item.rawPrice ?? null,
    buyInPrice: item.buyInPrice ?? null,
    buyInSource: item.buyInSource || null,
    quantity: item.quantity ?? 1,
    tcg: item.tcg || 'Pokemon',
    detectedTcg: item.detectedTcg || item.tcg || 'Pokemon',
    tags: sanitizeCardTagsList(
      Array.isArray(item.tags) && item.tags.length > 0 ? item.tags : getEffectiveCardTags(item),
      { game: item.tcg || item.detectedTcg || '' }
    ),
    tagSource: item.tagSource || null,
    detectedCode: item.detectedCode || null,
    detectedName: item.detectedName || '',
    status: item.status || 'matched',
    lastPrice: item.lastPrice ?? null,
    isManualPrice: Boolean(item.isManualPrice),
    lastCheckDate: item.lastCheckDate || null,
    lastCheckRelative: item.lastCheckRelative || null,
    filterInfo: item.filterInfo || null,
    imageUrl: safeImg(item.imageUrl),
    tcgplayerPrice: item.tcgplayerPrice ?? null,
    tcgplayerMarketPrice: item.tcgplayerMarketPrice ?? null,
    tcgplayerLowPrice: item.tcgplayerLowPrice ?? null,
    tcgplayerUrl: item.tcgplayerUrl || null,
    isSold: Boolean(item.isSold),
    soldPrice: item.soldPrice ?? null,
    soldAt: item.soldAt || null,
    note: typeof item.note === 'string' ? item.note.slice(0, 500) : '',
    cardDetails: compactCardDetails,
    ...(compactWhatnot ? { whatnot: compactWhatnot } : {})
  };
}

async function getStreamSyncAuthTokens() {
  const tokens = [];
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Prefer live Supabase client session JWT (auto-refreshed)
  try {
    const sessionPromise = supabase.auth.getSession();
    const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve({ data: { session: null } }), 1500));
    const { data: { session } } = await Promise.race([sessionPromise, timeoutPromise]);
    if (session?.access_token) {
      const exp = decodeJWT(session.access_token)?.exp || session.expires_at;
      if (!exp || exp > nowSec + 15) {
        tokens.push(session.access_token);
      }
    }
  } catch (e) {}

  // 2. Fallback to stored OAuth JWT if still valid
  if (tokens.length === 0) {
    try {
      const raw = localStorage.getItem('tcg_user_session') || localStorage.getItem('sb-api-supabase-auth-token');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.access_token) {
          const exp = decodeJWT(parsed.access_token)?.exp;
          if (!exp || exp > nowSec + 15) {
            tokens.push(parsed.access_token);
          }
        }
      }
    } catch (e) {}
  }

  // 3. Always include ANON key as fallback (matches fetchMarkedCards / manual-prices pattern)
  if (!tokens.includes(SUPABASE_ANON_KEY)) {
    tokens.push(SUPABASE_ANON_KEY);
  }
  return tokens;
}

async function streamRestFetch(url, options = {}) {
  const tokens = await getStreamSyncAuthTokens();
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
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${token}`,
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          ...(options.headers || {})
        },
        ...(options.body !== undefined ? { body: options.body } : {})
      });
      clearTimeout(timeoutId);
      lastResp = resp;
      if (resp.ok) return resp;
      // Retry with fallback token only on auth rejection (401/403)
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

function initStreamRealtimeSync() {
  if (!currentUser?.id) return;

  if (streamChannel) {
    try { supabase.removeChannel(streamChannel); } catch (e) {}
    streamChannel = null;
  }

  try {
    streamChannel = supabase.channel(`stream_overlay_${currentUser.id}`);

    streamChannel
      .on('broadcast', { event: 'queue_ping' }, (msg) => {
        const meta = msg?.payload;
        if (!meta || meta.clientId === STREAM_CLIENT_ID) return;
        if (meta.revisionId && meta.revisionId === activeStreamRevisionId) return;
        pullLatestStreamQueueFromCloud({ metaOnly: false });
      })
      .on('broadcast', { event: 'queue_update' }, (msg) => {
        const data = msg?.payload;
        if (!data || data.clientId === STREAM_CLIENT_ID) return;
        if (!Array.isArray(data.queue) || data.queue.length === 0) return;

        const incomingTs = Number(data.timestamp) || 0;
        const incomingRev = data.revisionId || null;
        if (incomingRev && incomingRev === activeStreamRevisionId) return;
        if (incomingTs > 0 && activeStreamUpdatedAt > 0 && incomingTs < activeStreamUpdatedAt) return;

        applyIncomingStreamQueue({
          queue: data.queue,
          index: Number.isFinite(data.index) ? data.index : 0,
          timestamp: incomingTs || Date.now(),
          revisionId: incomingRev,
          createdAt: data.createdAt || null
        });
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          console.log('[Stream Realtime] Subscribed to stream_overlay channel');
        }
      });
  } catch (e) {
    console.warn('[Stream Realtime] Channel setup warning:', e);
  }
}

function broadcastStreamQueue(queue, currentIndex = 0, meta = {}) {
  if (!streamChannel || !currentUser?.id) return;
  try {
    const pingPayload = {
      clientId: STREAM_CLIENT_ID,
      timestamp: meta.timestamp || activeStreamUpdatedAt || Date.now(),
      revisionId: meta.revisionId || activeStreamRevisionId,
      createdAt: meta.createdAt || activeStreamCloudCreatedAt || null,
      count: Array.isArray(queue) ? queue.length : 0
    };

    // Always send tiny ping first (never hits WebSocket payload limits)
    streamChannel.send({
      type: 'broadcast',
      event: 'queue_ping',
      payload: pingPayload
    });

    // Also broadcast inline payload if compact enough for WebSocket frame limits (< 80 KB)
    const serialized = JSON.stringify({
      ...pingPayload,
      queue,
      index: currentIndex
    });
    if (serialized.length < 80000) {
      streamChannel.send({
        type: 'broadcast',
        event: 'queue_update',
        payload: {
          ...pingPayload,
          queue,
          index: currentIndex
        }
      });
    }
  } catch (e) {}
}

function applyIncomingStreamQueue(synced) {
  if (!synced || !Array.isArray(synced.queue)) return;

  activeStreamQueue = synced.queue;
  activeStreamIndex = Number.isFinite(synced.index) ? synced.index : 0;
  activeStreamUpdatedAt = Number.isFinite(synced.timestamp) && synced.timestamp > 0 ? synced.timestamp : Date.now();
  activeStreamRevisionId = synced.revisionId || activeStreamRevisionId;
  if (synced.createdAt) {
    activeStreamCloudCreatedAt = synced.createdAt;
  }
  hasUnsyncedLocalStreamWrite = false;

  saveCachedStreamQueue(currentUser?.id);

  if (streamOverlayInstance) {
    // silent: true is CRITICAL so loading remote/cached data NEVER writes back to Supabase!
    streamOverlayInstance.loadQueue(activeStreamQueue, {
      index: activeStreamIndex,
      silent: true
    });
    streamOverlayInstance.setSyncStatus('synced', 'Synced');
  }
}

async function syncStreamQueueToSupabase(queue, currentIndex = 0) {
  if (!currentUser?.id) return { ok: false, error: 'Not logged in' };

  const sanitizedQueue = Array.isArray(queue) ? queue.map(sanitizeStreamQueueItem) : [];
  const safeIndex = Math.max(0, Math.min(Number.isFinite(currentIndex) ? currentIndex : 0, sanitizedQueue.length));
  const nowTs = Math.max(Date.now(), activeStreamUpdatedAt + 1);
  const revisionId = `${nowTs}_${Math.random().toString(36).slice(2, 8)}`;
  const createdAtIso = new Date(nowTs).toISOString();

  // Immediately update local authoritative state & per-user localStorage
  activeStreamQueue = sanitizedQueue;
  activeStreamIndex = safeIndex;
  activeStreamUpdatedAt = nowTs;
  activeStreamRevisionId = revisionId;
  hasUnsyncedLocalStreamWrite = true;
  saveCachedStreamQueue(currentUser.id);

  const mySeq = ++streamSyncWriteSeq;
  streamSyncInFlightCount++;
  streamOverlayInstance?.setSyncStatus('syncing', 'Sync...');

  const userIdSnapshot = currentUser.id;
  const payloadObj = {
    queue: sanitizedQueue,
    index: safeIndex,
    timestamp: nowTs,
    revisionId,
    clientId: STREAM_CLIENT_ID
  };
  const payloadStr = JSON.stringify(payloadObj);

  const runSerializedWrite = async () => {
    try {
      // Skip obsolete intermediate writes if a newer local change was already queued
      if (mySeq < streamSyncWriteSeq) {
        return { ok: true, skipped: true };
      }

      const encUserId = encodeURIComponent(userIdSnapshot);
      const encQueueId = encodeURIComponent('__STREAM_QUEUE__');
      const baseUrl = `${SUPABASE_URL}/rest/v1/marked_cards`;

      // 1. Check existing __STREAM_QUEUE__ rows for this user
      const checkResp = await streamRestFetch(
        `${baseUrl}?select=id&user_id=eq.${encUserId}&card_id=eq.${encQueueId}&order=created_at.desc`
      );
      if (!checkResp || !checkResp.ok) {
        const errText = checkResp ? await checkResp.text().catch(() => '') : 'No response';
        throw new Error(`Stream sync lookup failed (${checkResp?.status || 'net'}): ${errText}`);
      }
      const existingRows = await checkResp.json();

      if (sanitizedQueue.length === 0) {
        if (Array.isArray(existingRows) && existingRows.length > 0) {
          const delResp = await streamRestFetch(
            `${baseUrl}?user_id=eq.${encUserId}&card_id=eq.${encQueueId}`,
            { method: 'DELETE' }
          );
          if (!delResp || !delResp.ok) {
            throw new Error(`Stream queue delete failed (${delResp?.status || 'net'})`);
          }
        }
      } else if (Array.isArray(existingRows) && existingRows.length > 0 && existingRows[0]?.id !== undefined) {
        // 2a. Atomic in-place PATCH on the newest row (zero empty-row window for other devices!)
        const primaryId = existingRows[0].id;
        const patchResp = await streamRestFetch(
          `${baseUrl}?id=eq.${encodeURIComponent(primaryId)}`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'Prefer': 'return=minimal'
            },
            body: JSON.stringify({
              tcg: 'StreamQueue',
              comment: payloadStr,
              created_at: createdAtIso
            })
          }
        );
        if (!patchResp || !patchResp.ok) {
          const errText = patchResp ? await patchResp.text().catch(() => '') : 'No response';
          throw new Error(`Stream queue update failed (${patchResp?.status || 'net'}): ${errText}`);
        }

        // Clean up any duplicate rows if they existed from older versions
        if (existingRows.length > 1) {
          const dupIds = existingRows.slice(1).map((r) => r.id).filter((id) => id !== undefined && id !== null);
          if (dupIds.length > 0) {
            await streamRestFetch(
              `${baseUrl}?id=in.(${dupIds.map((id) => encodeURIComponent(id)).join(',')})`,
              { method: 'DELETE' }
            ).catch(() => {});
          }
        }
      } else {
        // 2b. No row yet -> INSERT new row
        const insertResp = await streamRestFetch(baseUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Prefer': 'return=minimal'
          },
          body: JSON.stringify([{
            user_id: userIdSnapshot,
            card_id: '__STREAM_QUEUE__',
            tcg: 'StreamQueue',
            comment: payloadStr,
            created_at: createdAtIso
          }])
        });
        if (!insertResp || !insertResp.ok) {
          const errText = insertResp ? await insertResp.text().catch(() => '') : 'No response';
          throw new Error(`Stream queue insert failed (${insertResp?.status || 'net'}): ${errText}`);
        }
      }

      // Mark cloud revision synced ONLY if this is still the latest write
      if (mySeq === streamSyncWriteSeq) {
        activeStreamCloudCreatedAt = createdAtIso;
        hasUnsyncedLocalStreamWrite = false;
        saveCachedStreamQueue(userIdSnapshot);
        streamOverlayInstance?.setSyncStatus('synced', 'Synced');
      }

      // Broadcast realtime notification AFTER DB persistence succeeded so remote pull always sees fresh data
      broadcastStreamQueue(sanitizedQueue, safeIndex, {
        timestamp: nowTs,
        revisionId,
        createdAt: createdAtIso
      });

      return { ok: true, timestamp: nowTs, revisionId, createdAt: createdAtIso };
    } catch (e) {
      console.error('[Stream Sync] Failed to persist stream queue to Supabase:', e);
      if (mySeq === streamSyncWriteSeq) {
        streamOverlayInstance?.setSyncStatus('error', 'Retry Sync');
      }
      return { ok: false, error: e?.message || String(e) };
    } finally {
      streamSyncInFlightCount = Math.max(0, streamSyncInFlightCount - 1);
    }
  };

  const resultPromise = streamSyncWriteChain.then(runSerializedWrite, runSerializedWrite);
  streamSyncWriteChain = resultPromise.then(() => {}, () => {});
  return resultPromise;
}

async function pushNewStreamQueue(items, options = {}) {
  const { index = 0, silentToast = false } = options || {};
  const list = Array.isArray(items) ? [...items] : [];
  if (list.length === 0) return { ok: false, error: 'Empty queue' };

  if (!currentUser?.id) {
    activeStreamQueue = list.map(sanitizeStreamQueueItem);
    activeStreamIndex = index;
    activeStreamUpdatedAt = Date.now();
    return { ok: false, error: 'Not logged in' };
  }

  const res = await syncStreamQueueToSupabase(list, index);
  if (!silentToast) {
    if (res?.ok) {
      showToast(`${list.length} Karten erfolgreich an Stream Overlay synchronisiert!`);
    } else {
      showToast('Lokal geladen – Cloud-Sync fehlgeschlagen, bitte im Overlay erneut synchronisieren.', 'error');
    }
  }
  return res;
}

async function fetchStreamQueueFromSupabase({ metaOnly = false } = {}) {
  if (!currentUser?.id) return null;
  try {
    const encUserId = encodeURIComponent(currentUser.id);
    const encQueueId = encodeURIComponent('__STREAM_QUEUE__');
    const selectCols = metaOnly ? 'id,created_at' : 'id,comment,created_at';
    const url = `${SUPABASE_URL}/rest/v1/marked_cards?select=${selectCols}&user_id=eq.${encUserId}&card_id=eq.${encQueueId}&order=created_at.desc&limit=1`;

    const resp = await streamRestFetch(url);
    if (!resp || !resp.ok) return null;

    const data = await resp.json();
    if (!Array.isArray(data) || data.length === 0) {
      return { empty: true };
    }

    const row = data[0];
    if (metaOnly) {
      return {
        metaOnly: true,
        id: row.id,
        createdAt: row.created_at || null
      };
    }

    if (row.comment) {
      try {
        const parsed = JSON.parse(row.comment);
        if (parsed && Array.isArray(parsed.queue) && parsed.queue.length > 0) {
          const fallbackTs = row.created_at ? Date.parse(row.created_at) : 0;
          return {
            queue: parsed.queue,
            index: Number.isFinite(parsed.index) ? parsed.index : 0,
            timestamp: Number.isFinite(parsed.timestamp) && parsed.timestamp > 0 ? parsed.timestamp : (fallbackTs || Date.now()),
            revisionId: parsed.revisionId || null,
            createdAt: row.created_at || null
          };
        }
      } catch (err) {
        console.warn('[Stream Sync] Failed to parse cloud queue JSON:', err);
      }
    }
    return { empty: true };
  } catch (e) {
    console.warn('[Stream Sync] Error fetching cross-device stream queue:', e);
    return null;
  }
}

async function pullLatestStreamQueueFromCloud({ metaOnly = false, force = false } = {}) {
  if (!currentUser?.id) return false;
  if (!force && streamSyncInFlightCount > 0) return false;
  if (streamPullInFlight) return streamPullInFlight;

  streamPullInFlight = (async () => {
    try {
      if (force) {
        streamOverlayInstance?.setSyncStatus('syncing', 'Sync...');
      }

      // Lightweight metadata check for background polling (~80 bytes)
      if (metaOnly && !force && activeStreamCloudCreatedAt) {
        const meta = await fetchStreamQueueFromSupabase({ metaOnly: true });
        if (!meta || meta.empty) return false;
        if (meta.createdAt && meta.createdAt === activeStreamCloudCreatedAt) {
          return false;
        }
      }

      const synced = await fetchStreamQueueFromSupabase({ metaOnly: false });
      if (!synced) {
        if (force) {
          streamOverlayInstance?.setSyncStatus('error', 'Retry Sync');
          showToast('Cloud-Sync fehlgeschlagen. Bitte Verbindung prüfen.', 'error');
        }
        return false;
      }

      if (synced.empty || !synced.queue || synced.queue.length === 0) {
        if (force) {
          streamOverlayInstance?.setSyncStatus('synced', 'Synced');
          showToast('Keine neuere Stream-Queue in der Cloud gefunden.');
        }
        return false;
      }

      // If this device has an unsaved local edit pending and this isn't a manual force pull,
      // only accept remote if its timestamp is strictly newer; otherwise retry pushing our local edit.
      if (hasUnsyncedLocalStreamWrite && !force) {
        if (synced.timestamp <= activeStreamUpdatedAt) {
          await syncStreamQueueToSupabase(activeStreamQueue, activeStreamIndex);
          return false;
        }
      }

      const isDifferentRevision = synced.revisionId
        ? synced.revisionId !== activeStreamRevisionId
        : (synced.createdAt !== activeStreamCloudCreatedAt || synced.timestamp !== activeStreamUpdatedAt);

      if (force || activeStreamQueue.length === 0 || isDifferentRevision) {
        applyIncomingStreamQueue(synced);
        if (force) {
          showToast(`Neueste CSV aus der Cloud geladen (${synced.queue.length} Karten).`);
        }
        return true;
      }

      // Already up to date
      if (synced.createdAt && !activeStreamCloudCreatedAt) {
        activeStreamCloudCreatedAt = synced.createdAt;
        saveCachedStreamQueue(currentUser.id);
      }
      streamOverlayInstance?.setSyncStatus('synced', 'Synced');
      return false;
    } finally {
      streamPullInFlight = null;
    }
  })();

  return streamPullInFlight;
}

function startStreamSyncPolling() {
  if (streamSyncPollInterval) {
    clearInterval(streamSyncPollInterval);
    streamSyncPollInterval = null;
  }
  streamSyncPollInterval = setInterval(() => {
    if (activeDashboardTab !== 'stream-overlay' || currentView !== 'dashboard') {
      stopStreamSyncPolling();
      return;
    }
    if (document.visibilityState === 'hidden' || !currentUser?.id) return;
    pullLatestStreamQueueFromCloud({ metaOnly: true });
  }, 5000);
}

function escapeHtmlText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatGermanDateTime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatGermanDateOnly(yyyyMmDd) {
  if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return '';
  const [y, m, d] = yyyyMmDd.split('-');
  return `${d}.${m}.${y}`;
}

function getProxiedImageSrc(url) {
  if (!url || typeof url !== 'string') return null;
  if (url.includes('cardmarket.com')) {
    const origin = window.location?.protocol?.startsWith('http') ? window.location.origin : '';
    return `${origin}/api/image-proxy?url=${encodeURIComponent(url)}`;
  }
  if (url.includes('api-supabase.rohdedigital.de')) {
    const origin = window.location?.protocol?.startsWith('http') ? window.location.origin : '';
    return `${origin}/supabase-proxy${url.replace('https://api-supabase.rohdedigital.de', '')}`;
  }
  return url;
}

function buildRatingCardmarketUrl(entry) {
  if (
    entry?.cardmarketUrl &&
    !String(entry.cardmarketUrl).includes('/Manual/')
  ) {
    if (String(entry.cardmarketUrl).startsWith('http')) return entry.cardmarketUrl;
    const p = String(entry.cardmarketUrl).startsWith('/')
      ? entry.cardmarketUrl
      : `/${entry.cardmarketUrl}`;
    return `https://www.cardmarket.com${p}`;
  }
  const tcg = String(entry?.tcg || 'Pokemon').toLowerCase();
  const gameSlug =
    tcg.includes('one') ? 'OnePiece'
    : tcg.includes('yugi') ? 'YuGiOh'
    : tcg.includes('lorcana') ? 'Lorcana'
    : tcg.includes('dragon') ? 'DragonBall'
    : tcg.includes('magic') || tcg === 'mtg' ? 'Magic'
    : 'Pokemon';
  const query =
    (entry?.setCode && entry?.cardNumber
      ? `${entry.setCode}${entry.cardNumber}`
      : entry?.cardCode || entry?.nameEn || entry?.nameDe || 'Karte');
  const url = new URL(`https://www.cardmarket.com/de/${gameSlug}/Products/Search`);
  url.searchParams.set('searchString', query);
  return url.toString();
}

function isCsvHistoryInputFocused(container) {
  if (document.querySelector('dialog.csv-detail-dialog[open], dialog.csv-detail-img-dialog[open]')) {
    return true;
  }
  if (!container) return false;
  const active = document.activeElement;
  return Boolean(
    active &&
      container.contains(active) &&
      active.matches('.csv-date-input, [data-rename-input], #csv-history-search-input')
  );
}

function renderCsvPriceSourceBadge(source) {
  if (source === 'manual') {
    return '<span class="csv-price-source-pill is-manual">Manuell</span>';
  }
  if (source === 'cm') {
    return '<span class="csv-price-source-pill is-cm">Cardmarket</span>';
  }
  if (source === 'csv') {
    return '<span class="csv-price-source-pill is-csv">CSV</span>';
  }
  return '';
}

function getCsvEntryDateBadgeText(entry) {
  if (!entry) return '—';
  if (entry.customDate) {
    const formatted = formatGermanDateOnly(entry.customDate);
    if (formatted) return formatted;
  }
  return formatGermanDateTime(entry.downloadedAt || entry.uploadedAt || entry.createdAt);
}

function formatCsvHistoryDeltaBadge(currentPrice, olderPrice) {
  if (
    currentPrice === null ||
    currentPrice === undefined ||
    olderPrice === null ||
    olderPrice === undefined
  ) {
    return '';
  }
  const diff = Math.round((Number(currentPrice) - Number(olderPrice)) * 100) / 100;
  if (!Number.isFinite(diff)) return '';
  if (Math.abs(diff) < 0.005) {
    return '<span class="csv-delta-pill is-flat">±0,00 €</span>';
  }
  const sign = diff > 0 ? '+' : '−';
  const cls = diff > 0 ? 'is-up' : 'is-down';
  return `<span class="csv-delta-pill ${cls}">${sign}${Math.abs(diff).toFixed(2).replace('.', ',')} €</span>`;
}

function attachDialogLightDismissFallback(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e);
  });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e)) {
      dialog.close();
    }
    pressedOutside = false;
  });
}

function openCsvDetailImageLightbox(imgSrc, title = 'Kartenbild') {
  if (!imgSrc) return;
  document.querySelectorAll('dialog.csv-detail-img-dialog').forEach((el) => {
    try { el.close(); } catch {}
    el.remove();
  });

  const imgDialog = document.createElement('dialog');
  imgDialog.className = 'csv-detail-img-dialog';
  imgDialog.setAttribute('closedby', 'any');
  imgDialog.setAttribute('aria-label', title);

  const safeSrc = getProxiedImageSrc(imgSrc) || imgSrc;
  imgDialog.innerHTML = `
    <div class="csv-detail-img-shell">
      <button type="button" class="csv-detail-img-close" aria-label="Bildansicht schließen">✕</button>
      <img src="${escapeHtmlText(safeSrc)}" alt="${escapeHtmlText(title)}" class="csv-detail-img-full" />
      <p class="csv-detail-img-caption">${escapeHtmlText(title)}</p>
    </div>
  `;

  document.body.appendChild(imgDialog);
  attachDialogLightDismissFallback(imgDialog);

  imgDialog.querySelector('.csv-detail-img-close')?.addEventListener('click', () => imgDialog.close());
  imgDialog.querySelector('.csv-detail-img-full')?.addEventListener('click', () => imgDialog.close());
  imgDialog.addEventListener('close', () => {
    imgDialog.returnValue = '';
    imgDialog.remove();
  });

  imgDialog.showModal();
}

function toRatingCardFromSnapshot(card) {
  if (!card || typeof card !== 'object') return null;
  return {
    id: normalizeCardHistoryKey(card) || card.code || card.name,
    nameDe: card.name || 'Karte',
    nameEn: card.nameEn || card.name || '',
    rawName: card.name || '',
    detectedName: card.nameEn || card.name || '',
    detectedCode: card.code || '',
    rawCode: card.code || '',
    setNameDe: card.set || '',
    rawSet: card.set || '',
    tcg: card.tcg || 'Pokemon',
    rawLanguage: card.language || 'EN',
    rawCondition: card.condition || 'NM',
    imageUrl: card.imageUrl || null,
    cardmarketUrl: card.cmUrl || null,
    lastPrice: card.cmPrice ?? card.price ?? null,
  };
}

function renderCsvInlineVoteGroupHtml(card, rowAttrName, rowAttrValue) {
  const ratingCard = toRatingCardFromSnapshot(card);
  const currentVote = ratingCard ? getCardVote(ratingCard) : null;
  const cardLabel = escapeHtmlText(card?.name || 'Karte');
  return `
    <div class="csv-vote-group" role="group" aria-label="Bewertung für ${cardLabel}">
      <button
        type="button"
        class="csv-vote-btn is-up ${currentVote === 'up' ? 'is-active' : ''}"
        data-csv-vote="up"
        ${rowAttrName}="${escapeHtmlText(rowAttrValue)}"
        aria-pressed="${currentVote === 'up' ? 'true' : 'false'}"
        title="Gut bewerten (Upvote &amp; Kenzo Sync)"
        aria-label="Gut für ${cardLabel}"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="${currentVote === 'up' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M7 10v12" />
          <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
        </svg>
        <span>Gut</span>
      </button>
      <button
        type="button"
        class="csv-vote-btn is-down ${currentVote === 'down' ? 'is-active' : ''}"
        data-csv-vote="down"
        ${rowAttrName}="${escapeHtmlText(rowAttrValue)}"
        aria-pressed="${currentVote === 'down' ? 'true' : 'false'}"
        title="Schlecht bewerten (Downvote &amp; Kenzo Sync)"
        aria-label="Schlecht für ${cardLabel}"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="${currentVote === 'down' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M17 14V2" />
          <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
        </svg>
        <span>Schlecht</span>
      </button>
    </div>
  `;
}

/**
 * Opens the native <dialog> detail view for a CSV history entry (triggered by double-click or button).
 * Displays every card with Sold Price, Needed Price placeholder, Cardmarket Price, inline Gut/Schlecht voting,
 * and cross-CSV card price history.
 */
function openCsvHistoryDetailModal(entryId, options = {}) {
  const allEntries = getCsvHistoryEntries();
  let currentEntry = allEntries.find((item) => item.id === entryId);
  if (!currentEntry) {
    showToast('CSV-Eintrag nicht gefunden.', 'error');
    return;
  }

  if (currentUser?.id && getAllCardRatings().length === 0) {
    loadLocalCardRatings(currentUser.id);
  }
  if (currentUser?.id && getCardTypes().length === 0) {
    loadLocalCardTypes(currentUser.id);
  }

  document.querySelectorAll('dialog.csv-detail-dialog').forEach((el) => {
    try { el.close(); } catch {}
    el.remove();
  });

  const allCards = getCardsForCsvHistoryEntry(currentEntry).map((c) => ({ ...c }));
  const cardTypes = getCardTypes();
  const whatnotSettings = loadWhatnotSettings();
  const highlightCardKey = options?.highlightCardKey || '';

  // Pre-compute cross-CSV history lookup per unique card key in this CSV
  const historyByCardKey = new Map();
  for (const card of allCards) {
    const key = normalizeCardHistoryKey(card);
    if (key && !historyByCardKey.has(key)) {
      historyByCardKey.set(key, getCardHistoryAcrossEntries(card, allEntries));
    }
  }

  // Static price summary metrics
  const totalCards = allCards.length;
  const totalUnits = allCards.reduce((sum, c) => sum + (Number(c.quantity) || 1), 0);
  const pricedCards = allCards.filter((c) => (c.cmPrice ?? c.price) !== null && (c.cmPrice ?? c.price) !== undefined);
  const manualCards = allCards.filter((c) => c.priceSource === 'manual' && (c.cmPrice ?? c.price) !== null);
  const soldCards = allCards.filter((c) => c.soldPrice !== null && c.soldPrice !== undefined);

  const totalCmValue = pricedCards.reduce((sum, c) => sum + Number(c.cmPrice ?? c.price) * (Number(c.quantity) || 1), 0);
  const totalSoldValue = soldCards.reduce((sum, c) => sum + Number(c.soldPrice) * (Number(c.quantity) || 1), 0);
  const avgSoldPrice = soldCards.length > 0 ? totalSoldValue / soldCards.length : null;
  const avgCmPrice = pricedCards.length > 0 ? totalCmValue / pricedCards.reduce((s, c) => s + (Number(c.quantity) || 1), 0) : null;

  const isStream = currentEntry.actionType === 'stream';
  const isDownload = currentEntry.actionType === 'download';
  const typePillClass = isStream ? 'is-stream' : isDownload ? 'is-download' : 'is-upload';
  const typePillLabel = isStream ? 'Stream' : isDownload ? 'Heruntergeladen' : 'Hochgeladen';
  const effectiveDateStr = getCsvEntryDateBadgeText(currentEntry);
  const uploadedStr = formatGermanDateTime(currentEntry.uploadedAt);
  const downloadedStr = formatGermanDateTime(currentEntry.downloadedAt);

  const computeVoteCounts = () => {
    let up = 0;
    let down = 0;
    let unrated = 0;
    for (const c of allCards) {
      const v = getCardVote(toRatingCardFromSnapshot(c));
      if (v === 'up') up++;
      else if (v === 'down') down++;
      else unrated++;
    }
    return { up, down, unrated };
  };

  const resolveCardNeededInfo = (card) => {
    const matchedType = card.cardTypeId ? cardTypes.find((t) => t.id === card.cardTypeId) || null : null;
    const isDeletedType = Boolean(card.cardTypeId && !matchedType);
    const liveCalc = matchedType
      ? calculateCardTypeBreakEven(matchedType.ekNet, whatnotSettings, DEFAULT_INBOUND_SHIPPING_PCT)
      : null;

    const effectiveEk =
      card.buyInPrice !== null && card.buyInPrice !== undefined
        ? card.buyInPrice
        : matchedType
          ? matchedType.ekNet
          : null;

    const fallbackCalc =
      effectiveEk !== null
        ? calculateCardTypeBreakEven(effectiveEk, whatnotSettings, DEFAULT_INBOUND_SHIPPING_PCT)
        : null;

    const displayedNeeded =
      card.neededPrice !== null && card.neededPrice !== undefined
        ? card.neededPrice
        : fallbackCalc
          ? fallbackCalc.neededPrice
          : null;

    const isStale = Boolean(
      matchedType &&
        liveCalc &&
        displayedNeeded !== null &&
        (Math.abs(displayedNeeded - liveCalc.neededPrice) >= 0.01 ||
          (card.buyInPrice !== null && Math.abs(card.buyInPrice - matchedType.ekNet) >= 0.01))
    );

    const profitEval =
      card.soldPrice !== null && card.soldPrice !== undefined && effectiveEk !== null
        ? evaluateSoldAgainstBreakEven(card.soldPrice, effectiveEk, whatnotSettings, DEFAULT_INBOUND_SHIPPING_PCT)
        : null;

    return {
      matchedType,
      isDeletedType,
      liveCalc,
      fallbackCalc,
      effectiveEk,
      displayedNeeded,
      isStale,
      profitEval,
    };
  };

  const computeAssignmentStats = () => {
    let untypedCount = 0;
    let buyInCount = 0;
    let assignedCount = 0;
    let staleCount = 0;
    let notesCount = 0;
    let soldWithEkCount = 0;
    let totalProfit = 0;

    for (const c of allCards) {
      const hasType = Boolean(c.cardTypeId);
      const hasEk = c.buyInPrice !== null && c.buyInPrice !== undefined;
      if (!hasType) untypedCount++;
      else assignedCount++;
      if (hasEk) buyInCount++;
      if (c.note && String(c.note).trim().length > 0) notesCount++;

      const info = resolveCardNeededInfo(c);
      if (info.isStale) staleCount++;
      if (info.profitEval) {
        soldWithEkCount++;
        totalProfit += info.profitEval.profit * (Number(c.quantity) || 1);
      }
    }

    return {
      untypedCount,
      buyInCount,
      assignedCount,
      staleCount,
      notesCount,
      soldWithEkCount,
      totalProfit: Math.round(totalProfit * 100) / 100,
    };
  };

  const formatSignedEuro = (val) => {
    const num = Number(val);
    if (!Number.isFinite(num)) return '—';
    const prefix = num > 0 ? '+' : num < 0 ? '−' : '';
    return `${prefix}${formatBulkEuro(Math.abs(num))}`;
  };

  const buildSoldKpiSubHtml = (stats) => {
    if (soldCards.length === 0) {
      return stats.assignedCount > 0
        ? `${stats.assignedCount}/${totalCards} Typen zugeordnet`
        : 'Noch keine Verkaufspreise';
    }
    if (stats.soldWithEkCount > 0) {
      const cls = stats.totalProfit >= 0 ? 'is-pos' : 'is-neg';
      const glyph = stats.totalProfit >= 0 ? '▲' : '▼';
      return `Ergebnis <strong class="csv-needed-profit ${cls}">${glyph} ${escapeHtmlText(formatSignedEuro(stats.totalProfit))}</strong> · ${stats.soldWithEkCount}/${soldCards.length} zugeordnet`;
    }
    return `Ø ${escapeHtmlText(formatBulkEuro(avgSoldPrice))} pro Karte`;
  };

  const buildNeededCellInnerHtml = (card, renderIdx) => {
    const info = resolveCardNeededInfo(card);
    const breakdownTitle = info.isStale && info.liveCalc
      ? `Gespeichert: ${formatBulkEuro(info.displayedNeeded)} · Aktuell (${info.matchedType.name}): ${formatBulkEuro(info.liveCalc.neededPrice)} (${formatBreakEvenBreakdownText(info.liveCalc)})`
      : info.fallbackCalc
        ? formatBreakEvenBreakdownText(info.fallbackCalc)
        : 'Kartentyp wählen für automatische Break-Even-Berechnung';

    const priceHtml =
      info.displayedNeeded !== null
        ? `<span class="csv-detail-needed-val" title="${escapeHtmlText(breakdownTitle)}">${escapeHtmlText(formatBulkEuro(info.displayedNeeded))}</span>`
        : `<span class="csv-detail-needed-val is-empty" title="Noch kein Kartentyp zugewiesen">—</span>`;

    const staleDotHtml = info.isStale
      ? `<span class="csv-needed-stale-dot" title="Typ oder Gebühren geändert – über „Neu berechnen“ aktualisieren" aria-label="Preis veraltet"></span>`
      : '';

    let profitHtml = '';
    if (info.profitEval) {
      const isPos = info.profitEval.profit >= 0;
      const profitTooltip = `Auszahlung ${formatBulkEuro(info.profitEval.netPayout)} − EK ${formatBulkEuro(info.profitEval.ekNet)} − ${info.profitEval.shippingPct}% Versand ${formatBulkEuro(info.profitEval.shippingCost)}`;
      profitHtml = `<span class="csv-needed-profit ${isPos ? 'is-pos' : 'is-neg'}" title="${escapeHtmlText(profitTooltip)}">${isPos ? '▲' : '▼'} ${escapeHtmlText(formatSignedEuro(info.profitEval.profit))}</span>`;
    }

    let controlHtml = '';
    if (cardTypes.length === 0 && !card.cardTypeId) {
      controlHtml = `
        <button type="button" class="csv-type-manage-chip" data-open-card-types="1" title="Im Tab Kartentypen deinen ersten Kartentyp mit EK anlegen">
          ${card.buyInPrice !== null ? `EK ${escapeHtmlText(formatBulkEuro(card.buyInPrice))} · + Typ` : '+ Typ anlegen'}
        </button>
      `;
    } else {
      const selectClasses = [
        'csv-type-select',
        !card.cardTypeId && card.buyInPrice === null ? 'is-unassigned' : '',
        info.isDeletedType ? 'is-deleted-type' : '',
      ]
        .filter(Boolean)
        .join(' ');

      const deletedOption = info.isDeletedType
        ? `<option value="__deleted__" selected>${escapeHtmlText(card.cardTypeName || 'Typ')} (gelöscht)</option>`
        : '';

      const emptyLabel =
        !card.cardTypeId && card.buyInPrice !== null
          ? `EK manuell · ${formatBulkEuro(card.buyInPrice)}`
          : card.cardTypeId
            ? '— Kein Typ'
            : 'Typ wählen';

      const typeOptions = cardTypes
        .map(
          (t) =>
            `<option value="${escapeHtmlText(t.id)}" ${card.cardTypeId === t.id ? 'selected' : ''}>${escapeHtmlText(t.name)} · EK ${escapeHtmlText(formatBulkEuro(t.ekNet))}</option>`
        )
        .join('');

      controlHtml = `
        <select
          class="${selectClasses}"
          data-card-type-select="${renderIdx}"
          aria-label="Kartentyp für ${escapeHtmlText(card.name)}"
          title="Kartentyp zuweisen (Tasten 1–9 für Schnellauswahl, 0 zum Entfernen)"
        >
          ${deletedOption}
          <option value="" ${!card.cardTypeId ? 'selected' : ''}>${escapeHtmlText(emptyLabel)}</option>
          ${typeOptions}
          <option value="__manage__">Kartentypen verwalten…</option>
        </select>
      `;
    }

    return `
      <div class="csv-detail-needed-wrap">
        <div class="csv-needed-top-line">
          ${priceHtml}
          ${staleDotHtml}
          ${profitHtml}
        </div>
        ${controlHtml}
      </div>
    `;
  };

  let modalSearch = '';
  let modalFilter = 'all'; // 'all' | 'sold' | 'untyped' | 'unrated' | 'up' | 'down' | 'manual' | 'buyin'
  let modalSort = 'idx'; // 'idx' | 'sold-desc' | 'price-desc' | 'price-asc' | 'name-asc'
  const expandedRowKeys = new Set();
  if (highlightCardKey) {
    expandedRowKeys.add(highlightCardKey);
  }

  const initialVotes = computeVoteCounts();
  const initialAssignStats = computeAssignmentStats();

  const dialog = document.createElement('dialog');
  dialog.className = 'csv-detail-dialog';
  dialog.setAttribute('closedby', 'any');
  dialog.setAttribute('aria-labelledby', 'csv-detail-dialog-title');

  dialog.innerHTML = `
    <div class="csv-detail-shell">
      <header class="csv-detail-header">
        <div class="csv-detail-header-info">
          <div class="csv-detail-title-row">
            <h1 id="csv-detail-dialog-title" class="csv-detail-title">${escapeHtmlText(currentEntry.displayName)}</h1>
            <span class="csv-type-pill ${typePillClass}">${typePillLabel}</span>
            <span class="csv-source-pill">${escapeHtmlText(currentEntry.sourceType)}</span>
            ${
              currentEntry.customDate
                ? `<span class="csv-assigned-date-badge">${escapeHtmlText(formatGermanDateOnly(currentEntry.customDate))}</span>`
                : ''
            }
          </div>
          <div class="csv-detail-meta-line">
            <span>Datei: <code>${escapeHtmlText(currentEntry.fileName)}</code></span>
            <span aria-hidden="true">·</span>
            <span>Stand: ${escapeHtmlText(effectiveDateStr)}</span>
            ${
              currentEntry.uploadedAt && currentEntry.downloadedAt
                ? `<span aria-hidden="true">·</span><span>Upload: ${escapeHtmlText(uploadedStr)} · Export: ${escapeHtmlText(downloadedStr)}</span>`
                : ''
            }
          </div>
        </div>
        <button type="button" class="csv-detail-close-btn" id="btn-csv-detail-close-top" aria-label="Detailansicht schließen">
          <svg width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </header>

      <div class="csv-detail-body">
        <div class="csv-detail-kpis">
          <div class="csv-detail-kpi">
            <span class="bulk-kpi-eyebrow">Karten in CSV</span>
            <span class="bulk-kpi-value">${totalCards}</span>
            <span class="bulk-kpi-sub">${
              soldCards.length > 0
                ? `${soldCards.length} verkauft${totalUnits !== totalCards ? ` · ${totalUnits} Stk.` : ''}`
                : totalUnits !== totalCards
                  ? `${totalUnits} Stück gesamt`
                  : 'einzelne Positionen'
            }</span>
          </div>
          <div class="csv-detail-kpi is-accent">
            <span class="bulk-kpi-eyebrow">${soldCards.length > 0 ? 'Verkauft (Umsatz)' : 'Verkauft'}</span>
            <span class="bulk-kpi-value ${soldCards.length > 0 ? 'is-success' : ''}">${soldCards.length > 0 ? formatBulkEuro(totalSoldValue) : '—'}</span>
            <span class="bulk-kpi-sub" id="csv-detail-kpi-sold-sub">${buildSoldKpiSubHtml(initialAssignStats)}</span>
          </div>
          <div class="csv-detail-kpi">
            <span class="bulk-kpi-eyebrow">Cardmarket gesamt</span>
            <span class="bulk-kpi-value">${pricedCards.length > 0 ? formatBulkEuro(totalCmValue) : '—'}</span>
            <span class="bulk-kpi-sub">${
              avgCmPrice !== null
                ? `Ø ${formatBulkEuro(avgCmPrice)}${manualCards.length > 0 ? ` · ${manualCards.length} manuell` : ''}`
                : 'Keine CM-Preisdaten'
            }</span>
          </div>
          <div class="csv-detail-kpi" id="csv-detail-kpi-votes">
            <span class="bulk-kpi-eyebrow">Bewertungen (Kenzo)</span>
            <span class="bulk-kpi-value csv-detail-votes-kpi-val">
              <span class="is-up-txt">▲ ${initialVotes.up}</span>
              <span class="csv-kpi-sep">·</span>
              <span class="is-down-txt">▼ ${initialVotes.down}</span>
            </span>
            <span class="bulk-kpi-sub" id="csv-detail-kpi-votes-sub">${initialVotes.unrated} noch offen</span>
          </div>
        </div>

        <div class="csv-detail-toolbar">
          <div class="bulk-filter-group" role="group" aria-label="Karten filtern" id="csv-detail-filter-group">
            <button type="button" class="bulk-filter-pill active" data-detail-filter="all" aria-pressed="true">
              <span>Alle</span>
              <span class="bulk-filter-count">${totalCards}</span>
            </button>
            ${
              soldCards.length > 0
                ? `
                  <button type="button" class="bulk-filter-pill" data-detail-filter="sold" aria-pressed="false">
                    <span>Verkauft</span>
                    <span class="bulk-filter-count">${soldCards.length}</span>
                  </button>
                `
                : ''
            }
            <button type="button" class="bulk-filter-pill" data-detail-filter="untyped" aria-pressed="false">
              <span>Ohne Typ</span>
              <span class="bulk-filter-count" id="csv-detail-filter-untyped-count">${initialAssignStats.untypedCount}</span>
            </button>
            <button type="button" class="bulk-filter-pill" data-detail-filter="unrated" aria-pressed="false">
              <span>Unbewertet</span>
              <span class="bulk-filter-count" id="csv-detail-filter-unrated-count">${initialVotes.unrated}</span>
            </button>
            <button type="button" class="bulk-filter-pill" data-detail-filter="up" aria-pressed="false">
              <span>Gut</span>
              <span class="bulk-filter-count" id="csv-detail-filter-up-count">${initialVotes.up}</span>
            </button>
            <button type="button" class="bulk-filter-pill" data-detail-filter="down" aria-pressed="false">
              <span>Schlecht</span>
              <span class="bulk-filter-count" id="csv-detail-filter-down-count">${initialVotes.down}</span>
            </button>
            ${
              manualCards.length > 0
                ? `
                  <button type="button" class="bulk-filter-pill" data-detail-filter="manual" aria-pressed="false">
                    <span>Manuell</span>
                    <span class="bulk-filter-count">${manualCards.length}</span>
                  </button>
                `
                : ''
            }
            <button type="button" class="bulk-filter-pill" data-detail-filter="buyin" aria-pressed="false" id="csv-detail-filter-buyin-pill" ${initialAssignStats.buyInCount === 0 ? 'hidden' : ''}>
              <span>Mit EK</span>
              <span class="bulk-filter-count" id="csv-detail-filter-buyin-count">${initialAssignStats.buyInCount}</span>
            </button>
            <button type="button" class="bulk-filter-pill" data-detail-filter="note" aria-pressed="false" id="csv-detail-filter-note-pill" ${initialAssignStats.notesCount === 0 ? 'hidden' : ''}>
              <span>Mit Notiz</span>
              <span class="bulk-filter-count" id="csv-detail-filter-note-count">${initialAssignStats.notesCount}</span>
            </button>
          </div>

          <div class="csv-detail-search-sort">
            <input
              type="search"
              id="csv-detail-search-input"
              class="history-search-input csv-detail-search-input"
              placeholder="Karte, Code, Set oder Typ filtern..."
              aria-label="Karten in dieser CSV durchsuchen"
              autofocus
            />
            <select id="csv-detail-sort-select" class="csv-detail-sort-select" aria-label="Sortierung wählen">
              <option value="idx">Reihenfolge (#)</option>
              ${soldCards.length > 0 ? '<option value="sold-desc">Verkauft: Hoch → Niedrig</option>' : ''}
              <option value="price-desc">Cardmarket: Hoch → Niedrig</option>
              <option value="price-asc">Cardmarket: Niedrig → Hoch</option>
              <option value="name-asc">Name: A → Z</option>
            </select>
          </div>
        </div>

        <div id="csv-detail-table-host" class="csv-detail-table-host"></div>
      </div>

      <footer class="csv-detail-footer">
        <span class="csv-detail-footer-hint" id="csv-detail-count-hint">
          ${totalCards} Karten · Tasten 1–9 weisen im Fokus direkt einen Kartentyp zu
        </span>
        <div class="csv-detail-footer-actions">
          <div class="csv-detail-bulk-type-bar" id="csv-detail-bulk-type-bar" hidden>
            <select id="csv-detail-bulk-type-select" class="csv-type-select csv-detail-bulk-type-select" aria-label="Kartentyp für sichtbare Karten wählen">
              <option value="">Typ für sichtbare…</option>
              ${cardTypes
                .map(
                  (t) =>
                    `<option value="${escapeHtmlText(t.id)}">${escapeHtmlText(t.name)} · EK ${escapeHtmlText(formatBulkEuro(t.ekNet))}</option>`
                )
                .join('')}
            </select>
            <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" id="btn-csv-detail-bulk-apply">
              Anwenden
            </button>
          </div>
          <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" id="btn-csv-detail-recalc" ${initialAssignStats.staleCount === 0 ? 'hidden' : ''}>
            Neu berechnen (${initialAssignStats.staleCount})
          </button>
          ${
            currentEntry.hasContent
              ? `
                <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" id="btn-csv-detail-download">
                  <svg width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                  </svg>
                  CSV herunterladen
                </button>
                <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" id="btn-csv-detail-bulk">
                  In Bulk Scan öffnen
                </button>
              `
              : ''
          }
          <button type="button" class="shadcn-btn shadcn-btn-primary csv-mini-btn" id="btn-csv-detail-close-bottom">
            Schließen
          </button>
        </div>
      </footer>
    </div>
  `;

  document.body.appendChild(dialog);
  attachDialogLightDismissFallback(dialog);

  const tableHost = dialog.querySelector('#csv-detail-table-host');
  const countHint = dialog.querySelector('#csv-detail-count-hint');
  const bulkTypeBar = dialog.querySelector('#csv-detail-bulk-type-bar');
  const bulkTypeSelect = dialog.querySelector('#csv-detail-bulk-type-select');
  const bulkApplyBtn = dialog.querySelector('#btn-csv-detail-bulk-apply');
  const recalcBtn = dialog.querySelector('#btn-csv-detail-recalc');

  function persistCardsSnapshot() {
    const updated = updateCsvHistoryCardSnapshots(currentUser?.id, currentEntry.id, allCards, {
      getVote: (c) => getCardVote(toRatingCardFromSnapshot(c)),
    });
    if (updated) {
      currentEntry = updated;
    }
  }

  function syncVoteStatsUi() {
    const counts = computeVoteCounts();
    const kpiBox = dialog.querySelector('#csv-detail-kpi-votes');
    if (kpiBox) {
      const valEl = kpiBox.querySelector('.csv-detail-votes-kpi-val');
      const subEl = kpiBox.querySelector('#csv-detail-kpi-votes-sub');
      if (valEl) {
        valEl.innerHTML = `<span class="is-up-txt">▲ ${counts.up}</span><span class="csv-kpi-sep">·</span><span class="is-down-txt">▼ ${counts.down}</span>`;
      }
      if (subEl) {
        subEl.textContent = counts.unrated > 0 ? `${counts.unrated} noch offen` : 'Alle bewertet';
      }
    }
    const unratedBadge = dialog.querySelector('#csv-detail-filter-unrated-count');
    const upBadge = dialog.querySelector('#csv-detail-filter-up-count');
    const downBadge = dialog.querySelector('#csv-detail-filter-down-count');
    if (unratedBadge) unratedBadge.textContent = String(counts.unrated);
    if (upBadge) upBadge.textContent = String(counts.up);
    if (downBadge) downBadge.textContent = String(counts.down);
  }

  function syncAssignmentStatsUi() {
    const stats = computeAssignmentStats();
    const soldSub = dialog.querySelector('#csv-detail-kpi-sold-sub');
    if (soldSub) soldSub.innerHTML = buildSoldKpiSubHtml(stats);

    const untypedBadge = dialog.querySelector('#csv-detail-filter-untyped-count');
    if (untypedBadge) untypedBadge.textContent = String(stats.untypedCount);

    const buyInPill = dialog.querySelector('#csv-detail-filter-buyin-pill');
    const buyInBadge = dialog.querySelector('#csv-detail-filter-buyin-count');
    if (buyInBadge) buyInBadge.textContent = String(stats.buyInCount);
    if (buyInPill) buyInPill.hidden = stats.buyInCount === 0;

    const notePill = dialog.querySelector('#csv-detail-filter-note-pill');
    const noteBadge = dialog.querySelector('#csv-detail-filter-note-count');
    if (noteBadge) noteBadge.textContent = String(stats.notesCount);
    if (notePill) notePill.hidden = stats.notesCount === 0;

    if (recalcBtn) {
      recalcBtn.hidden = stats.staleCount === 0;
      recalcBtn.textContent = `Neu berechnen (${stats.staleCount})`;
    }
  }

  function syncBulkTypeBarUi() {
    if (!bulkTypeBar || !bulkApplyBtn) return;
    const isFiltered = modalFilter !== 'all' || modalSearch.trim().length > 0;
    const showBulk = cardTypes.length > 0 && visibleCardByIndex.length > 0 && isFiltered;
    bulkTypeBar.hidden = !showBulk;
    if (showBulk) {
      bulkApplyBtn.textContent = `Auf ${visibleCardByIndex.length} anwenden`;
    }
  }

  function applyCardTypeToCard(card, typeId) {
    if (!card) return false;
    if (!typeId) {
      card.cardTypeId = '';
      card.cardTypeName = '';
      card.buyInPrice = null;
      card.neededPrice = null;
      return true;
    }
    const matched = cardTypes.find((t) => t.id === typeId);
    if (!matched) return false;
    const calc = calculateCardTypeBreakEven(matched.ekNet, whatnotSettings, DEFAULT_INBOUND_SHIPPING_PCT);
    card.cardTypeId = matched.id;
    card.cardTypeName = matched.name;
    card.buyInPrice = matched.ekNet;
    card.neededPrice = calc ? calc.neededPrice : null;
    return true;
  }

  let visibleCardByIndex = [];

  function renderDetailTable({ preserveScroll = false } = {}) {
    if (!tableHost) return;

    const prevScrollTop = preserveScroll
      ? tableHost.querySelector('.csv-detail-table-wrap')?.scrollTop || 0
      : 0;

    if (allCards.length === 0) {
      tableHost.innerHTML = `
        <div class="history-empty-state csv-detail-empty">
          <h3>Keine Kartendaten für diesen Eintrag gespeichert</h3>
          <p>Für diesen älteren Verlaufseintrag ist kein CSV-Inhalt oder Karten-Snapshot mehr hinterlegt.</p>
        </div>
      `;
      syncBulkTypeBarUi();
      return;
    }

    const q = modalSearch.trim().toLowerCase();
    let visible = allCards.filter((card) => {
      const vote = getCardVote(toRatingCardFromSnapshot(card));
      if (modalFilter === 'sold' && card.soldPrice === null && !card.isSold) return false;
      if (modalFilter === 'untyped' && Boolean(card.cardTypeId)) return false;
      if (modalFilter === 'unrated' && vote !== null) return false;
      if (modalFilter === 'up' && vote !== 'up') return false;
      if (modalFilter === 'down' && vote !== 'down') return false;
      if (modalFilter === 'manual' && !(card.priceSource === 'manual' && (card.cmPrice ?? card.price) !== null)) return false;
      if (modalFilter === 'buyin' && card.buyInPrice === null) return false;
      if (modalFilter === 'note' && !(card.note && String(card.note).trim().length > 0)) return false;

      if (!q) return true;
      const hay = [
        card.name,
        card.nameEn,
        card.code,
        card.set,
        card.condition,
        card.language,
        card.filterInfo,
        card.format,
        card.cardTypeName,
        ...(Array.isArray(card.tags) ? card.tags : []),
        card.note,
        String(card.idx),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });

    if (modalSort === 'sold-desc') {
      visible = [...visible].sort((a, b) => (b.soldPrice ?? -1) - (a.soldPrice ?? -1));
    } else if (modalSort === 'price-desc') {
      visible = [...visible].sort((a, b) => ((b.cmPrice ?? b.price) ?? -1) - ((a.cmPrice ?? a.price) ?? -1));
    } else if (modalSort === 'price-asc') {
      visible = [...visible].sort((a, b) => ((a.cmPrice ?? a.price) ?? Number.POSITIVE_INFINITY) - ((b.cmPrice ?? b.price) ?? Number.POSITIVE_INFINITY));
    } else if (modalSort === 'name-asc') {
      visible = [...visible].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'de'));
    } else {
      visible = [...visible].sort((a, b) => (a.idx || 0) - (b.idx || 0));
    }

    visibleCardByIndex = visible;
    syncBulkTypeBarUi();

    if (countHint) {
      countHint.textContent =
        visible.length === totalCards
          ? cardTypes.length > 0
            ? `${totalCards} Karten · Tasten 1–9 weisen im Fokus direkt einen Kartentyp zu`
            : `${totalCards} Karten · Gut/Schlecht synchronisiert direkt mit Bewertungen & Kenzo Tool`
          : `${visible.length} von ${totalCards} Karten angezeigt`;
    }

    if (visible.length === 0) {
      tableHost.innerHTML = `
        <div class="history-empty-state csv-detail-empty">
          <h3>Keine passenden Karten</h3>
          <p>Passe den Suchbegriff oder Filter an, um Karten aus dieser CSV anzuzeigen.</p>
        </div>
      `;
      return;
    }

    const rowsHtml = visible
      .map((card, renderIdx) => {
        const cardKey = normalizeCardHistoryKey(card);
        const rowId = cardKey || `row_${card.idx}_${renderIdx}`;
        const historyList = cardKey ? historyByCardKey.get(cardKey) || [] : [];
        const hasCrossHistory = historyList.length > 1;
        const isExpanded = hasCrossHistory && expandedRowKeys.has(rowId);
        const isHighlighted = Boolean(highlightCardKey && cardKey === highlightCardKey);
        const currentVote = getCardVote(toRatingCardFromSnapshot(card));

        const safeThumb = card.imageUrl ? getProxiedImageSrc(card.imageUrl) || card.imageUrl : null;
        const cmVal = card.cmPrice ?? card.price;
        const cmDisplay = cmVal !== null && cmVal !== undefined ? formatBulkEuro(cmVal) : '—';
        const showCsvPriceDiff =
          card.csvPrice !== null &&
          cmVal !== null &&
          Math.abs(card.csvPrice - cmVal) >= 0.01;

        const soldDisplay =
          card.soldPrice !== null && card.soldPrice !== undefined
            ? formatBulkEuro(card.soldPrice)
            : card.isSold
              ? 'Verkauft'
              : '—';
        const soldVsCmBadge =
          card.soldPrice !== null && cmVal !== null
            ? formatCsvHistoryDeltaBadge(card.soldPrice, cmVal)
            : '';

        let timelineSubRow = '';
        if (isExpanded) {
          const timelineItemsHtml = historyList
            .map((occ, occIdx) => {
              const olderOcc = historyList.slice(occIdx + 1).find((o) => o.price !== null) || null;
              const isCurrentEntry = occ.entryId === currentEntry.id;
              const dateText = occ.customDate
                ? formatGermanDateOnly(occ.customDate)
                : formatGermanDateTime(occ.effectiveIsoDate);
              return `
                <div class="csv-timeline-item ${isCurrentEntry ? 'is-current' : ''}">
                  <div class="csv-timeline-left">
                    <span class="csv-timeline-date">${escapeHtmlText(dateText)}</span>
                    ${
                      isCurrentEntry
                        ? `<span class="csv-timeline-name">${escapeHtmlText(occ.displayName)} <span class="csv-timeline-current-tag">Aktuelle CSV</span></span>`
                        : `<button type="button" class="csv-timeline-jump-btn" data-jump-entry="${escapeHtmlText(occ.entryId)}" data-jump-card="${escapeHtmlText(cardKey)}" title="Diese CSV im Detail öffnen">${escapeHtmlText(occ.displayName)} →</button>`
                    }
                  </div>
                  <div class="csv-timeline-right">
                    ${
                      occ.soldPrice !== null
                        ? `<span class="csv-detail-sold-pill">Verkauft ${escapeHtmlText(formatBulkEuro(occ.soldPrice))}</span>`
                        : ''
                    }
                    <span class="csv-timeline-price ${occ.price === null ? 'is-empty' : ''}">${
                      occ.price !== null ? `CM ${escapeHtmlText(formatBulkEuro(occ.price))}` : '—'
                    }</span>
                    ${renderCsvPriceSourceBadge(occ.priceSource)}
                    ${olderOcc && occ.price !== null ? formatCsvHistoryDeltaBadge(occ.price, olderOcc.price) : ''}
                    ${
                      occ.buyInPrice !== null
                        ? `<span class="csv-detail-ek-pill">EK ${escapeHtmlText(formatBulkEuro(occ.buyInPrice))}</span>`
                        : ''
                    }
                    ${
                      occ.note && occ.note.trim()
                        ? `<span class="csv-detail-note-timeline-pill" title="${escapeHtmlText(occ.note.trim())}">Notiz</span>`
                        : ''
                    }
                  </div>
                </div>
              `;
            })
            .join('');

          timelineSubRow = `
            <tr class="csv-card-timeline-row">
              <td colspan="7">
                <div class="csv-card-timeline-box">
                  <div class="csv-card-timeline-heading">
                    Preisverlauf für <strong>${escapeHtmlText(card.name)}</strong> über ${historyList.length} CSVs / Streams
                  </div>
                  <div class="csv-card-timeline-list">${timelineItemsHtml}</div>
                </div>
              </td>
            </tr>
          `;
        }

        return `
          <tr class="csv-detail-row ${isHighlighted ? 'is-highlighted' : ''} ${currentVote === 'up' ? 'is-voted-up' : ''} ${currentVote === 'down' ? 'is-voted-down' : ''}" data-card-key="${escapeHtmlText(cardKey)}" data-visible-idx="${renderIdx}">
            <td class="csv-detail-col-idx">#${escapeHtmlText(card.idx)}</td>
            <th scope="row" class="csv-detail-col-card">
              <div class="csv-detail-card-cell">
                ${
                  safeThumb
                    ? `<button type="button" class="csv-detail-thumb-btn" data-lightbox-src="${escapeHtmlText(card.imageUrl)}" data-lightbox-title="${escapeHtmlText(card.name)}" aria-label="Bild von ${escapeHtmlText(card.name)} vergrößern">
                         <img src="${escapeHtmlText(safeThumb)}" alt="" class="csv-detail-thumb" loading="lazy" />
                       </button>`
                    : `<div class="csv-detail-thumb-placeholder" aria-hidden="true">${escapeHtmlText((card.name || 'K').slice(0, 2).toUpperCase())}</div>`
                }
                <div class="csv-detail-card-text">
                  <div class="csv-detail-card-name">${escapeHtmlText(card.name)}</div>
                  ${
                    card.nameEn
                      ? `<div class="csv-detail-card-name-en">${escapeHtmlText(card.nameEn)}</div>`
                      : ''
                  }
                  <div class="csv-detail-card-sub">
                    ${card.code ? `<code class="csv-detail-code">${escapeHtmlText(card.code)}</code>` : ''}
                    ${card.set ? `<span class="csv-detail-set">${escapeHtmlText(card.set)}</span>` : ''}
                    <span class="csv-detail-meta-pill">${escapeHtmlText(card.condition)}</span>
                    <span class="csv-detail-meta-pill">${escapeHtmlText(card.language)}</span>
                    ${card.quantity > 1 ? `<span class="csv-detail-meta-pill is-qty">${card.quantity}×</span>` : ''}
                    ${renderCardTagPillsHtml(getEffectiveCardTags(card), {
                      size: 'sm',
                      maxVisible: 3,
                      tagSource: card.tagSource || null,
                    })}
                  </div>
                  ${
                    card.note && card.note.trim()
                      ? `
                        <button
                          type="button"
                          class="csv-detail-note-chip"
                          data-open-note-idx="${renderIdx}"
                          title="Notiz anzeigen oder bearbeiten"
                          aria-label="Notiz zu ${escapeHtmlText(card.name)} anzeigen"
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <path d="M12 20h9" />
                            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                          </svg>
                          <span class="csv-detail-note-chip-label">Notiz</span>
                          <span class="csv-detail-note-chip-preview">${escapeHtmlText(card.note.trim())}</span>
                        </button>
                      `
                      : ''
                  }
                </div>
              </div>
            </th>
            <td class="csv-detail-col-sold">
              <div class="csv-detail-price-wrap">
                <span class="csv-detail-sold-val ${card.soldPrice === null && !card.isSold ? 'is-empty' : ''}">
                  ${escapeHtmlText(soldDisplay)}
                </span>
                ${soldVsCmBadge}
              </div>
              ${
                card.soldPrice !== null && cmVal !== null
                  ? '<div class="csv-detail-price-sub">vs. Cardmarket</div>'
                  : card.format && card.soldPrice === null
                    ? `<div class="csv-detail-price-sub">${escapeHtmlText(card.format)}</div>`
                    : ''
              }
            </td>
            <td class="csv-detail-col-needed" data-needed-cell="${renderIdx}">
              ${buildNeededCellInnerHtml(card, renderIdx)}
            </td>
            <td class="csv-detail-col-price">
              <div class="csv-detail-price-wrap">
                <span class="csv-detail-price-val ${cmVal === null ? 'is-empty' : ''} ${card.priceSource === 'manual' ? 'is-manual' : ''}">
                  ${escapeHtmlText(cmDisplay)}
                </span>
                ${renderCsvPriceSourceBadge(card.priceSource)}
              </div>
              ${
                showCsvPriceDiff
                  ? `<div class="csv-detail-price-sub">CSV-Spalte: ${escapeHtmlText(formatBulkEuro(card.csvPrice))}</div>`
                  : card.filterInfo && card.priceSource !== 'manual'
                    ? `<div class="csv-detail-price-sub">${escapeHtmlText(card.filterInfo)}</div>`
                    : ''
              }
            </td>
            <td class="csv-detail-col-vote">
              ${renderCsvInlineVoteGroupHtml(card, 'data-vote-row-idx', String(renderIdx))}
            </td>
            <td class="csv-detail-col-history">
              ${
                hasCrossHistory
                  ? `<button type="button" class="csv-card-history-btn ${isExpanded ? 'is-open' : ''}" data-toggle-timeline="${escapeHtmlText(rowId)}" aria-expanded="${isExpanded}">
                       <span>${historyList.length}×</span>
                       <span class="csv-chevron" aria-hidden="true">${isExpanded ? '▴' : '▾'}</span>
                     </button>`
                  : '<span class="csv-detail-muted">1×</span>'
              }
            </td>
          </tr>
          ${timelineSubRow}
        `;
      })
      .join('');

    tableHost.innerHTML = `
      <div tabindex="0" role="region" aria-labelledby="csv-detail-table-caption" class="csv-detail-table-wrap">
        <table class="csv-detail-table">
          <caption id="csv-detail-table-caption" class="sr-only">
            Karten, Verkaufspreise, benötigte Break-Even-Preise, Cardmarket-Preise und Bewertungen in ${escapeHtmlText(currentEntry.displayName)}
          </caption>
          <thead>
            <tr>
              <th scope="col" class="csv-detail-col-idx">#</th>
              <th scope="col" class="csv-detail-col-card">Karte</th>
              <th scope="col" class="csv-detail-col-sold">Verkauft</th>
              <th scope="col" class="csv-detail-col-needed">Benötigt</th>
              <th scope="col" class="csv-detail-col-price">Cardmarket</th>
              <th scope="col" class="csv-detail-col-vote">Bewertung</th>
              <th scope="col" class="csv-detail-col-history">Verlauf</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    `;

    const wrapEl = tableHost.querySelector('.csv-detail-table-wrap');
    if (preserveScroll && wrapEl) {
      wrapEl.scrollTop = prevScrollTop;
    } else if (highlightCardKey) {
      const targetRow = tableHost.querySelector(`tr[data-card-key="${CSS.escape(highlightCardKey)}"]`);
      if (targetRow) {
        requestAnimationFrame(() => {
          targetRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      }
    }
  }

  // Targeted single-cell patch (zero focus loss)
  function assignTypeAndPatchRow(renderIdx, typeId, { advanceFocus = true } = {}) {
    const card = visibleCardByIndex[renderIdx];
    if (!card) return;
    if (typeId === '__manage__') {
      dialog.close();
      navigate('/card-types');
      return;
    }
    if (typeId === '__deleted__') return;

    const changed = applyCardTypeToCard(card, typeId);
    if (!changed) return;

    persistCardsSnapshot();
    syncAssignmentStatsUi();

    const cell = tableHost?.querySelector(`[data-needed-cell="${renderIdx}"]`);
    if (cell) {
      cell.innerHTML = buildNeededCellInnerHtml(card, renderIdx);
    }

    if (advanceFocus) {
      const nextSelect =
        tableHost?.querySelector(`[data-card-type-select="${renderIdx + 1}"]`) ||
        tableHost?.querySelector(`[data-card-type-select="${renderIdx}"]`);
      if (nextSelect) {
        nextSelect.focus();
      }
    }
  }

  // Event bindings inside dialog
  dialog.querySelector('#btn-csv-detail-close-top')?.addEventListener('click', () => dialog.close());
  dialog.querySelector('#btn-csv-detail-close-bottom')?.addEventListener('click', () => dialog.close());

  dialog.querySelector('#btn-csv-detail-download')?.addEventListener('click', () => {
    if (downloadCsvHistoryEntry(currentEntry)) {
      showToast(`"${currentEntry.displayName}" wird heruntergeladen...`);
    } else {
      showToast('CSV-Inhalt nicht verfügbar.', 'error');
    }
  });

  dialog.querySelector('#btn-csv-detail-bulk')?.addEventListener('click', () => {
    if (!currentEntry.csvContent) {
      showToast('CSV-Inhalt nicht verfügbar.', 'error');
      return;
    }
    pendingBulkCsvImport = {
      csvText: currentEntry.csvContent,
      fileName: currentEntry.fileName,
      uploadedAt: currentEntry.uploadedAt || currentEntry.createdAt,
    };
    dialog.close();
    navigate('/bulk-scan');
  });

  bulkApplyBtn?.addEventListener('click', () => {
    const chosenId = bulkTypeSelect?.value || '';
    if (!chosenId) {
      showToast('Bitte zuerst einen Kartentyp auswählen.', 'error');
      bulkTypeSelect?.focus();
      return;
    }
    let updatedCount = 0;
    for (const card of visibleCardByIndex) {
      if (applyCardTypeToCard(card, chosenId)) updatedCount++;
    }
    if (updatedCount > 0) {
      persistCardsSnapshot();
      syncAssignmentStatsUi();
      renderDetailTable({ preserveScroll: true });
      const t = cardTypes.find((x) => x.id === chosenId);
      showToast(`„${t?.name || 'Typ'}“ auf ${updatedCount} ${updatedCount === 1 ? 'Karte' : 'Karten'} angewendet.`);
    }
  });

  recalcBtn?.addEventListener('click', () => {
    let recalcCount = 0;
    for (const card of allCards) {
      if (!card.cardTypeId) continue;
      const info = resolveCardNeededInfo(card);
      if (info.isStale && info.matchedType && info.liveCalc) {
        card.cardTypeName = info.matchedType.name;
        card.buyInPrice = info.matchedType.ekNet;
        card.neededPrice = info.liveCalc.neededPrice;
        recalcCount++;
      }
    }
    if (recalcCount > 0) {
      persistCardsSnapshot();
      syncAssignmentStatsUi();
      renderDetailTable({ preserveScroll: true });
      showToast(`${recalcCount} ${recalcCount === 1 ? 'Karte' : 'Karten'} mit aktuellen EK- & Gebührenwerten neu berechnet.`);
    }
  });

  dialog.querySelectorAll('[data-detail-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      modalFilter = btn.getAttribute('data-detail-filter') || 'all';
      dialog.querySelectorAll('[data-detail-filter]').forEach((other) => {
        const isAct = other === btn;
        other.classList.toggle('active', isAct);
        other.setAttribute('aria-pressed', String(isAct));
      });
      renderDetailTable();
    });
  });

  dialog.querySelector('#csv-detail-search-input')?.addEventListener('input', (e) => {
    modalSearch = e.target.value || '';
    renderDetailTable();
  });

  dialog.querySelector('#csv-detail-sort-select')?.addEventListener('change', (e) => {
    modalSort = e.target.value || 'idx';
    renderDetailTable();
  });

  tableHost?.addEventListener('change', (e) => {
    const selectEl = e.target.closest('[data-card-type-select]');
    if (!selectEl) return;
    const renderIdx = parseInt(selectEl.getAttribute('data-card-type-select') || '-1', 10);
    if (renderIdx < 0) return;
    assignTypeAndPatchRow(renderIdx, selectEl.value, { advanceFocus: true });
  });

  tableHost?.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    if (e.key < '0' || e.key > '9') return;
    const targetTag = (e.target?.tagName || '').toLowerCase();
    if (targetTag === 'input' || targetTag === 'textarea') return;
    const row = e.target.closest('tr[data-visible-idx]');
    if (!row) return;
    const renderIdx = parseInt(row.getAttribute('data-visible-idx') || '-1', 10);
    if (renderIdx < 0) return;

    if (e.key === '0') {
      e.preventDefault();
      assignTypeAndPatchRow(renderIdx, '', { advanceFocus: true });
      return;
    }
    const typeIdx = parseInt(e.key, 10) - 1;
    if (typeIdx >= 0 && typeIdx < cardTypes.length) {
      e.preventDefault();
      assignTypeAndPatchRow(renderIdx, cardTypes[typeIdx].id, { advanceFocus: true });
    }
  });

  function openCardNoteModal(card) {
    if (!card) return;
    document.querySelectorAll('dialog.csv-note-dialog').forEach((el) => {
      try { el.close(); } catch {}
      el.remove();
    });

    const noteDialog = document.createElement('dialog');
    noteDialog.className = 'csv-note-dialog';
    noteDialog.setAttribute('closedby', 'any');
    noteDialog.setAttribute('aria-labelledby', 'csv-note-dialog-title');

    const subtitleParts = [card.code, card.set].filter(Boolean).join(' · ');

    noteDialog.innerHTML = `
      <div class="csv-note-dialog-shell">
        <header class="csv-note-dialog-header">
          <div class="csv-note-dialog-title-wrap">
            <div class="csv-note-dialog-eyebrow">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
              <span>Stream-Notiz</span>
            </div>
            <h1 id="csv-note-dialog-title" class="csv-note-dialog-title">${escapeHtmlText(card.name)}</h1>
            ${subtitleParts ? `<p class="csv-note-dialog-sub">${escapeHtmlText(subtitleParts)}</p>` : ''}
          </div>
          <button type="button" class="csv-detail-close-btn" id="btn-csv-note-close-top" aria-label="Notiz schließen">
            <svg width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </header>

        <form class="csv-note-dialog-form" id="csv-note-dialog-form">
          <label for="csv-note-dialog-textarea" class="sr-only">Notiz zu ${escapeHtmlText(card.name)}</label>
          <textarea
            id="csv-note-dialog-textarea"
            class="csv-note-dialog-textarea"
            rows="6"
            maxlength="500"
            placeholder="Notiz eingeben..."
            autofocus
          >${escapeHtmlText(card.note || '')}</textarea>
          <footer class="csv-note-dialog-footer">
            <span class="csv-note-dialog-meta">Stream: ${escapeHtmlText(currentEntry.displayName)}</span>
            <div class="csv-note-dialog-actions">
              <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" id="btn-csv-note-close">Schließen</button>
              <button type="submit" class="shadcn-btn shadcn-btn-primary csv-mini-btn">Speichern</button>
            </div>
          </footer>
        </form>
      </div>
    `;

    document.body.appendChild(noteDialog);
    attachDialogLightDismissFallback(noteDialog);

    noteDialog.querySelector('#btn-csv-note-close-top')?.addEventListener('click', () => noteDialog.close());
    noteDialog.querySelector('#btn-csv-note-close')?.addEventListener('click', () => noteDialog.close());
    noteDialog.querySelector('#csv-note-dialog-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const ta = noteDialog.querySelector('#csv-note-dialog-textarea');
      const nextNote = String(ta?.value || '').trim().slice(0, 500);
      card.note = nextNote;
      persistCardsSnapshot();
      syncAssignmentStatsUi();
      renderDetailTable({ preserveScroll: true });
      noteDialog.close();
      showToast(nextNote ? 'Notiz aktualisiert.' : 'Notiz entfernt.');
    });

    noteDialog.addEventListener('close', () => {
      noteDialog.returnValue = '';
      noteDialog.remove();
    });

    noteDialog.showModal();
  }

  tableHost?.addEventListener('click', (e) => {
    const openNoteBtn = e.target.closest('[data-open-note-idx]');
    if (openNoteBtn) {
      const idx = parseInt(openNoteBtn.getAttribute('data-open-note-idx') || '-1', 10);
      const card = visibleCardByIndex[idx];
      if (card) {
        openCardNoteModal(card);
      }
      return;
    }

    const openTypesBtn = e.target.closest('[data-open-card-types]');
    if (openTypesBtn) {
      dialog.close();
      navigate('/card-types');
      return;
    }

    const voteBtn = e.target.closest('[data-csv-vote]');
    if (voteBtn) {
      const vote = voteBtn.getAttribute('data-csv-vote');
      const idx = parseInt(voteBtn.getAttribute('data-vote-row-idx') || '-1', 10);
      const card = visibleCardByIndex[idx];
      if (!card || (vote !== 'up' && vote !== 'down')) return;

      const ratingObj = toRatingCardFromSnapshot(card);
      const res = setCardVote(currentUser?.id, ratingObj, vote, { toggleSame: true });
      updateDashboardTabCounts();
      syncVoteStatsUi();

      const label = res.entry?.nameDe || card.name || 'Karte';
      if (res.action === 'removed') {
        showToast(`Bewertung für „${label}“ entfernt.`);
      } else if (res.vote === 'up') {
        showToast(`👍 „${label}“ als Gut gespeichert (Kenzo Sync aktiv).`);
      } else if (res.vote === 'down') {
        showToast(`👎 „${label}“ als Schlecht gespeichert (Kenzo Sync aktiv).`);
      }

      renderDetailTable({ preserveScroll: true });
      return;
    }

    const thumbBtn = e.target.closest('[data-lightbox-src]');
    if (thumbBtn) {
      openCsvDetailImageLightbox(
        thumbBtn.getAttribute('data-lightbox-src'),
        thumbBtn.getAttribute('data-lightbox-title') || 'Kartenbild'
      );
      return;
    }

    const toggleBtn = e.target.closest('[data-toggle-timeline]');
    if (toggleBtn) {
      const rowKey = toggleBtn.getAttribute('data-toggle-timeline');
      if (rowKey) {
        if (expandedRowKeys.has(rowKey)) {
          expandedRowKeys.delete(rowKey);
        } else {
          expandedRowKeys.add(rowKey);
        }
        renderDetailTable({ preserveScroll: true });
      }
      return;
    }

    const jumpBtn = e.target.closest('[data-jump-entry]');
    if (jumpBtn) {
      const nextEntryId = jumpBtn.getAttribute('data-jump-entry');
      const nextCardKey = jumpBtn.getAttribute('data-jump-card') || '';
      if (nextEntryId) {
        dialog.close();
        openCsvHistoryDetailModal(nextEntryId, { highlightCardKey: nextCardKey });
      }
    }
  });

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    dialog.remove();
  });

  renderDetailTable();
  dialog.showModal();
}

let csvCardHistoryFilter = 'all'; // 'all' | 'multi' | 'manual' | 'buyin'
let csvCardHistoryLimit = 80;

// RENDER: CSV-Verlauf Tab (Downloads & Uploads + Doppelklick-Detailansicht + Karten-Preisverlauf)
function renderCsvHistoryTab(container) {
  container.innerHTML = '';

  if (currentUser?.id && getAllCardRatings().length === 0) {
    loadLocalCardRatings(currentUser.id);
  }

  const allEntries = getCsvHistoryEntries();
  const streamCount = allEntries.filter((e) => e.actionType === 'stream').length;
  const downloadCount = allEntries.filter((e) => e.actionType === 'download').length;
  const uploadCount = allEntries.filter((e) => e.actionType === 'upload').length;
  const totalCardsTracked = allEntries.reduce((sum, e) => sum + (Number(e.cardCount) || 0), 0);
  const allCardHistories = buildAllCardHistoryIndex(allEntries);

  const q = (csvHistorySearch || '').toLowerCase().trim();

  // Compute per-entry card summaries (cached inside csv-history parser)
  const entrySummaryMap = new Map();
  for (const entry of allEntries) {
    const cards = getCardsForCsvHistoryEntry(entry);
    const priced = cards.filter((c) => (c.cmPrice ?? c.price) !== null && (c.cmPrice ?? c.price) !== undefined);
    const manualCount = cards.filter((c) => c.priceSource === 'manual' && (c.cmPrice ?? c.price) !== null).length;
    const sold = cards.filter((c) => c.soldPrice !== null && c.soldPrice !== undefined);
    const totalVal = priced.reduce((sum, c) => sum + Number(c.cmPrice ?? c.price) * (Number(c.quantity) || 1), 0);
    const totalSoldVal = sold.reduce((sum, c) => sum + Number(c.soldPrice) * (Number(c.quantity) || 1), 0);
    entrySummaryMap.set(entry.id, {
      cards,
      pricedCount: priced.length,
      manualCount,
      soldCount: sold.length,
      totalVal,
      totalSoldVal,
    });
  }

  const filteredEntries = allEntries.filter((entry) => {
    if (csvHistoryFilter !== 'all' && entry.actionType !== csvHistoryFilter) return false;
    if (!q) return true;
    const summary = entrySummaryMap.get(entry.id);
    const cardHay = (summary?.cards || [])
      .map((c) => `${c.name} ${c.nameEn} ${c.code} ${c.set}`)
      .join(' ');
    const hay = [
      entry.displayName,
      entry.fileName,
      entry.sourceType,
      entry.customDate,
      formatGermanDateOnly(entry.customDate),
      ...(entry.previewCards || []),
      cardHay,
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });

  const multiCardCount = allCardHistories.filter((c) => c.occurrenceCount > 1).length;
  const manualCardHistoryCount = allCardHistories.filter((c) => c.hasManualPrice).length;
  const buyInCardHistoryCount = allCardHistories.filter((c) => c.latestBuyIn !== null).length;

  const filteredCardHistories = allCardHistories.filter((card) => {
    if (csvCardHistoryFilter === 'multi' && card.occurrenceCount < 2) return false;
    if (csvCardHistoryFilter === 'manual' && !card.hasManualPrice) return false;
    if (csvCardHistoryFilter === 'buyin' && card.latestBuyIn === null) return false;
    if (!q) return true;
    const occHay = card.occurrences.map((o) => `${o.displayName} ${o.customDate}`).join(' ');
    const hay = [card.name, card.nameEn, card.code, card.set, card.tcg, occHay].join(' ').toLowerCase();
    return hay.includes(q);
  });

  const wrapper = document.createElement('div');
  wrapper.className = 'dashboard-content csv-history-view';
  wrapper.innerHTML = `
    <div class="glass-panel bulk-scan-container">
      <div class="history-header-row">
        <div>
          <h2 class="history-section-title">
            <svg style="width: 22px; height: 22px; color: #a1a1aa;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            CSV-Verlauf
          </h2>
          <p class="history-section-subtitle">
            Doppelklick auf eine CSV öffnet alle enthaltenen Karten mit den damals hinterlegten Stream-Preisen – oder wechsle direkt in den Karten-Verlauf.
          </p>
        </div>
        <div class="history-header-actions">
          <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-csv-history-sync">
            <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Cloud-Sync
          </button>
          <button type="button" class="shadcn-btn shadcn-btn-primary" id="btn-csv-history-goto-bulk">
            <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
            </svg>
            Neue CSV importieren
          </button>
        </div>
      </div>

      <div class="bulk-pipeline-summary" style="grid-template-columns: repeat(4, minmax(0, 1fr));">
        <div class="bulk-kpi-card">
          <span class="bulk-kpi-eyebrow">Einträge gesamt</span>
          <span class="bulk-kpi-value">${allEntries.length}</span>
          <span class="bulk-kpi-sub">${streamCount > 0 ? `${streamCount} abgeschlossene Streams` : 'im Verlauf gespeichert'}</span>
        </div>
        <div class="bulk-kpi-card is-primary">
          <span class="bulk-kpi-eyebrow">Heruntergeladen</span>
          <span class="bulk-kpi-value is-success">${downloadCount}</span>
          <span class="bulk-kpi-sub">Whatnot / Standard Exports</span>
        </div>
        <div class="bulk-kpi-card">
          <span class="bulk-kpi-eyebrow">Hochgeladen</span>
          <span class="bulk-kpi-value">${uploadCount}</span>
          <span class="bulk-kpi-sub">Bulk Scan Uploads</span>
        </div>
        <div class="bulk-kpi-card">
          <span class="bulk-kpi-eyebrow">Einzigartige Karten</span>
          <span class="bulk-kpi-value">${allCardHistories.length}</span>
          <span class="bulk-kpi-sub">${totalCardsTracked} Positionen über alle CSVs</span>
        </div>
      </div>

      <div class="csv-view-mode-bar">
        <div class="csv-view-mode-tabs" role="tablist" aria-label="Ansicht im CSV-Verlauf">
          <button type="button" role="tab" class="csv-view-mode-btn ${csvHistoryViewMode === 'csvs' ? 'active' : ''}" data-csv-view-mode="csvs" aria-selected="${csvHistoryViewMode === 'csvs'}">
            <svg width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            <span>CSV-Liste</span>
            <span class="bulk-filter-count">${allEntries.length}</span>
          </button>
          <button type="button" role="tab" class="csv-view-mode-btn ${csvHistoryViewMode === 'cards' ? 'active' : ''}" data-csv-view-mode="cards" aria-selected="${csvHistoryViewMode === 'cards'}">
            <svg width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M7 7h10M7 12h10m-7 5h7M4 7h.01M4 12h.01M4 17h.01" />
            </svg>
            <span>Karten-Verlauf</span>
            <span class="bulk-filter-count">${allCardHistories.length}</span>
          </button>
        </div>
      </div>

      <div class="history-toolbar">
        ${
          csvHistoryViewMode === 'csvs'
            ? `
              <div class="bulk-filter-group" role="group" aria-label="CSV-Verlauf filtern">
                <button type="button" class="bulk-filter-pill ${csvHistoryFilter === 'all' ? 'active' : ''}" data-csv-filter="all" aria-pressed="${csvHistoryFilter === 'all'}">
                  <span>Alle</span>
                  <span class="bulk-filter-count">${allEntries.length}</span>
                </button>
                <button type="button" class="bulk-filter-pill ${csvHistoryFilter === 'stream' ? 'active' : ''}" data-csv-filter="stream" aria-pressed="${csvHistoryFilter === 'stream'}">
                  <span>Streams</span>
                  <span class="bulk-filter-count">${streamCount}</span>
                </button>
                <button type="button" class="bulk-filter-pill ${csvHistoryFilter === 'download' ? 'active' : ''}" data-csv-filter="download" aria-pressed="${csvHistoryFilter === 'download'}">
                  <span>Heruntergeladen</span>
                  <span class="bulk-filter-count">${downloadCount}</span>
                </button>
                <button type="button" class="bulk-filter-pill ${csvHistoryFilter === 'upload' ? 'active' : ''}" data-csv-filter="upload" aria-pressed="${csvHistoryFilter === 'upload'}">
                  <span>Hochgeladen</span>
                  <span class="bulk-filter-count">${uploadCount}</span>
                </button>
              </div>
            `
            : `
              <div class="bulk-filter-group" role="group" aria-label="Karten-Verlauf filtern">
                <button type="button" class="bulk-filter-pill ${csvCardHistoryFilter === 'all' ? 'active' : ''}" data-card-history-filter="all" aria-pressed="${csvCardHistoryFilter === 'all'}">
                  <span>Alle Karten</span>
                  <span class="bulk-filter-count">${allCardHistories.length}</span>
                </button>
                <button type="button" class="bulk-filter-pill ${csvCardHistoryFilter === 'multi' ? 'active' : ''}" data-card-history-filter="multi" aria-pressed="${csvCardHistoryFilter === 'multi'}">
                  <span>Mehrfach (2+)</span>
                  <span class="bulk-filter-count">${multiCardCount}</span>
                </button>
                <button type="button" class="bulk-filter-pill ${csvCardHistoryFilter === 'manual' ? 'active' : ''}" data-card-history-filter="manual" aria-pressed="${csvCardHistoryFilter === 'manual'}">
                  <span>Manuell</span>
                  <span class="bulk-filter-count">${manualCardHistoryCount}</span>
                </button>
                ${
                  buyInCardHistoryCount > 0
                    ? `
                      <button type="button" class="bulk-filter-pill ${csvCardHistoryFilter === 'buyin' ? 'active' : ''}" data-card-history-filter="buyin" aria-pressed="${csvCardHistoryFilter === 'buyin'}">
                        <span>Mit EK</span>
                        <span class="bulk-filter-count">${buyInCardHistoryCount}</span>
                      </button>
                    `
                    : ''
                }
              </div>
            `
        }

        <div class="history-search-box">
          <input
            type="search"
            id="csv-history-search-input"
            class="history-search-input"
            placeholder="${
              csvHistoryViewMode === 'csvs'
                ? 'Nach Name, Datei, Datum oder beliebiger Karte suchen...'
                : 'Nach Karte, Code, Set oder Stream suchen...'
            }"
            value="${escapeHtmlText(csvHistorySearch)}"
            aria-label="CSV-Verlauf durchsuchen"
          />
        </div>
      </div>

      <div id="csv-history-list" class="csv-history-list">
        ${
          csvHistoryViewMode === 'cards'
            ? renderCsvCardHistoryListHtml(filteredCardHistories)
            : filteredEntries.length === 0
              ? `
                <div class="history-empty-state">
                  <svg style="width: 44px; height: 44px; color: #71717a; margin: 0 auto 12px; display: block;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                  <h3>${allEntries.length === 0 ? 'Noch keine CSVs im Verlauf' : 'Keine passenden CSV-Einträge gefunden'}</h3>
                  <p>${
                    allEntries.length === 0
                      ? 'Sobald du im Tab „Bulk Scan / CSV“ eine CSV hochlädst oder herunterlädst, wird sie hier automatisch mit Datum und Kartenpreisen gespeichert.'
                      : 'Passe den Suchbegriff oder Filter an, um deine Einträge anzuzeigen.'
                  }</p>
                </div>
              `
              : filteredEntries
                  .map((entry) => {
                    const isEditing = editingCsvHistoryId === entry.id;
                    const isStream = entry.actionType === 'stream';
                    const isDownload = entry.actionType === 'download';
                    const cardTypeClass = isStream ? 'is-stream' : isDownload ? 'is-download' : 'is-upload';
                    const cardTypeLabel = isStream ? 'Stream' : isDownload ? 'Heruntergeladen' : 'Hochgeladen';
                    const uploadedStr = formatGermanDateTime(entry.uploadedAt);
                    const downloadedStr = formatGermanDateTime(entry.downloadedAt);
                    const customDateFormatted = formatGermanDateOnly(entry.customDate);
                    const summary = entrySummaryMap.get(entry.id) || { cards: [], pricedCount: 0, manualCount: 0, soldCount: 0, totalVal: 0, totalSoldVal: 0 };
                    const canOpenDetail = summary.cards.length > 0 || entry.hasCards || entry.hasContent;

                    return `
                      <article class="csv-history-card ${cardTypeClass} ${canOpenDetail ? 'is-inspectable' : ''}" data-entry-id="${escapeHtmlText(entry.id)}" title="${canOpenDetail ? 'Doppelklick zum Öffnen der Karten, Preise & Bewertungen' : ''}">
                        <div class="csv-history-card-main">
                          <div class="csv-history-top-row">
                            <div class="csv-history-title-wrap">
                              ${
                                isEditing
                                  ? `
                                    <div class="csv-rename-inline">
                                      <input
                                        type="text"
                                        class="csv-rename-input"
                                        data-rename-input="${escapeHtmlText(entry.id)}"
                                        value="${escapeHtmlText(entry.displayName)}"
                                        aria-label="Eintrag umbenennen"
                                      />
                                      <button type="button" class="shadcn-btn shadcn-btn-primary csv-mini-btn" data-action="save-rename" data-id="${escapeHtmlText(entry.id)}">Speichern</button>
                                      <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" data-action="cancel-rename" data-id="${escapeHtmlText(entry.id)}">Abbrechen</button>
                                    </div>
                                  `
                                  : `
                                    <div class="csv-title-line">
                                      <h3 class="csv-entry-title">${escapeHtmlText(entry.displayName)}</h3>
                                      <span class="csv-type-pill ${cardTypeClass}">
                                        ${cardTypeLabel}
                                      </span>
                                      <span class="csv-source-pill">${escapeHtmlText(entry.sourceType)}</span>
                                      <span class="csv-count-pill">${entry.cardCount} Karten</span>
                                      ${
                                        summary.soldCount > 0
                                          ? `<span class="csv-detail-sold-pill">${summary.soldCount} verkauft · ${escapeHtmlText(formatBulkEuro(summary.totalSoldVal))}</span>`
                                          : ''
                                      }
                                      ${
                                        summary.pricedCount > 0
                                          ? `<span class="csv-value-pill">CM ${escapeHtmlText(formatBulkEuro(summary.totalVal))}</span>`
                                          : ''
                                      }
                                      ${
                                        summary.manualCount > 0
                                          ? `<span class="csv-price-source-pill is-manual">${summary.manualCount} manuell</span>`
                                          : ''
                                      }
                                    </div>
                                    <div class="csv-filename-sub" title="Original-Dateiname bleibt unverändert">
                                      Datei: <code>${escapeHtmlText(entry.fileName)}</code>
                                      ${
                                        canOpenDetail
                                          ? `<span class="csv-dblclick-hint">· Doppelklick für Karten, Preise &amp; Gut/Schlecht</span>`
                                          : ''
                                      }
                                    </div>
                                  `
                              }
                            </div>

                            <div class="csv-history-actions">
                              ${
                                canOpenDetail
                                  ? `
                                    <button type="button" class="shadcn-btn shadcn-btn-primary csv-mini-btn" data-action="open-detail" data-id="${escapeHtmlText(entry.id)}" title="Alle Karten & hinterlegte Preise ansehen">
                                      <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                                        <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h10" />
                                      </svg>
                                      Karten
                                    </button>
                                  `
                                  : ''
                              }
                              ${
                                entry.hasContent
                                  ? `
                                    <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" data-action="download" data-id="${escapeHtmlText(entry.id)}" title="CSV erneut herunterladen">
                                      <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                                        <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                                      </svg>
                                      CSV
                                    </button>
                                    <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" data-action="load-bulk" data-id="${escapeHtmlText(entry.id)}" title="CSV im Bulk Scan öffnen">
                                      In Bulk Scan
                                    </button>
                                  `
                                  : ''
                              }
                              ${
                                !isEditing
                                  ? `
                                    <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" data-action="start-rename" data-id="${escapeHtmlText(entry.id)}" title="Eintrag umbenennen">
                                      Umbenennen
                                    </button>
                                  `
                                  : ''
                              }
                              <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn csv-btn-danger" data-action="delete" data-id="${escapeHtmlText(entry.id)}" title="Eintrag entfernen" aria-label="Eintrag löschen">
                                ✕
                              </button>
                            </div>
                          </div>

                          <div class="csv-meta-grid">
                            <div class="csv-meta-item">
                              <span class="csv-meta-label">Hochgeladen am</span>
                              <span class="csv-meta-value">${escapeHtmlText(uploadedStr)}</span>
                            </div>
                            ${
                              entry.downloadedAt
                                ? `
                                  <div class="csv-meta-item">
                                    <span class="csv-meta-label">Heruntergeladen am</span>
                                    <span class="csv-meta-value">${escapeHtmlText(downloadedStr)}</span>
                                  </div>
                                `
                                : ''
                            }
                            <div class="csv-meta-item is-date-assign">
                              <label class="csv-meta-label" for="csv-date-${escapeHtmlText(entry.id)}">
                                Zugewiesenes Datum (Eintrag)
                              </label>
                              <div class="csv-date-control-row">
                                <input
                                  type="date"
                                  id="csv-date-${escapeHtmlText(entry.id)}"
                                  class="csv-date-input"
                                  data-date-id="${escapeHtmlText(entry.id)}"
                                  min="2000-01-01"
                                  max="2099-12-31"
                                  value="${escapeHtmlText(entry.customDate || '')}"
                                />
                                ${
                                  customDateFormatted
                                    ? `
                                      <span class="csv-assigned-date-badge">${escapeHtmlText(customDateFormatted)}</span>
                                      <button type="button" class="csv-date-clear-btn" data-action="clear-date" data-id="${escapeHtmlText(entry.id)}" title="Datum entfernen" aria-label="Zugewiesenes Datum entfernen">✕</button>
                                    `
                                    : `<span class="csv-date-hint">Optional zuweisen</span>`
                                }
                              </div>
                            </div>
                          </div>

                          ${
                            summary.cards.length > 0
                              ? `
                                <div class="csv-preview-chips">
                                  ${summary.cards
                                    .slice(0, 5)
                                    .map((c) => `
                                      <span class="csv-preview-chip">
                                        ${escapeHtmlText(c.name)}
                                        ${c.price !== null ? `<strong class="csv-preview-chip-price">${escapeHtmlText(formatBulkEuro(c.price))}</strong>` : ''}
                                      </span>
                                    `)
                                    .join('')}
                                  ${
                                    summary.cards.length > 5
                                      ? `<button type="button" class="csv-preview-chip is-more is-clickable" data-action="open-detail" data-id="${escapeHtmlText(entry.id)}">+${summary.cards.length - 5} weitere ansehen</button>`
                                      : ''
                                  }
                                </div>
                              `
                              : entry.previewCards && entry.previewCards.length > 0
                                ? `
                                  <div class="csv-preview-chips">
                                    ${entry.previewCards
                                      .slice(0, 5)
                                      .map((c) => `<span class="csv-preview-chip">${escapeHtmlText(c)}</span>`)
                                      .join('')}
                                    ${
                                      entry.cardCount > entry.previewCards.length
                                        ? `<span class="csv-preview-chip is-more">+${entry.cardCount - entry.previewCards.length} weitere</span>`
                                        : ''
                                    }
                                  </div>
                                `
                                : ''
                          }
                        </div>
                      </article>
                    `;
                  })
                  .join('')
        }
      </div>
    </div>
  `;

  container.appendChild(wrapper);

  // Sync button
  wrapper.querySelector('#btn-csv-history-sync')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await pullCsvHistoryFromCloud(currentUser?.id);
      updateDashboardTabCounts();
      renderCsvHistoryTab(container);
      showToast('CSV-Verlauf aus der Cloud synchronisiert.');
    } finally {
      btn.disabled = false;
    }
  });

  wrapper.querySelector('#btn-csv-history-goto-bulk')?.addEventListener('click', () => {
    navigate('/bulk-scan');
  });

  // View mode tabs (CSVs vs Karten-Verlauf)
  wrapper.querySelectorAll('[data-csv-view-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      csvHistoryViewMode = btn.getAttribute('data-csv-view-mode') || 'csvs';
      csvCardHistoryLimit = 80;
      renderCsvHistoryTab(container);
    });
  });

  // Filter buttons (CSVs mode)
  wrapper.querySelectorAll('[data-csv-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      csvHistoryFilter = btn.getAttribute('data-csv-filter') || 'all';
      renderCsvHistoryTab(container);
    });
  });

  // Filter buttons (Cards mode)
  wrapper.querySelectorAll('[data-card-history-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      csvCardHistoryFilter = btn.getAttribute('data-card-history-filter') || 'all';
      csvCardHistoryLimit = 80;
      renderCsvHistoryTab(container);
    });
  });

  // Search input
  const searchInp = wrapper.querySelector('#csv-history-search-input');
  if (searchInp) {
    searchInp.addEventListener('input', (e) => {
      csvHistorySearch = e.target.value;
      csvCardHistoryLimit = 80;
      const cursorPos = e.target.selectionStart;
      renderCsvHistoryTab(container);
      const nextInp = container.querySelector('#csv-history-search-input');
      if (nextInp) {
        nextInp.focus();
        if (typeof cursorPos === 'number') {
          nextInp.setSelectionRange(cursorPos, cursorPos);
        }
      }
    });
  }

  // Focus active rename input
  if (editingCsvHistoryId) {
    const activeRenameInput = wrapper.querySelector(`[data-rename-input="${CSS.escape(editingCsvHistoryId)}"]`);
    if (activeRenameInput) {
      activeRenameInput.focus();
      activeRenameInput.select();
      activeRenameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          updateCsvHistoryEntry(currentUser?.id, editingCsvHistoryId, {
            displayName: activeRenameInput.value,
          });
          editingCsvHistoryId = null;
          renderCsvHistoryTab(container);
          showToast('CSV-Eintrag umbenannt.');
        } else if (e.key === 'Escape') {
          e.preventDefault();
          editingCsvHistoryId = null;
          renderCsvHistoryTab(container);
        }
      });
    }
  }

  const isValidAssignedDate = (v) =>
    v === '' || /^(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v);

  const syncDateRowUi = (inp, id, val) => {
    const row = inp.closest('.csv-date-control-row');
    if (!row) return;
    row.querySelectorAll('.csv-assigned-date-badge, .csv-date-clear-btn, .csv-date-hint').forEach((el) => el.remove());

    const formatted = formatGermanDateOnly(val);
    if (formatted) {
      const badge = document.createElement('span');
      badge.className = 'csv-assigned-date-badge';
      badge.textContent = formatted;

      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'csv-date-clear-btn';
      clearBtn.setAttribute('data-action', 'clear-date');
      clearBtn.setAttribute('data-id', id);
      clearBtn.title = 'Datum entfernen';
      clearBtn.setAttribute('aria-label', 'Zugewiesenes Datum entfernen');
      clearBtn.textContent = '✕';

      row.appendChild(badge);
      row.appendChild(clearBtn);
    } else {
      const hint = document.createElement('span');
      hint.className = 'csv-date-hint';
      hint.textContent = 'Optional zuweisen';
      row.appendChild(hint);
    }
  };

  // Date assignment inputs (updates in-place so typing a 4-digit year never drops focus)
  wrapper.querySelectorAll('.csv-date-input').forEach((inp) => {
    const id = inp.getAttribute('data-date-id');
    let lastSavedVal = inp.value || '';

    const commitDate = (rawVal, { forceToast = false } = {}) => {
      const val = rawVal || '';
      if (!isValidAssignedDate(val)) return;
      if (val === lastSavedVal && !forceToast) return;

      lastSavedVal = val;
      updateCsvHistoryEntry(currentUser?.id, id, { customDate: val });
      syncDateRowUi(inp, id, val);
      showToast(val ? `Datum ${formatGermanDateOnly(val)} zugewiesen.` : 'Zugewiesenes Datum entfernt.');
    };

    inp.addEventListener('change', (e) => {
      commitDate(e.target.value || '');
    });

    inp.addEventListener('blur', (e) => {
      commitDate(e.target.value || '');
    });

    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        commitDate(inp.value || '');
        inp.blur();
      }
    });
  });

  // Delegated card actions & double-click handler
  const listEl = wrapper.querySelector('#csv-history-list');
  if (listEl) {
    // Double-click on a CSV entry card opens the per-card price detail dialog
    listEl.addEventListener('dblclick', (e) => {
      const cardEl = e.target.closest('.csv-history-card[data-entry-id]');
      if (!cardEl) return;
      if (e.target.closest('button, input, label, a, select, textarea, .csv-rename-inline, .csv-date-control-row')) {
        return;
      }
      const id = cardEl.getAttribute('data-entry-id');
      if (!id || editingCsvHistoryId === id) return;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {}
      openCsvHistoryDetailModal(id);
    });

    listEl.addEventListener('click', (e) => {
      // Inline Gut/Schlecht vote inside Karten-Verlauf
      const cardHistoryVoteBtn = e.target.closest('[data-csv-vote][data-vote-card-key]');
      if (cardHistoryVoteBtn) {
        const vote = cardHistoryVoteBtn.getAttribute('data-csv-vote');
        const cardKey = cardHistoryVoteBtn.getAttribute('data-vote-card-key');
        const targetCard = filteredCardHistories.find((c) => c.key === cardKey);
        if (targetCard && (vote === 'up' || vote === 'down')) {
          const ratingObj = toRatingCardFromSnapshot({
            ...targetCard,
            price: targetCard.latestPrice,
            cmPrice: targetCard.latestPrice,
          });
          const res = setCardVote(currentUser?.id, ratingObj, vote, { toggleSame: true });
          updateDashboardTabCounts();
          const label = res.entry?.nameDe || targetCard.name || 'Karte';
          if (res.action === 'removed') {
            showToast(`Bewertung für „${label}“ entfernt.`);
          } else if (res.vote === 'up') {
            showToast(`👍 „${label}“ als Gut gespeichert (Kenzo Sync aktiv).`);
          } else if (res.vote === 'down') {
            showToast(`👎 „${label}“ als Schlecht gespeichert (Kenzo Sync aktiv).`);
          }
          renderCsvHistoryTab(container);
        }
        return;
      }

      // Load more cards in Karten-Verlauf
      const loadMoreBtn = e.target.closest('#btn-card-history-load-more');
      if (loadMoreBtn) {
        csvCardHistoryLimit += 80;
        renderCsvHistoryTab(container);
        return;
      }

      // Open image lightbox from Karten-Verlauf
      const thumbBtn = e.target.closest('[data-card-history-img]');
      if (thumbBtn) {
        openCsvDetailImageLightbox(
          thumbBtn.getAttribute('data-card-history-img'),
          thumbBtn.getAttribute('data-card-history-title') || 'Kartenbild'
        );
        return;
      }

      // Jump from a stream chip in Karten-Verlauf directly into that CSV detail modal
      const jumpChip = e.target.closest('[data-open-csv-entry]');
      if (jumpChip) {
        const targetEntryId = jumpChip.getAttribute('data-open-csv-entry');
        const targetCardKey = jumpChip.getAttribute('data-highlight-card') || '';
        if (targetEntryId) {
          openCsvHistoryDetailModal(targetEntryId, { highlightCardKey: targetCardKey });
        }
        return;
      }

      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id');
      const entry = getCsvHistoryEntries().find((item) => item.id === id);
      if (!entry) return;

      if (action === 'open-detail') {
        openCsvHistoryDetailModal(id);
      } else if (action === 'download') {
        if (downloadCsvHistoryEntry(entry)) {
          showToast(`"${entry.displayName}" wird heruntergeladen...`);
        } else {
          showToast('CSV-Inhalt für diesen Eintrag nicht mehr lokal gespeichert.', 'error');
        }
      } else if (action === 'load-bulk') {
        if (!entry.csvContent) {
          showToast('CSV-Inhalt nicht verfügbar.', 'error');
          return;
        }
        pendingBulkCsvImport = {
          csvText: entry.csvContent,
          fileName: entry.fileName,
          uploadedAt: entry.uploadedAt || entry.createdAt,
        };
        navigate('/bulk-scan');
      } else if (action === 'start-rename') {
        editingCsvHistoryId = id;
        renderCsvHistoryTab(container);
      } else if (action === 'cancel-rename') {
        editingCsvHistoryId = null;
        renderCsvHistoryTab(container);
      } else if (action === 'save-rename') {
        const inp = wrapper.querySelector(`[data-rename-input="${CSS.escape(id)}"]`);
        if (inp) {
          updateCsvHistoryEntry(currentUser?.id, id, { displayName: inp.value });
          editingCsvHistoryId = null;
          renderCsvHistoryTab(container);
          showToast('CSV-Eintrag umbenannt.');
        }
      } else if (action === 'clear-date') {
        updateCsvHistoryEntry(currentUser?.id, id, { customDate: '' });
        renderCsvHistoryTab(container);
        showToast('Zugewiesenes Datum entfernt.');
      } else if (action === 'delete') {
        if (confirm(`Eintrag "${entry.displayName}" aus dem CSV-Verlauf entfernen?`)) {
          deleteCsvHistoryEntry(currentUser?.id, id);
          if (editingCsvHistoryId === id) editingCsvHistoryId = null;
          updateDashboardTabCounts();
          renderCsvHistoryTab(container);
          showToast('Eintrag aus dem CSV-Verlauf gelöscht.');
        }
      }
    });
  }
}

function renderCsvCardHistoryListHtml(filteredCards) {
  if (!filteredCards || filteredCards.length === 0) {
    return `
      <div class="history-empty-state">
        <svg style="width: 44px; height: 44px; color: #71717a; margin: 0 auto 12px; display: block;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M7 7h10M7 12h10m-7 5h7M4 7h.01M4 12h.01M4 17h.01" />
        </svg>
        <h3>Keine passenden Karten im Verlauf</h3>
        <p>Passe den Filter oder Suchbegriff an, oder importiere eine CSV im Bulk Scan.</p>
      </div>
    `;
  }

  const slice = filteredCards.slice(0, csvCardHistoryLimit);
  const cardsHtml = slice
    .map((card) => {
      const safeThumb = card.imageUrl ? getProxiedImageSrc(card.imageUrl) || card.imageUrl : null;
      const showRange =
        card.minPrice !== null &&
        card.maxPrice !== null &&
        Math.abs(card.maxPrice - card.minPrice) >= 0.01;

      const occChipsHtml = card.occurrences
        .map((occ) => {
          const dateLabel = occ.customDate
            ? formatGermanDateOnly(occ.customDate)
            : formatGermanDateTime(occ.effectiveIsoDate);
          return `
            <button
              type="button"
              class="csv-card-occ-chip"
              data-open-csv-entry="${escapeHtmlText(occ.entryId)}"
              data-highlight-card="${escapeHtmlText(card.key)}"
              title="CSV „${escapeHtmlText(occ.displayName)}“ mit dieser Karte öffnen"
            >
              <span class="csv-card-occ-date">${escapeHtmlText(dateLabel)}</span>
              <span class="csv-card-occ-name">${escapeHtmlText(occ.displayName)}</span>
              <span class="csv-card-occ-price ${occ.price === null ? 'is-empty' : ''} ${occ.priceSource === 'manual' ? 'is-manual' : ''}">
                ${occ.price !== null ? escapeHtmlText(formatBulkEuro(occ.price)) : '—'}
              </span>
              ${renderCsvPriceSourceBadge(occ.priceSource)}
              ${occ.buyInPrice !== null ? `<span class="csv-detail-ek-pill">EK ${escapeHtmlText(formatBulkEuro(occ.buyInPrice))}</span>` : ''}
              ${occ.soldPrice !== null ? `<span class="csv-detail-sold-pill">Verkauft ${escapeHtmlText(formatBulkEuro(occ.soldPrice))}</span>` : ''}
            </button>
          `;
        })
        .join('');

      return `
        <article class="csv-card-history-item">
          <div class="csv-card-history-top">
            <div class="csv-card-history-identity">
              ${
                safeThumb
                  ? `<button type="button" class="csv-detail-thumb-btn" data-card-history-img="${escapeHtmlText(card.imageUrl)}" data-card-history-title="${escapeHtmlText(card.name)}" aria-label="Bild von ${escapeHtmlText(card.name)} vergrößern">
                       <img src="${escapeHtmlText(safeThumb)}" alt="" class="csv-detail-thumb" loading="lazy" />
                     </button>`
                  : `<div class="csv-detail-thumb-placeholder" aria-hidden="true">${escapeHtmlText((card.name || 'K').slice(0, 2).toUpperCase())}</div>`
              }
              <div class="csv-card-history-info">
                <div class="csv-card-history-name-row">
                  <h3 class="csv-card-history-name">${escapeHtmlText(card.name)}</h3>
                  <span class="csv-count-pill">${card.occurrenceCount}× im Verlauf</span>
                </div>
                <div class="csv-detail-card-sub">
                  ${card.code ? `<code class="csv-detail-code">${escapeHtmlText(card.code)}</code>` : ''}
                  ${card.set ? `<span class="csv-detail-set">${escapeHtmlText(card.set)}</span>` : ''}
                  ${card.nameEn ? `<span class="csv-detail-set">${escapeHtmlText(card.nameEn)}</span>` : ''}
                </div>
              </div>
            </div>

            <div class="csv-card-history-price-summary">
              <div class="csv-detail-price-wrap">
                <span class="csv-detail-price-val ${card.latestPrice === null ? 'is-empty' : ''} ${card.latestPriceSource === 'manual' ? 'is-manual' : ''}">
                  ${card.latestPrice !== null ? escapeHtmlText(formatBulkEuro(card.latestPrice)) : '—'}
                </span>
                ${renderCsvPriceSourceBadge(card.latestPriceSource)}
                ${
                  card.latestPrice !== null && card.previousPrice !== null
                    ? formatCsvHistoryDeltaBadge(card.latestPrice, card.previousPrice)
                    : ''
                }
              </div>
              <div class="csv-card-history-range">
                ${
                  showRange
                    ? `Spanne: ${escapeHtmlText(formatBulkEuro(card.minPrice))} – ${escapeHtmlText(formatBulkEuro(card.maxPrice))}`
                    : card.latestBuyIn !== null
                      ? `Letzter EK: ${escapeHtmlText(formatBulkEuro(card.latestBuyIn))}`
                      : 'Letzter hinterlegter CM-Preis'
                }
              </div>
              ${renderCsvInlineVoteGroupHtml(
                { ...card, price: card.latestPrice, cmPrice: card.latestPrice },
                'data-vote-card-key',
                card.key
              )}
            </div>
          </div>

          <div class="csv-card-occ-list">
            ${occChipsHtml}
          </div>
        </article>
      `;
    })
    .join('');

  const remaining = filteredCards.length - slice.length;
  const loadMoreHtml =
    remaining > 0
      ? `
        <div class="csv-card-history-more-wrap">
          <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-card-history-load-more">
            Weitere ${Math.min(80, remaining)} von ${remaining} Karten anzeigen
          </button>
        </div>
      `
      : '';

  return cardsHtml + loadMoreHtml;
}

// RENDER: Bewertungen Tab (Upvotes / Favoriten & Downvotes – synchronisiert mit Kenzo Tool)
function renderRatingsTab(container) {
  container.innerHTML = '';

  const upvotes = getRatingsByVote('up');
  const downvotes = getRatingsByVote('down');
  const activeList = activeRatingsSubTab === 'down' ? downvotes : upvotes;

  const q = (ratingsSearchQuery || '').toLowerCase().trim();
  const filtered = activeList.filter((item) => {
    if (!q) return true;
    const hay = [
      item.nameDe,
      item.nameEn,
      item.rawName,
      item.setName,
      item.setCode,
      item.cardNumber,
      item.cardCode,
      item.tcg,
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });

  const wrapper = document.createElement('div');
  wrapper.className = 'dashboard-content ratings-view';
  wrapper.innerHTML = `
    <div class="glass-panel bulk-scan-container">
      <div class="history-header-row">
        <div>
          <h2 class="history-section-title">
            <svg style="width: 22px; height: 22px; color: #4ade80;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M14 9V5a3 3 0 00-3-3l-4 9v11h11.28a2 2 0 002-1.7l1.38-9a2 2 0 00-2-2.3H14zM7 22H4a2 2 0 01-2-2v-7a2 2 0 012-2h3" />
            </svg>
            Karten-Bewertungen (Upvotes &amp; Downvotes)
          </h2>
          <p class="history-section-subtitle">
            Alle im Stream Overlay bewerteten Karten ohne Duplikate – automatisch mit deinem <strong>Kenzo Tool</strong> über Supabase synchronisiert.
          </p>
        </div>
        <div class="history-header-actions">
          <span class="ratings-kenzo-sync-pill" title="Änderungen werden live an Supabase & das Kenzo Tool gesendet">
            <span class="ratings-sync-dot" aria-hidden="true"></span>
            Kenzo Sync aktiv
          </span>
          <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-ratings-sync">
            <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Aktualisieren
          </button>
        </div>
      </div>

      <div class="ratings-toolbar">
        <div class="ratings-subtabs" role="tablist" aria-label="Bewertungslisten">
          <button
            type="button"
            role="tab"
            id="tab-ratings-up"
            class="ratings-subtab is-up"
            aria-selected="${activeRatingsSubTab === 'up' ? 'true' : 'false'}"
            data-ratings-tab="up"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M7 10v12" />
              <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
            </svg>
            <span>Upvotes / Favoriten</span>
            <span class="ratings-subtab-count">${upvotes.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="tab-ratings-down"
            class="ratings-subtab is-down"
            aria-selected="${activeRatingsSubTab === 'down' ? 'true' : 'false'}"
            data-ratings-tab="down"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M17 14V2" />
              <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
            </svg>
            <span>Downvotes</span>
            <span class="ratings-subtab-count">${downvotes.length}</span>
          </button>
        </div>

        <div class="history-search-box">
          <input
            type="search"
            id="ratings-search-input"
            class="history-search-input"
            placeholder="Karte, Set oder Nummer suchen (z. B. Pikachu S12a)..."
            value="${escapeHtmlText(ratingsSearchQuery)}"
            aria-label="Bewertete Karten durchsuchen"
          />
        </div>
      </div>

      <div
        role="tabpanel"
        aria-labelledby="${activeRatingsSubTab === 'down' ? 'tab-ratings-down' : 'tab-ratings-up'}"
        id="ratings-grid-panel"
      >
        ${
          filtered.length === 0
            ? `
              <div class="history-empty-state">
                <svg style="width: 44px; height: 44px; color: ${activeRatingsSubTab === 'down' ? '#f87171' : '#4ade80'}; opacity: 0.7; margin: 0 auto 12px; display: block;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" viewBox="0 0 24 24">
                  ${
                    activeRatingsSubTab === 'down'
                      ? `<path stroke-linecap="round" stroke-linejoin="round" d="M17 14V2M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />`
                      : `<path stroke-linecap="round" stroke-linejoin="round" d="M7 10v12M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />`
                  }
                </svg>
                <h3>${
                  activeList.length === 0
                    ? activeRatingsSubTab === 'down'
                      ? 'Noch keine Downvotes vorhanden'
                      : 'Noch keine Upvotes / Favoriten vorhanden'
                    : 'Keine passenden Karten gefunden'
                }</h3>
                <p>${
                  activeList.length === 0
                    ? 'Tippe im Stream Overlay auf den grünen Daumen hoch oder roten Daumen runter — jede Karte wird hier eindeutig gespeichert und mit dem Kenzo Tool abgeglichen.'
                    : 'Versuche einen anderen Suchbegriff.'
                }</p>
              </div>
            `
            : `
              <div class="ratings-cards-grid" id="ratings-cards-grid">
                ${filtered
                  .map((entry) => {
                    const imgSrc = getProxiedImageSrc(entry.imageUrl);
                    const cmUrl = buildRatingCardmarketUrl(entry);
                    const isUp = entry.vote === 'up';
                    const codeBadge =
                      entry.cardCode ||
                      [entry.setCode, entry.cardNumber].filter(Boolean).join(' ');
                    const showEnSub =
                      entry.nameEn &&
                      entry.nameEn.toLowerCase() !== (entry.nameDe || '').toLowerCase();

                    return `
                      <article class="rating-card-item ${isUp ? 'is-up' : 'is-down'}" data-rating-id="${escapeHtmlText(entry.id)}">
                        <div class="rating-card-thumb-wrap">
                          ${
                            imgSrc
                              ? `<img src="${escapeHtmlText(imgSrc)}" alt="${escapeHtmlText(entry.nameDe)}" class="rating-card-thumb" loading="lazy" onerror="this.onerror=null; this.src='/logo.png';" />`
                              : `<div class="rating-card-thumb-fallback">Kein Bild</div>`
                          }
                          <span class="rating-card-vote-pill ${isUp ? 'is-up' : 'is-down'}">
                            ${isUp ? 'Upvote' : 'Downvote'}
                          </span>
                        </div>
                        <div class="rating-card-body">
                          <div class="rating-card-title">${escapeHtmlText(entry.nameDe || entry.rawName || 'Karte')}</div>
                          ${showEnSub ? `<div class="rating-card-sub">${escapeHtmlText(entry.nameEn)}</div>` : ''}
                          <div class="rating-card-meta-row">
                            ${codeBadge ? `<span class="rating-code-badge">${escapeHtmlText(codeBadge)}</span>` : ''}
                            ${entry.setName ? `<span class="rating-set-name" title="${escapeHtmlText(entry.setName)}">${escapeHtmlText(entry.setName)}</span>` : ''}
                          </div>
                          <div class="rating-card-date">
                            Bewertet: ${escapeHtmlText(formatGermanDateTime(entry.updatedAt || entry.ratedAt))}
                          </div>
                          <div class="rating-card-actions">
                            <button
                              type="button"
                              class="rating-action-btn ${isUp ? 'to-down' : 'to-up'}"
                              data-rating-action="switch"
                              data-rating-id="${escapeHtmlText(entry.id)}"
                              title="${isUp ? 'Zu Downvotes verschieben' : 'Zu Upvotes verschieben'}"
                            >
                              ${isUp ? 'Zu Downvotes' : 'Zu Upvotes'}
                            </button>
                            <a
                              href="${escapeHtmlText(cmUrl)}"
                              target="_blank"
                              rel="noopener noreferrer"
                              class="rating-action-btn is-link"
                              title="Auf Cardmarket öffnen"
                            >
                              CM ↗
                            </a>
                            <button
                              type="button"
                              class="rating-action-btn is-remove"
                              data-rating-action="remove"
                              data-rating-id="${escapeHtmlText(entry.id)}"
                              title="Bewertung entfernen"
                              aria-label="Bewertung für ${escapeHtmlText(entry.nameDe)} entfernen"
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      </article>
                    `;
                  })
                  .join('')}
              </div>
            `
        }
      </div>
    </div>
  `;

  container.appendChild(wrapper);

  wrapper.querySelectorAll('[data-ratings-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      activeRatingsSubTab = tabBtn.getAttribute('data-ratings-tab') === 'down' ? 'down' : 'up';
      renderRatingsTab(container);
    });
  });

  wrapper.querySelector('#btn-ratings-sync')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await pullCardRatingsFromCloud(currentUser?.id);
      updateDashboardTabCounts();
      renderRatingsTab(container);
      showToast('Bewertungen aus der Cloud aktualisiert.');
    } finally {
      btn.disabled = false;
    }
  });

  const searchInp = wrapper.querySelector('#ratings-search-input');
  if (searchInp) {
    searchInp.addEventListener('input', (e) => {
      ratingsSearchQuery = e.target.value;
      const cursorPos = e.target.selectionStart;
      renderRatingsTab(container);
      const nextInp = container.querySelector('#ratings-search-input');
      if (nextInp) {
        nextInp.focus();
        if (typeof cursorPos === 'number') {
          nextInp.setSelectionRange(cursorPos, cursorPos);
        }
      }
    });
  }

  const gridEl = wrapper.querySelector('#ratings-cards-grid');
  if (gridEl) {
    gridEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-rating-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-rating-action');
      const id = btn.getAttribute('data-rating-id');
      const entry = getAllCardRatings().find((r) => r.id === id);
      if (!entry) return;

      if (action === 'switch') {
        const nextVote = entry.vote === 'up' ? 'down' : 'up';
        setCardVote(currentUser?.id, entry, nextVote, { toggleSame: false });
        updateDashboardTabCounts();
        renderRatingsTab(container);
        showToast(
          nextVote === 'up'
            ? `"${entry.nameDe}" zu Upvotes verschoben & an Kenzo synchronisiert.`
            : `"${entry.nameDe}" zu Downvotes verschoben & an Kenzo synchronisiert.`
        );
      } else if (action === 'remove') {
        removeCardRatingById(currentUser?.id, id);
        updateDashboardTabCounts();
        renderRatingsTab(container);
        showToast(`Bewertung für "${entry.nameDe}" entfernt.`);
      }
    });
  }
}

let cardTypesSearchQuery = '';
let editingCardTypeId = null;
let confirmDeleteCardTypeId = null;

function formatBreakEvenBreakdownText(calc) {
  if (!calc) return '';
  const parts = [
    `EK ${formatBulkEuro(calc.ekNet)}`,
    `Versand ${formatBulkEuro(calc.shippingCost)} (${calc.shippingPct}%)`,
    `Gebühren ${formatBulkEuro(calc.totalFees)}`,
  ];
  if (calc.salesTax > 0) {
    parts.push(`Steuer ${formatBulkEuro(calc.salesTax)}`);
  }
  if (calc.extraFixedCost > 0) {
    parts.push(`Fix ${formatBulkEuro(calc.extraFixedCost)}`);
  }
  return parts.join(' + ');
}

// RENDER: Kartentypen Tab (/card-types)
function renderCardTypesTab(container, { focusCreateName = false } = {}) {
  container.innerHTML = '';

  if (currentUser?.id && getCardTypes().length === 0) {
    loadLocalCardTypes(currentUser.id);
  }

  const allTypes = getCardTypes();
  const whatnotSettings = loadWhatnotSettings();
  const usageMap = countCardTypeUsageAcrossHistory();

  const totalFeePct = Math.round((whatnotSettings.commissionPct + whatnotSettings.processingPct) * 100) / 100;
  const feeVatSuffix = whatnotSettings.feeVatPct > 0 ? ` (+${formatPercent(whatnotSettings.feeVatPct)} USt)` : '';
  const feesSummaryText = `${formatPercent(totalFeePct)} + ${formatBulkEuro(whatnotSettings.processingFixed)}${feeVatSuffix}`;
  const taxSummaryText = getTaxModeShortLabel(whatnotSettings);

  const q = (cardTypesSearchQuery || '').trim().toLowerCase();
  const filteredTypes = allTypes.filter((t) => {
    if (!q) return true;
    return t.name.toLowerCase().includes(q) || formatBulkEuro(t.ekNet).toLowerCase().includes(q);
  });

  const wrapper = document.createElement('div');
  wrapper.className = 'dashboard-content card-types-view';
  wrapper.innerHTML = `
    <div class="glass-panel bulk-scan-container">
      <div class="history-header-row">
        <div>
          <h2 class="history-section-title">
            <svg style="width: 22px; height: 22px; color: #f4f4f5;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M7 7h.01M3 11V5a2 2 0 012-2h6l9 9a2 2 0 010 2.828l-5.172 5.172a2 2 0 01-2.828 0L3 11z" />
            </svg>
            Kartentypen &amp; Einkaufspreis
          </h2>
          <p class="history-section-subtitle">
            EK netto je Kartentyp hinterlegen – <strong>Benötigt</strong> berechnet automatisch deinen Whatnot Break-Even inkl. ${DEFAULT_INBOUND_SHIPPING_PCT}% Versand auf EK, Gebühren &amp; Steuer.
          </p>
        </div>
        <div class="history-header-actions">
          <span class="ct-count-pill" id="ct-total-count-pill">${allTypes.length} ${allTypes.length === 1 ? 'Typ' : 'Typen'}</span>
          <button type="button" class="shadcn-btn shadcn-btn-secondary" id="btn-ct-sync">
            <svg style="width: 14px; height: 14px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Aktualisieren
          </button>
        </div>
      </div>

      <div class="ct-info-strip" aria-label="Aktive Kalkulationsbasis">
        <div class="ct-info-segments">
          <div class="ct-info-segment">
            <span class="ct-info-eyebrow">Gebühren</span>
            <span class="ct-info-value">${escapeHtmlText(feesSummaryText)}</span>
          </div>
          <div class="ct-info-segment">
            <span class="ct-info-eyebrow">Steuer</span>
            <span class="ct-info-value">${escapeHtmlText(taxSummaryText)}</span>
          </div>
          <div class="ct-info-segment">
            <span class="ct-info-eyebrow">Versand</span>
            <span class="ct-info-value">${DEFAULT_INBOUND_SHIPPING_PCT}% auf EK netto</span>
          </div>
          ${
            whatnotSettings.extraFixedCost > 0
              ? `
                <div class="ct-info-segment">
                  <span class="ct-info-eyebrow">Extra Fix</span>
                  <span class="ct-info-value">${escapeHtmlText(formatBulkEuro(whatnotSettings.extraFixedCost))}</span>
                </div>
              `
              : ''
          }
        </div>
        <button type="button" class="ct-info-link-btn" id="btn-ct-open-fee-settings">
          Gebühren ändern →
        </button>
      </div>

      <form class="ct-create-card" id="ct-create-form" novalidate aria-label="Neuen Kartentyp anlegen">
        <div class="ct-create-grid">
          <div class="ct-field">
            <label for="ct-create-name" class="ct-field-label">Kartentyp</label>
            <input
              type="text"
              id="ct-create-name"
              name="name"
              class="ct-input"
              placeholder="z. B. AR, SAR, RR 1500 Yen"
              maxlength="80"
              autocomplete="off"
              autocorrect="off"
              spellcheck="false"
              enterkeyhint="next"
              aria-describedby="ct-create-name-error"
              required
            />
            <span id="ct-create-name-error" class="ct-field-error" aria-live="polite"></span>
          </div>

          <div class="ct-field">
            <label for="ct-create-ek" class="ct-field-label">EK netto (€)</label>
            <div class="ct-currency-wrap">
              <input
                type="text"
                id="ct-create-ek"
                name="ekNet"
                class="ct-input"
                inputmode="decimal"
                placeholder="0,00"
                autocomplete="off"
                enterkeyhint="done"
                aria-describedby="ct-create-ek-error"
                required
              />
              <span class="ct-currency-suffix" aria-hidden="true">€</span>
            </div>
            <span id="ct-create-ek-error" class="ct-field-error" aria-live="polite"></span>
          </div>

          <div class="ct-preview-box" aria-live="polite">
            <span class="ct-preview-eyebrow">Benötigt (Break-Even)</span>
            <span class="ct-preview-val is-empty" id="ct-create-preview-val">—</span>
          </div>

          <div class="ct-submit-wrap">
            <button type="submit" class="shadcn-btn shadcn-btn-primary ct-submit-btn" id="btn-ct-create-submit">
              Hinzufügen
            </button>
          </div>
        </div>
        <div class="ct-breakdown-line" id="ct-create-breakdown">
          Gib EK netto ein, um deinen Mindestpreis inkl. ${DEFAULT_INBOUND_SHIPPING_PCT}% Versand, Gebühren &amp; Steuer live zu sehen.
        </div>
      </form>

      ${
        allTypes.length >= 4
          ? `
            <search class="ct-search-row">
              <input
                type="search"
                id="ct-search-input"
                class="history-search-input"
                placeholder="Kartentyp oder EK suchen (z. B. RR, SAR)..."
                value="${escapeHtmlText(cardTypesSearchQuery)}"
                aria-label="Kartentypen durchsuchen"
              />
            </search>
          `
          : ''
      }

      ${
        allTypes.length === 0
          ? `
            <div class="history-empty-state">
              <svg style="width: 44px; height: 44px; color: #71717a; opacity: 0.75; margin: 0 auto 12px; display: block;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M7 7h.01M3 11V5a2 2 0 012-2h6l9 9a2 2 0 010 2.828l-5.172 5.172a2 2 0 01-2.828 0L3 11z" />
              </svg>
              <h3>Noch keine Kartentypen angelegt</h3>
              <p>
                Lege oben deinen ersten Kartentyp mit EK netto an (z. B. <strong>AR</strong>, <strong>SAR</strong> oder <strong>RR 1500 Yen</strong>). Danach kannst du ihn in der CSV-Detailansicht direkt in der Spalte <strong>Benötigt</strong> auswählen.
              </p>
            </div>
          `
          : filteredTypes.length === 0
            ? `
              <div class="history-empty-state">
                <h3>Keine passenden Kartentypen</h3>
                <p>Passe den Suchbegriff an, um deine angelegten Kartentypen anzuzeigen.</p>
              </div>
            `
            : `
              <div class="ct-table-wrap" role="region" aria-label="Liste der Kartentypen">
                <table class="ct-table">
                  <thead>
                    <tr>
                      <th scope="col">Kartentyp</th>
                      <th scope="col" class="is-num">EK netto</th>
                      <th scope="col" class="is-num">Versand ${DEFAULT_INBOUND_SHIPPING_PCT}%</th>
                      <th scope="col" class="is-num">Benötigt</th>
                      <th scope="col" class="is-num">Nutzung</th>
                      <th scope="col" class="is-num">Aktionen</th>
                    </tr>
                  </thead>
                  <tbody id="ct-table-body">
                    ${filteredTypes
                      .map((type) => {
                        const calc = calculateCardTypeBreakEven(type.ekNet, whatnotSettings, DEFAULT_INBOUND_SHIPPING_PCT);
                        const usage = usageMap.get(type.id) || 0;
                        const isEditing = editingCardTypeId === type.id;
                        const isConfirmDelete = confirmDeleteCardTypeId === type.id;
                        const breakdownTooltip = calc ? formatBreakEvenBreakdownText(calc) : 'Gebühren zu hoch';

                        if (isEditing) {
                          const ekStr = Number(type.ekNet).toFixed(2).replace('.', ',');
                          return `
                            <tr class="ct-row is-editing" data-ct-id="${escapeHtmlText(type.id)}">
                              <th scope="row">
                                <input
                                  type="text"
                                  class="ct-input ct-edit-input"
                                  data-ct-edit-name="${escapeHtmlText(type.id)}"
                                  value="${escapeHtmlText(type.name)}"
                                  maxlength="80"
                                  autocomplete="off"
                                  aria-label="Kartentyp bearbeiten"
                                />
                                <div class="ct-edit-error-msg" data-ct-edit-error="${escapeHtmlText(type.id)}" aria-live="polite"></div>
                              </th>
                              <td class="is-num">
                                <div class="ct-currency-wrap ct-edit-ek-wrap">
                                  <input
                                    type="text"
                                    class="ct-input ct-edit-input"
                                    data-ct-edit-ek="${escapeHtmlText(type.id)}"
                                    inputmode="decimal"
                                    value="${escapeHtmlText(ekStr)}"
                                    autocomplete="off"
                                    aria-label="EK netto in Euro bearbeiten"
                                  />
                                  <span class="ct-currency-suffix" aria-hidden="true">€</span>
                                </div>
                              </td>
                              <td class="is-num">
                                <span class="ct-ship-val" data-ct-edit-ship="${escapeHtmlText(type.id)}">${calc ? escapeHtmlText(formatBulkEuro(calc.shippingCost)) : '—'}</span>
                              </td>
                              <td class="is-num">
                                <span class="ct-needed-val" data-ct-edit-needed="${escapeHtmlText(type.id)}">${calc ? escapeHtmlText(formatBulkEuro(calc.neededPrice)) : '—'}</span>
                              </td>
                              <td class="is-num">
                                <span class="ct-usage-val ${usage === 0 ? 'is-empty' : ''}">${usage > 0 ? `${usage} ${usage === 1 ? 'Karte' : 'Karten'}` : '—'}</span>
                              </td>
                              <td class="is-num">
                                <div class="ct-row-actions">
                                  <button type="button" class="shadcn-btn shadcn-btn-primary csv-mini-btn" data-ct-action="save-edit" data-ct-id="${escapeHtmlText(type.id)}">Speichern</button>
                                  <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" data-ct-action="cancel-edit" data-ct-id="${escapeHtmlText(type.id)}">Abbrechen</button>
                                </div>
                              </td>
                            </tr>
                          `;
                        }

                        if (isConfirmDelete) {
                          return `
                            <tr class="ct-row is-confirm-delete" data-ct-id="${escapeHtmlText(type.id)}">
                              <th scope="row"><span class="ct-name-text">${escapeHtmlText(type.name)}</span></th>
                              <td class="is-num"><span class="ct-ek-val">${escapeHtmlText(formatBulkEuro(type.ekNet))}</span></td>
                              <td class="is-num"><span class="ct-ship-val">${calc ? escapeHtmlText(formatBulkEuro(calc.shippingCost)) : '—'}</span></td>
                              <td class="is-num"><span class="ct-needed-val">${calc ? escapeHtmlText(formatBulkEuro(calc.neededPrice)) : '—'}</span></td>
                              <td class="is-num"><span class="ct-usage-val ${usage === 0 ? 'is-empty' : ''}">${usage > 0 ? `${usage} ${usage === 1 ? 'Karte' : 'Karten'}` : '—'}</span></td>
                              <td class="is-num">
                                <div class="ct-delete-confirm-wrap">
                                  <div class="ct-delete-confirm-row">
                                    <span class="ct-delete-confirm-label">Löschen?</span>
                                    <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn csv-btn-danger" data-ct-action="confirm-delete" data-ct-id="${escapeHtmlText(type.id)}">Ja</button>
                                    <button type="button" class="shadcn-btn shadcn-btn-secondary csv-mini-btn" data-ct-action="cancel-delete" data-ct-id="${escapeHtmlText(type.id)}">Abbrechen</button>
                                  </div>
                                  ${
                                    usage > 0
                                      ? `<span class="ct-delete-usage-hint">${usage} ${usage === 1 ? 'Karte behält' : 'Karten behalten'} den gespeicherten Preis</span>`
                                      : ''
                                  }
                                </div>
                              </td>
                            </tr>
                          `;
                        }

                        return `
                          <tr class="ct-row" data-ct-id="${escapeHtmlText(type.id)}">
                            <th scope="row"><span class="ct-name-text">${escapeHtmlText(type.name)}</span></th>
                            <td class="is-num"><span class="ct-ek-val">${escapeHtmlText(formatBulkEuro(type.ekNet))}</span></td>
                            <td class="is-num"><span class="ct-ship-val">${calc ? escapeHtmlText(formatBulkEuro(calc.shippingCost)) : '—'}</span></td>
                            <td class="is-num">
                              <span class="ct-needed-val" title="${escapeHtmlText(breakdownTooltip)}">
                                ${calc ? escapeHtmlText(formatBulkEuro(calc.neededPrice)) : '—'}
                              </span>
                            </td>
                            <td class="is-num">
                              <span class="ct-usage-val ${usage === 0 ? 'is-empty' : ''}">
                                ${usage > 0 ? `${usage} ${usage === 1 ? 'Karte' : 'Karten'}` : '—'}
                              </span>
                            </td>
                            <td class="is-num">
                              <div class="ct-row-actions">
                                <button type="button" class="ct-icon-btn" data-ct-action="edit" data-ct-id="${escapeHtmlText(type.id)}" title="Kartentyp bearbeiten" aria-label="${escapeHtmlText(type.name)} bearbeiten">
                                  <svg width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                  </svg>
                                </button>
                                <button type="button" class="ct-icon-btn is-danger" data-ct-action="delete" data-ct-id="${escapeHtmlText(type.id)}" title="Kartentyp löschen" aria-label="${escapeHtmlText(type.name)} löschen">
                                  <svg width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                  </svg>
                                </button>
                              </div>
                            </td>
                          </tr>
                        `;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
            `
      }
    </div>
  `;

  container.appendChild(wrapper);

  // Sync button
  wrapper.querySelector('#btn-ct-sync')?.addEventListener('click', async () => {
    const btn = wrapper.querySelector('#btn-ct-sync');
    if (btn) btn.disabled = true;
    try {
      await pullCardTypesFromCloud(currentUser?.id);
      updateDashboardTabCounts();
      renderCardTypesTab(container);
      showToast('Kartentypen aktualisiert.');
    } catch {
      showToast('Synchronisierung fehlgeschlagen.', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Fee settings link -> Stream Overlay
  wrapper.querySelector('#btn-ct-open-fee-settings')?.addEventListener('click', () => {
    navigate('/stream-overlay');
    showToast('Öffne im Stream Overlay die Gebühren-Einstellungen (Zahnrad).');
  });

  // Create form interactions + live break-even preview
  const createForm = wrapper.querySelector('#ct-create-form');
  const nameInput = wrapper.querySelector('#ct-create-name');
  const ekInput = wrapper.querySelector('#ct-create-ek');
  const nameErrEl = wrapper.querySelector('#ct-create-name-error');
  const ekErrEl = wrapper.querySelector('#ct-create-ek-error');
  const previewValEl = wrapper.querySelector('#ct-create-preview-val');
  const breakdownEl = wrapper.querySelector('#ct-create-breakdown');

  const clearCreateErrors = (field = 'all') => {
    if (field === 'all' || field === 'name') {
      if (nameInput) nameInput.removeAttribute('aria-invalid');
      if (nameErrEl) nameErrEl.textContent = '';
    }
    if (field === 'all' || field === 'ek') {
      if (ekInput) ekInput.removeAttribute('aria-invalid');
      if (ekErrEl) ekErrEl.textContent = '';
    }
  };

  const updateCreatePreview = () => {
    if (!previewValEl || !breakdownEl || !ekInput) return;
    const raw = ekInput.value.trim();
    if (!raw) {
      previewValEl.textContent = '—';
      previewValEl.className = 'ct-preview-val is-empty';
      breakdownEl.textContent = `Gib EK netto ein, um deinen Mindestpreis inkl. ${DEFAULT_INBOUND_SHIPPING_PCT}% Versand, Gebühren & Steuer live zu sehen.`;
      return;
    }
    const calc = calculateCardTypeBreakEven(raw, whatnotSettings, DEFAULT_INBOUND_SHIPPING_PCT);
    if (!calc) {
      const normalized = raw.replace(/[€\s]/g, '').replace(',', '.');
      const num = parseFloat(normalized);
      if (Number.isFinite(num) && num > 0) {
        previewValEl.textContent = '—';
        previewValEl.className = 'ct-preview-val is-error';
        breakdownEl.textContent = 'Gebühren & Steuer zu hoch – bitte Whatnot-Einstellungen prüfen.';
      } else {
        previewValEl.textContent = '—';
        previewValEl.className = 'ct-preview-val is-empty';
        breakdownEl.textContent = 'Bitte gültigen Betrag > 0,00 € eingeben (z. B. 4,50).';
      }
      return;
    }
    previewValEl.textContent = formatBulkEuro(calc.neededPrice);
    previewValEl.className = 'ct-preview-val';
    breakdownEl.textContent = formatBreakEvenBreakdownText(calc);
  };

  nameInput?.addEventListener('input', () => clearCreateErrors('name'));
  nameInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && ekInput && !ekInput.value.trim()) {
      e.preventDefault();
      ekInput.focus();
    }
  });

  ekInput?.addEventListener('input', () => {
    clearCreateErrors('ek');
    updateCreatePreview();
  });

  createForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    clearCreateErrors('all');
    const res = addCardType(currentUser?.id, {
      name: nameInput?.value || '',
      ekNet: ekInput?.value || '',
    });
    if (!res.ok) {
      if (res.field === 'ek') {
        ekInput?.setAttribute('aria-invalid', 'true');
        if (ekErrEl) ekErrEl.textContent = res.error;
        ekInput?.focus();
      } else {
        nameInput?.setAttribute('aria-invalid', 'true');
        if (nameErrEl) nameErrEl.textContent = res.error;
        nameInput?.focus();
      }
      return;
    }
    editingCardTypeId = null;
    confirmDeleteCardTypeId = null;
    updateDashboardTabCounts();
    renderCardTypesTab(container, { focusCreateName: true });
    showToast(`Kartentyp „${res.entry.name}“ (${formatBulkEuro(res.entry.ekNet)}) angelegt.`);
  });

  // Search filter
  const searchInput = wrapper.querySelector('#ct-search-input');
  searchInput?.addEventListener('input', (e) => {
    cardTypesSearchQuery = e.target.value || '';
    const pos = e.target.selectionStart;
    renderCardTypesTab(container);
    const nextSearch = container.querySelector('#ct-search-input');
    if (nextSearch) {
      nextSearch.focus();
      if (typeof pos === 'number') {
        try { nextSearch.setSelectionRange(pos, pos); } catch {}
      }
    }
  });

  // Table row actions (edit / save / cancel / delete / confirm-delete)
  const tbody = wrapper.querySelector('#ct-table-body');
  const commitInlineEdit = (id) => {
    const editNameEl = tbody?.querySelector(`[data-ct-edit-name="${CSS.escape(id)}"]`);
    const editEkEl = tbody?.querySelector(`[data-ct-edit-ek="${CSS.escape(id)}"]`);
    const editErrEl = tbody?.querySelector(`[data-ct-edit-error="${CSS.escape(id)}"]`);
    const res = updateCardType(currentUser?.id, id, {
      name: editNameEl?.value || '',
      ekNet: editEkEl?.value || '',
    });
    if (!res.ok) {
      if (editErrEl) editErrEl.textContent = res.error;
      if (res.field === 'ek') {
        editEkEl?.setAttribute('aria-invalid', 'true');
        editEkEl?.focus();
      } else {
        editNameEl?.setAttribute('aria-invalid', 'true');
        editNameEl?.focus();
      }
      return;
    }
    editingCardTypeId = null;
    updateDashboardTabCounts();
    renderCardTypesTab(container);
    showToast(`Kartentyp „${res.entry.name}“ gespeichert.`);
  };

  tbody?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ct-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-ct-action');
    const id = btn.getAttribute('data-ct-id');
    if (!id) return;

    if (action === 'edit') {
      confirmDeleteCardTypeId = null;
      editingCardTypeId = id;
      renderCardTypesTab(container);
      const inp = container.querySelector(`[data-ct-edit-name="${CSS.escape(id)}"]`);
      if (inp) {
        inp.focus();
        inp.select();
      }
    } else if (action === 'cancel-edit') {
      editingCardTypeId = null;
      renderCardTypesTab(container);
    } else if (action === 'save-edit') {
      commitInlineEdit(id);
    } else if (action === 'delete') {
      editingCardTypeId = null;
      confirmDeleteCardTypeId = id;
      renderCardTypesTab(container);
    } else if (action === 'cancel-delete') {
      confirmDeleteCardTypeId = null;
      renderCardTypesTab(container);
    } else if (action === 'confirm-delete') {
      const res = deleteCardType(currentUser?.id, id);
      confirmDeleteCardTypeId = null;
      updateDashboardTabCounts();
      renderCardTypesTab(container);
      if (res.ok && res.removed) {
        showToast(`Kartentyp „${res.removed.name}“ gelöscht.`);
      }
    }
  });

  // Live preview & Enter/Escape inside inline edit row
  if (editingCardTypeId && tbody) {
    const editId = editingCardTypeId;
    const editNameEl = tbody.querySelector(`[data-ct-edit-name="${CSS.escape(editId)}"]`);
    const editEkEl = tbody.querySelector(`[data-ct-edit-ek="${CSS.escape(editId)}"]`);
    const editShipEl = tbody.querySelector(`[data-ct-edit-ship="${CSS.escape(editId)}"]`);
    const editNeededEl = tbody.querySelector(`[data-ct-edit-needed="${CSS.escape(editId)}"]`);
    const editErrEl = tbody.querySelector(`[data-ct-edit-error="${CSS.escape(editId)}"]`);

    const handleEditKey = (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        commitInlineEdit(editId);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        editingCardTypeId = null;
        renderCardTypesTab(container);
      }
    };

    editNameEl?.addEventListener('keydown', handleEditKey);
    editNameEl?.addEventListener('input', () => {
      editNameEl.removeAttribute('aria-invalid');
      if (editErrEl) editErrEl.textContent = '';
    });

    editEkEl?.addEventListener('keydown', handleEditKey);
    editEkEl?.addEventListener('input', () => {
      editEkEl.removeAttribute('aria-invalid');
      if (editErrEl) editErrEl.textContent = '';
      const calc = calculateCardTypeBreakEven(editEkEl.value, whatnotSettings, DEFAULT_INBOUND_SHIPPING_PCT);
      if (editShipEl) editShipEl.textContent = calc ? formatBulkEuro(calc.shippingCost) : '—';
      if (editNeededEl) editNeededEl.textContent = calc ? formatBulkEuro(calc.neededPrice) : '—';
    });
  }

  if (focusCreateName && nameInput) {
    requestAnimationFrame(() => nameInput.focus());
  }
}

// Stream Overlay Tab Renderer with Authoritative Cloud Sync + Realtime
async function renderStreamOverlayTab(container) {
  stopStreamSyncPolling();
  if (streamOverlayInstance) {
    streamOverlayInstance.destroy();
    streamOverlayInstance = null;
  }
  container.innerHTML = '';

  const wrapper = document.createElement('div');
  wrapper.className = 'dashboard-content stream-overlay-view';
  wrapper.id = 'stream-overlay-view-wrapper';
  container.appendChild(wrapper);

  if (currentUser?.id) {
    loadLocalCardRatings(currentUser.id);
    pullCardRatingsFromCloud(currentUser.id).then(() => {
      updateDashboardTabCounts();
      streamOverlayInstance?.render();
    }).catch(() => {});
  }

  streamOverlayInstance = new StreamOverlay(wrapper, {
    onChange: (queue, index) => {
      syncStreamQueueToSupabase(queue, index);
      if (activeStreamHistoryEntryId && Array.isArray(queue) && queue.length > 0) {
        scheduleSyncCsvHistoryCards(activeStreamHistoryEntryId, queue);
      }
    },
    onSyncRequest: async () => {
      await Promise.all([
        pullLatestStreamQueueFromCloud({ metaOnly: false, force: true }),
        currentUser?.id ? pullCardRatingsFromCloud(currentUser.id) : Promise.resolve(),
      ]);
      updateDashboardTabCounts();
      streamOverlayInstance?.render();
    },
    getCardVote: (card) => getCardVote(card),
    onRateCard: (card, vote) => {
      const res = setCardVote(currentUser?.id, card, vote, { toggleSame: true });
      updateDashboardTabCounts();
      const cardLabel =
        res.entry?.nameDe || card?.nameDe || card?.detectedName || card?.rawName || 'Karte';
      if (res.action === 'removed') {
        showToast(`Bewertung für "${cardLabel}" entfernt.`);
      } else if (res.vote === 'up') {
        showToast(`👍 "${cardLabel}" zu Upvotes hinzugefügt (Kenzo Sync aktiv).`);
      } else if (res.vote === 'down') {
        showToast(`👎 "${cardLabel}" zu Downvotes hinzugefügt (Kenzo Sync aktiv).`);
      }
      return res.vote;
    },
    onSaveStreamToHistory: ({ queue, displayName, customDate, existingEntryId, downloadCsv }) => {
      const saved = saveCompletedStreamToCsvHistory(currentUser?.id, {
        items: queue,
        displayName,
        customDate,
        existingEntryId,
        getVote: (card) => getCardVote(card),
      });
      if (!saved) {
        showToast('Stream konnte nicht gespeichert werden (keine Karten vorhanden).', 'error');
        return null;
      }
      activeStreamHistoryEntryId = saved.id;
      updateDashboardTabCounts();
      if (downloadCsv) {
        downloadCsvHistoryEntry(saved);
        showToast(`Stream „${saved.displayName}“ gespeichert & CSV heruntergeladen.`);
      } else {
        showToast(`Stream „${saved.displayName}“ inkl. aller Preise im CSV-Verlauf gespeichert.`);
      }
      return saved;
    },
    onOpenSavedHistoryEntry: (entryId) => {
      navigate('/csv-history');
      requestAnimationFrame(() => {
        if (entryId) openCsvHistoryDetailModal(entryId);
      });
    },
    onOpenExternalCm: (card) => {
      if (!card) return;
      const cardCode = (card.detectedCode || card.rawCode || '').trim();
      streamPendingCmRefreshItem = {
        item: card,
        openedAt: Date.now(),
        cardCode
      };
      document.dispatchEvent(new CustomEvent('TCG_TRACKER_PREPARE_CM_OPEN', {
        detail: {
          cardCode: cardCode || null,
          cardmarketUrl: card.cardDetails?.cardmarket_url || null,
          condition: card.rawCondition || 'NM',
          location: card.rawLocation || 'DE',
          language: card.rawLanguage || 'EN',
          bulkItemId: card.id || null
        }
      }));
    }
  });

  // 1. Restore from per-user cache as an instant preview ONLY if memory queue is empty
  if ((!activeStreamQueue || activeStreamQueue.length === 0) && currentUser?.id) {
    const cached = loadCachedStreamQueue(currentUser.id);
    if (cached && cached.queue.length > 0) {
      activeStreamQueue = cached.queue;
      activeStreamIndex = cached.index || 0;
      activeStreamUpdatedAt = cached.timestamp || 0;
      activeStreamRevisionId = cached.revisionId || null;
      activeStreamCloudCreatedAt = cached.cloudCreatedAt || null;
    }
  }

  // 2. Immediately render local preview WITHOUT triggering onChange (silent: true!)
  if (activeStreamQueue && activeStreamQueue.length > 0) {
    streamOverlayInstance.loadQueue(activeStreamQueue, {
      index: activeStreamIndex || 0,
      silent: true
    });
  } else {
    streamOverlayInstance.render();
  }

  // 3. Initialize Realtime channel & lightweight 5s cloud metadata polling
  initStreamRealtimeSync();
  startStreamSyncPolling();

  // 4. ALWAYS check Supabase cloud for a newer CSV (even if local cache already had an old CSV!)
  if (currentUser?.id) {
    streamOverlayInstance.setSyncStatus('syncing', 'Sync...');
    await pullLatestStreamQueueFromCloud({ metaOnly: false, force: false });
  }
}

// Search History storage helpers
function addToHistory(cardId, tcg) {
  searchHistory = searchHistory.filter(h => {
    const id = typeof h === 'object' ? h.cardId : h;
    return id !== cardId;
  });

  searchHistory.unshift({ cardId, tcg });
  searchHistory = searchHistory.slice(0, 10);
  safeSaveSearchHistory();
}

// Load the single latest price record for each bookmark grid card
async function loadLatestPriceForDashboard(card) {
  try {
    const { data, error } = await supabase
      .from('price_history')
      .select('price, comment, scanned_at')
      .eq('card_id', card.card_id)
      .order('scanned_at', { ascending: true });

    if (error) throw error;
    if (data && data.length > 0) {
      const history = data.map(parseHistoryItem);
      const latest = history[history.length - 1];
      const baseline = history[0];

      // Dynamic Image Extraction Fallback
      let foundImageUrl = card.image_url;
      if (!foundImageUrl) {
        for (let i = history.length - 1; i >= 0; i--) {
          if (history[i].imageUrl) {
            foundImageUrl = history[i].imageUrl;
            break;
          }
        }
      }

      if (foundImageUrl) {
        const imgEl = document.querySelector(`.watchlist-item[data-card-id="${card.id}"] .watchlist-item-img`);
        if (imgEl) {
          imgEl.src = getProxiedImageUrl(foundImageUrl);
        }
      }

      const priceEl = document.getElementById(`price-${card.id}`);
      const diffEl = document.getElementById(`diff-${card.id}`);

      if (priceEl) priceEl.textContent = `${latest.price.toFixed(2)} €`;

      if (diffEl) {
        const diffPercent = baseline.price > 0 ? ((latest.price - baseline.price) / baseline.price) * 100 : 0;
        let diffText = '0.00%';
        let diffClass = 'stable';
        
        if (diffPercent < 0) {
          diffText = `${diffPercent.toFixed(2)}%`;
          diffClass = 'gain'; // dropped is good
        } else if (diffPercent > 0) {
          diffText = `+${diffPercent.toFixed(2)}%`;
          diffClass = 'loss'; // rose is bad
        }
        
        diffEl.className = `diff-badge ${diffClass}`;
        diffEl.textContent = diffText;
      }
    }
  } catch (err) {
    console.error('Error fetching grid price details:', err.message);
  }
}

// Load full price list and filters for card details panel
async function loadCardDetails(cardId, tcg, pushState = true, initialImageUrl = null) {
  cleanupDetailKeydownListener();

  const safeId = (cardId || '').trim();
  const safeTcg = (tcg || 'OnePiece').trim();

  if (!safeId) {
    navigate('/watchlist', false);
    return;
  }

  setView('loading');

  if (pushState) {
    const targetHash = `#/detail?card_id=${encodeURIComponent(safeId)}&tcg=${encodeURIComponent(safeTcg)}`;
    try {
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, '', targetHash);
      }
    } catch(e) {
      window.location.hash = targetHash;
    }
  }
  try {
    const rawId = safeId;
    const cleanPattern = rawId.split('/').pop().replace(/[\/\\%_]/g, '').trim();
    const extractedCode = extractCardCode(rawId);

    // Parallel fetch for sub-50ms performance
    const historyPromise = (async () => {
      // 1. Try exact card_id match
      try {
        const { data, error } = await supabase
          .from('price_history')
          .select('price, condition, seller_country, language, comment, scanned_at')
          .eq('card_id', rawId)
          .order('scanned_at', { ascending: true });
        if (!error && data && data.length > 0) return data;
      } catch (e) {}

      // 2. Try ilike with extractedCode (e.g. 94/123 or P-033 or MEW173)
      if (extractedCode) {
        try {
          const { data, error } = await supabase
            .from('price_history')
            .select('price, condition, seller_country, language, comment, scanned_at')
            .ilike('card_id', `%${extractedCode}%`)
            .order('scanned_at', { ascending: true });
          if (!error && data && data.length > 0) return data;
        } catch (e) {}
      }

      // 2b. Try compound variant match (e.g. CBB4C 1301/07 -> V1-CBB4C13 or CBB4C13)
      const parsedComp = parseCardCodeComponents(extractedCode || rawId, rawId);
      if (parsedComp && parsedComp.isCompound) {
        if (parsedComp.variantTag && parsedComp.setCardCode) {
          try {
            const { data, error } = await supabase
              .from('price_history')
              .select('price, condition, seller_country, language, comment, scanned_at')
              .ilike('card_id', `%${parsedComp.variantTag}%${parsedComp.setCardCode}%`)
              .order('scanned_at', { ascending: true });
            if (!error && data && data.length > 0) return data;
          } catch (e) {}
        }
        if (parsedComp.setCardCode) {
          try {
            const { data, error } = await supabase
              .from('price_history')
              .select('price, condition, seller_country, language, comment, scanned_at')
              .ilike('card_id', `%${parsedComp.setCardCode}%`)
              .order('scanned_at', { ascending: true });
            if (!error && data && data.length > 0) return data;
          } catch (e) {}
        }
      }

      // 3. Try ilike with cleanPattern (last path segment)
      if (cleanPattern && cleanPattern.length >= 3) {
        try {
          const { data, error } = await supabase
            .from('price_history')
            .select('price, condition, seller_country, language, comment, scanned_at')
            .ilike('card_id', `%${cleanPattern}%`)
            .order('scanned_at', { ascending: true });
          if (!error && data && data.length > 0) return data;
        } catch (e) {}
      }

      return [];
    })();

    const imagePromise = (async () => {
      if (initialImageUrl && !isPlaceholderImage(initialImageUrl)) return initialImageUrl;
      try {
        // 1. Try exact card_id match in card_images
        const { data: d1 } = await supabase
          .from('card_images')
          .select('image_url')
          .in('card_id', [rawId, rawId.startsWith('/') ? rawId.slice(1) : '/' + rawId])
          .limit(2);
        const validD1 = d1?.find(d => d.image_url && !isPlaceholderImage(d.image_url));
        if (validD1) return validD1.image_url;

        // 2. Try ilike with extractedCode / pattern
        const pattern = extractedCode || cleanPattern;
        if (pattern && pattern.length >= 3) {
          const { data: d2 } = await supabase
            .from('card_images')
            .select('image_url')
            .ilike('card_id', `%${pattern}%`)
            .limit(5);
          const validD2 = d2?.find(d => d.image_url && !isPlaceholderImage(d.image_url));
          if (validD2) return validD2.image_url;
        }

        // 3. Try set name + number matching in card_images
        const meta = formatCardMeta(rawId, '', '', '', tcg);
        const parsed = parseCardCodeComponents(meta.cardCode, meta.nameEn, meta.setNameDe);
        const num = parsed?.cardNum || meta.cardCode.replace(/^[A-Za-z]+[-_\s]*/, '').split('/')[0].replace(/\D/g, '');
        const setSlug = (meta.setNameDe || parsed?.setCode || '').replace(/[-_\s]+/g, '-').trim();
        if (setSlug && num && num.length >= 1 && num.length <= 4) {
          const { data: d3 } = await supabase
            .from('card_images')
            .select('image_url')
            .ilike('card_id', `%${setSlug}%`)
            .ilike('card_id', `%${num}%`)
            .limit(5);
          const validD3 = d3?.find(d => d.image_url && !isPlaceholderImage(d.image_url));
          if (validD3) return validD3.image_url;
        }
      } catch (e) {}
      return null;
    })();

    const fetchTimeoutPromise = new Promise((resolve) => setTimeout(() => resolve([[], null]), 4500));
    const [rawHistoryData, globalImageUrl] = await Promise.race([
      Promise.all([historyPromise, imagePromise]),
      fetchTimeoutPromise
    ]);
    const parsedHistory = (rawHistoryData || []).map(parseHistoryItem);

    // Extract unique filter combinations
    const rawConditions = parsedHistory.map(h => h.condition).filter(Boolean);
    const rawLocations = parsedHistory.map(h => h.seller_country).filter(Boolean);
    const rawLanguages = parsedHistory.map(h => h.language).filter(Boolean);

    const conditions = Array.from(new Set(rawConditions)).sort();
    const locations = Array.from(new Set(rawLocations)).sort();
    const languages = Array.from(new Set(rawLanguages)).sort();

    // Ensure 'ALL' option is at the top
    if (!conditions.includes('ALL')) conditions.unshift('ALL');
    if (!locations.includes('ALL')) locations.unshift('ALL');
    if (!languages.includes('ALL')) languages.unshift('ALL');

    // Read initial bookmarked & collection states
    const bookmarkRecord = (markedCards || []).find(m => m.card_id === cardId || (cleanPattern && m.card_id?.includes(cleanPattern)));
    const isCurrentlyMarked = !!bookmarkRecord;
    const bookmarkImageUrl = bookmarkRecord ? bookmarkRecord.image_url : null;

    const collectionRecord = (collectionCards || []).find(m => m.card_id === cardId || (cleanPattern && m.card_id?.includes(cleanPattern)));
    const isCurrentlyCollected = !!collectionRecord;
    const collectionImageUrl = collectionRecord ? collectionRecord.image_url : null;

    // Read initial saved filters from bookmark, collection record, or latest scan history
    let prefCond = bookmarkRecord?.condition || collectionRecord?.condition || null;
    let prefLoc = bookmarkRecord?.seller_country || collectionRecord?.seller_country || null;
    let prefLang = bookmarkRecord?.language || collectionRecord?.language || null;

    if ((!prefCond || !prefLoc || !prefLang) && parsedHistory.length > 0) {
      const latestHist = parsedHistory[parsedHistory.length - 1];
      if (!prefCond) prefCond = latestHist.condition;
      if (!prefLoc) prefLoc = latestHist.seller_country;
      if (!prefLang) prefLang = latestHist.language;
    }

    const initCondition = (prefCond && prefCond !== 'ALL') ? prefCond : 'ALL';
    const initLocation = (prefLoc && prefLoc !== 'ALL') ? prefLoc : 'ALL';
    const initLanguage = (prefLang && prefLang !== 'ALL') ? prefLang : 'ALL';

    if (initCondition !== 'ALL' && !conditions.includes(initCondition)) conditions.push(initCondition);
    if (initLocation !== 'ALL' && !locations.includes(initLocation)) locations.push(initLocation);
    if (initLanguage !== 'ALL' && !languages.includes(initLanguage)) languages.push(initLanguage);

    const historyImg = parsedHistory.find(h => h.imageUrl && !isPlaceholderImage(h.imageUrl))?.imageUrl;
    const finalImageUrl = (!isPlaceholderImage(initialImageUrl) ? initialImageUrl : null) ||
                          (!isPlaceholderImage(globalImageUrl) ? globalImageUrl : null) ||
                          (!isPlaceholderImage(bookmarkImageUrl) ? bookmarkImageUrl : null) ||
                          (!isPlaceholderImage(collectionImageUrl) ? collectionImageUrl : null) ||
                          historyImg ||
                          getCachedCardImage(cardId) ||
                          null;
    if (finalImageUrl) {
      try {
        localStorage.setItem(`img_cache_${cardId}`, finalImageUrl);
      } catch (e) {}
    }

    const isSealedDetail = classifyProductFromId(cardId).isSealed;
    const defaultConditions = isSealedDetail ? ['ALL', 'SEALED'] : ['ALL', 'NM'];

    activeCardDetails = {
      cardId,
      tcg,
      rawHistory: parsedHistory,
      conditions: conditions.length > 0 ? conditions : defaultConditions,
      locations: locations.length > 0 ? locations : ['ALL', 'DE'],
      languages: languages.length > 0 ? languages : ['ALL', 'EN'],
      isMarked: isCurrentlyMarked,
      isCollected: isCurrentlyCollected,
      imageUrl: finalImageUrl,
      
      selectedCondition: initCondition,
      selectedLocation: initLocation,
      selectedLanguage: initLanguage
    };

    setView('detail');

  } catch (err) {
    console.error('Error loading card details view:', err);
    const isSealedDetail = classifyProductFromId(cardId).isSealed;
    activeCardDetails = {
      cardId,
      tcg,
      rawHistory: [],
      conditions: isSealedDetail ? ['ALL', 'SEALED'] : ['ALL', 'NM'],
      locations: ['ALL', 'DE'],
      languages: ['ALL', 'EN'],
      isMarked: (markedCards || []).some(m => m.card_id === cardId),
      isCollected: (collectionCards || []).some(m => m.card_id === cardId),
      imageUrl: initialImageUrl || getCachedCardImage(cardId) || null,
      selectedCondition: 'ALL',
      selectedLocation: 'ALL',
      selectedLanguage: 'ALL'
    };
    setView('detail');
  }
}

// RENDER: Detail View Panel
function renderDetail(container) {
  const details = activeCardDetails;
  if (!details) return null;

  // Determine dynamic back button label & destination path based on origin screen
  let backLabel = 'Watchlist';
  let backPath = '/watchlist';

  if (lastOriginScreen === 'collection') {
    backLabel = 'Collection';
    backPath = '/collection';
  } else if (lastOriginScreen === 'analytics' || lastOriginScreen === 'search') {
    backLabel = 'Analytics';
    backPath = '/analytics';
  } else if (lastOriginScreen === 'watchlist' || lastOriginScreen === 'marked') {
    backLabel = 'Watchlist';
    backPath = '/watchlist';
  } else {
    if ((collectionCards || []).some(c => c && c.card_id === details.cardId)) {
      backLabel = 'Collection';
      backPath = '/collection';
    } else if ((markedCards || []).some(m => m && m.card_id === details.cardId)) {
      backLabel = 'Watchlist';
      backPath = '/watchlist';
    } else {
      backLabel = 'Analytics';
      backPath = '/analytics';
    }
  }

  const wrapper = document.createElement('div');
  wrapper.className = 'detail-wrapper';
  container.appendChild(wrapper);

  const header = document.createElement('header');
  header.className = 'app-header';
  header.innerHTML = `
    <button id="btn-back" class="btn-back">
      <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
      </svg>
      ${backLabel}
    </button>
    <div style="display: flex; align-items: center; gap: 12px;">
      <button id="btn-detail-collection" class="btn-detail-collection" title="Sammlung umschalten">
        <svg class="collection-icon" viewBox="0 0 24 24" stroke-width="2">
          <rect x="3" y="3" width="12" height="12" rx="2" />
          <path d="M9 15v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2" />
        </svg>
      </button>
      <button id="btn-detail-star" class="btn-detail-star" title="Merkzettel umschalten">
        <svg class="star-icon" viewBox="0 0 24 24" stroke-width="2">
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
        </svg>
      </button>
    </div>
  `;
  wrapper.appendChild(header);

  const starBtn = header.querySelector('#btn-detail-star');
  const starIcon = starBtn.querySelector('svg');
  const collectBtn = header.querySelector('#btn-detail-collection');
  const collectIcon = collectBtn.querySelector('svg');
  
  const updateStarIconStyle = () => {
    if (details.isMarked) {
      starIcon.setAttribute('fill', '#facc15');
      starIcon.setAttribute('stroke', '#facc15');
    } else {
      starIcon.setAttribute('fill', 'none');
      starIcon.setAttribute('stroke', 'rgba(255, 255, 255, 0.6)');
    }
  };
  updateStarIconStyle();

  const updateCollectIconStyle = () => {
    if (details.isCollected) {
      collectBtn.innerHTML = `
        <svg class="collection-icon" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" style="width: 24px; height: 24px;">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      `;
    } else {
      collectBtn.innerHTML = `
        <svg class="collection-icon" viewBox="0 0 24 24" fill="none" stroke="rgba(255, 255, 255, 0.6)" stroke-width="2" style="width: 24px; height: 24px;">
          <rect x="3" y="3" width="12" height="12" rx="2" />
          <path d="M9 15v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2" />
        </svg>
      `;
    }
  };
  updateCollectIconStyle();

  header.querySelector('#btn-back').addEventListener('click', () => {
    navigate(backPath);
  });

  // Toggle bookmark in DB
  starBtn.addEventListener('click', async () => {
    starBtn.style.pointerEvents = 'none';
    const originalMarkedState = details.isMarked;
    try {
      if (originalMarkedState) {
        // Delete bookmark
        const { error } = await supabase
          .from('marked_cards')
          .delete()
          .eq('user_id', currentUser.id)
          .eq('card_id', details.cardId);

        if (error) throw error;
        details.isMarked = false;
      } else {
        // Create bookmark
        const bookmarkData = {
          user_id: currentUser.id,
          tcg: details.tcg,
          card_id: details.cardId,
          image_url: details.imageUrl,
          condition: details.selectedCondition !== 'ALL' ? details.selectedCondition : null,
          language: details.selectedLanguage !== 'ALL' ? details.selectedLanguage : null,
          seller_country: details.selectedLocation !== 'ALL' ? details.selectedLocation : null
        };
        const { error } = await supabase
          .from('marked_cards')
          .insert(bookmarkData);

        if (error) throw error;
        details.isMarked = true;
      }
      await fetchMarkedCards(); // Refresh markedCards local copy from database!
      updateStarIconStyle();
    } catch (err) {
      console.error('Bookmark toggle failed:', err.message);
    } finally {
      starBtn.style.pointerEvents = 'auto';
    }
  });

  // Toggle collection in DB
  collectBtn.addEventListener('click', async () => {
    collectBtn.style.pointerEvents = 'none';
    const originalCollectedState = details.isCollected;
    try {
      if (originalCollectedState) {
        // Delete collection card
        const { error } = await supabase
          .from('collection_cards')
          .delete()
          .eq('user_id', currentUser.id)
          .eq('card_id', details.cardId);

        if (error) throw error;
        details.isCollected = false;
        showToast('Karte aus Collection entfernt!');
      } else {
        // Create collection card
        const condVal = details.selectedCondition !== 'ALL' ? details.selectedCondition : null;
        const langVal = details.selectedLanguage !== 'ALL' ? details.selectedLanguage : null;
        const locVal = details.selectedLocation !== 'ALL' ? details.selectedLocation : null;
        const collectData = {
          user_id: currentUser.id,
          tcg: details.tcg,
          card_id: details.cardId,
          image_url: details.imageUrl,
          comment: formatCollectionMetaComment(condVal, langVal, locVal),
          created_at: new Date().toISOString()
        };
        const { error } = await supabase
          .from('collection_cards')
          .insert(collectData);

        if (error && error.code !== '23505') throw error;
        details.isCollected = true;
        showToast('Karte zur Collection hinzugefügt!');
      }
      await fetchCollectionCards(); // Refresh collectionCards local copy from database!
      updateCollectIconStyle();
    } catch (err) {
      console.error('Collection toggle failed:', err.message);
      alert('Fehler beim Aktualisieren der Collection: ' + (err.message || 'Unbekannter Fehler'));
    } finally {
      collectBtn.style.pointerEvents = 'auto';
    }
  });
  const detailBody = document.createElement('div');
  detailBody.className = 'detail-view';
  wrapper.appendChild(detailBody);

  // 1. Meta Header Area
  const meta = formatCardMeta(details.cardId, '', '', '', details.tcg);
  const cmSearchUrl = buildCardmarketSearchUrl({ cardId: details.cardId, name: meta.nameDe, tcg: details.tcg });
  const tcgplayerSearchUrl = getTCGPlayerSearchUrl(meta, { tcg: details.tcg });
  const metaHeader = document.createElement('div');
  metaHeader.className = 'detail-meta-header';
  metaHeader.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
      <span class="hero-tcg">${details.tcg}</span>
      ${renderSealedTypeBadgeHtml(meta)}
    </div>
    <h1 class="hero-title">${meta.nameDe}</h1>
    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 4px 0 8px 0;">
      ${meta.setNameDe ? `<span style="font-size: 0.8rem; color: #cbd5e1; background: rgba(255,255,255,0.06); padding: 3px 10px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.1); font-weight: 500;">📁 ${meta.setNameDe}</span>` : ''}
      ${meta.cardCode ? `<span style="font-size: 0.8rem; font-weight: 600; color: #fff; background: rgba(255,255,255,0.06); padding: 3px 10px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.1);">${meta.cardCode}</span>` : ''}
      ${meta.variant ? `<span style="font-size: 0.78rem; font-weight: 700; color: #d8b4fe; background: rgba(168, 85, 247, 0.15); padding: 3px 10px; border-radius: 6px; border: 1px solid rgba(168, 85, 247, 0.35);">${meta.variantLabel || `Variante ${meta.variant}`}</span>` : ''}
    </div>
    <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 6px;">
      <a href="${cmSearchUrl}" target="_blank" rel="noopener noreferrer" class="cardmarket-link" style="font-size: 0.78rem; color: #60a5fa; text-decoration: none; display: inline-flex; align-items: center; gap: 4px; font-weight: 500; transition: color 0.2s;">
        🇪🇺 Auf Cardmarket ansehen ↗
      </a>
      <span style="color: #52525b;">•</span>
      <a href="${tcgplayerSearchUrl}" target="_blank" rel="noopener noreferrer" class="tcgplayer-link" style="font-size: 0.78rem; color: #93c5fd; text-decoration: none; display: inline-flex; align-items: center; gap: 4px; font-weight: 500; transition: color 0.2s;">
        🇺🇸 Auf TCGPlayer ansehen ↗
      </a>
    </div>
  `;
  detailBody.appendChild(metaHeader);

  // 2. Image Area
  const imageBox = document.createElement('div');
  imageBox.className = 'detail-image-box';
  imageBox.innerHTML = `
    <div class="hero-img-wrapper ${meta.isSealed ? 'is-sealed' : ''}" style="position: relative; display: block;">
      <img class="hero-img" src="${getProxiedImageUrl(details.imageUrl)}" referrerpolicy="no-referrer" onerror="handleCardImageError(this)">
      <input type="file" id="input-card-file" accept="image/*" style="display: none;">
      <button type="button" id="btn-upload-image" class="app-btn-edit-image">
        <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="12" height="12">
          <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
        </svg>
        Bild ändern
      </button>
    </div>
  `;
  detailBody.appendChild(imageBox);

  const btnUploadImage = imageBox.querySelector('#btn-upload-image');
  const inputCardFile = imageBox.querySelector('#input-card-file');

  if (btnUploadImage && inputCardFile) {
    btnUploadImage.addEventListener('click', (e) => {
      e.stopPropagation();
      inputCardFile.click();
    });

    inputCardFile.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;

      try {
        btnUploadImage.disabled = true;
        btnUploadImage.textContent = "Lädt...";

        const base64Raw = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = (err) => reject(err);
          reader.readAsDataURL(file);
        });

        // Upload to Storage or compress base64 fallback
        const uploadedUrl = await uploadImageToStorage(details.cardId, base64Raw);

        // 1. Save globally in card_images table (replaces the previous one if it exists)
        const { error: globalErr } = await supabase
          .from('card_images')
          .upsert({
            card_id: details.cardId,
            tcg: details.tcg,
            image_url: uploadedUrl,
            updated_at: new Date().toISOString()
          });

        if (globalErr) throw globalErr;

        // 2. Keep private watchlist / collection image references updated
        if (details.isMarked) {
          await supabase
            .from('marked_cards')
            .update({ image_url: uploadedUrl })
            .eq('card_id', details.cardId)
            .eq('user_id', currentUser.id);
        }
        if (details.isCollected) {
          await supabase
            .from('collection_cards')
            .update({ image_url: uploadedUrl })
            .eq('card_id', details.cardId)
            .eq('user_id', currentUser.id);
        }

        setCachedCardImage(details.cardId, uploadedUrl);
        await Promise.all([fetchMarkedCards(), fetchCollectionCards()]);

        details.imageUrl = uploadedUrl;
        const heroImg = imageBox.querySelector('.hero-img');
        if (heroImg) {
          heroImg.src = uploadedUrl;
        }

        alert("Bild erfolgreich hochgeladen und gespeichert!");
      } catch (err) {
        alert("Fehler beim Hochladen: " + err.message);
      } finally {
        btnUploadImage.disabled = false;
        btnUploadImage.innerHTML = `
          <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="12" height="12">
            <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
          </svg>
          Bild ändern
        `;
      }
    });
  }

  // Lightbox zoom triggers for detail view hero image
  const heroImgEl = imageBox.querySelector('.hero-img');
  if (heroImgEl) {
    heroImgEl.addEventListener('click', (e) => {
      e.stopPropagation();
      showLightbox(details.imageUrl || '/logo.png');
    });
  }

  // Filters Controls
  const formatCondOptionLabel = (c) => (c === 'SEALED' ? 'Sealed (OVP)' : c);
  const filterSection = document.createElement('div');
  filterSection.className = 'detail-filters';
  filterSection.innerHTML = `
    <div class="filter-item">
      <label for="sel-cond">${meta.isSealed ? 'Typ' : 'Zustand'}</label>
      <select id="sel-cond" class="app-dropdown">
        ${details.conditions.map(c => `<option value="${c}" ${c === details.selectedCondition ? 'selected' : ''}>${formatCondOptionLabel(c)}</option>`).join('')}
      </select>
    </div>
    <div class="filter-item">
      <label for="sel-lang">Sprache</label>
      <select id="sel-lang" class="app-dropdown">
        ${details.languages.map(l => `<option value="${l}" ${l === details.selectedLanguage ? 'selected' : ''}>${LANGUAGE_NAMES_GERMAN[l] || l}</option>`).join('')}
      </select>
    </div>
    <div class="filter-item">
      <label for="sel-loc">Standort</label>
      <select id="sel-loc" class="app-dropdown">
        ${details.locations.map(loc => `<option value="${loc}" ${loc === details.selectedLocation ? 'selected' : ''}>${loc}</option>`).join('')}
      </select>
    </div>
  `;
  detailBody.appendChild(filterSection);

  // Output cards stats viewport
  const statsSection = document.createElement('div');
  statsSection.className = 'detail-offer-section';
  detailBody.appendChild(statsSection);

  // SVG Chart Section Container
  const chartSection = document.createElement('div');
  chartSection.className = 'app-chart-container glass-panel';
  detailBody.appendChild(chartSection);

  // Render prices and plot line graph
  const updatePricesAndChart = () => {
    // 1. Filter raw history data locally on the client
    const filteredHistory = details.rawHistory.filter(h => 
      (details.selectedCondition === 'ALL' || h.condition === details.selectedCondition) &&
      (details.selectedLanguage === 'ALL' || h.language === details.selectedLanguage) &&
      (details.selectedLocation === 'ALL' || h.seller_country === details.selectedLocation)
    );

    statsSection.innerHTML = '';
    chartSection.innerHTML = '';

    if (filteredHistory.length === 0) {
      statsSection.innerHTML = `<p style="grid-column: span 2; text-align: center; color: var(--text-muted); padding: 12px;">Keine Scandaten für diese Filterkombination.</p>`;
      chartSection.style.display = 'none';
      return;
    }

    chartSection.style.display = 'flex';

    const latest = filteredHistory[filteredHistory.length - 1];
    const baseline = filteredHistory[0];

    // Format metadata strings
    const latestFlag = getFlagHtml('language', latest.matchedLanguage);
    const latestSellerFlag = getFlagHtml('seller', latest.matchedCountry);
    const latestDate = new Date(latest.scanned_at).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
    const latestCondCode = meta.isSealed ? 'SEALED' : latest.matchedCondition;
    const latestCondLabel = latestCondCode === 'SEALED' ? 'OVP' : latestCondCode;

    const baselineFlag = getFlagHtml('language', baseline.matchedLanguage);
    const baselineSellerFlag = getFlagHtml('seller', baseline.matchedCountry);
    const baselineDate = new Date(baseline.scanned_at).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
    const baselineCondCode = meta.isSealed ? 'SEALED' : baseline.matchedCondition;
    const baselineCondLabel = baselineCondCode === 'SEALED' ? 'OVP' : baselineCondCode;
    const itemNoun = meta.isSealed ? 'Produkt' : 'Karte';

    // Compare prices and append % change badge
    const diffPercent = baseline.price > 0 ? ((latest.price - baseline.price) / baseline.price) * 100 : 0;
    let diffBadgeHtml = '<span class="diff-badge stable">0.00%</span>';
    if (diffPercent < 0) {
      diffBadgeHtml = `<span class="diff-badge gain">${diffPercent.toFixed(2)}%</span>`;
    } else if (diffPercent > 0) {
      diffBadgeHtml = `<span class="diff-badge loss">+${diffPercent.toFixed(2)}%</span>`;
    }

    statsSection.innerHTML = `
      <div class="detail-tile glass-panel">
        <div class="tile-tag tag-current" style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
          <span>Aktuell (CM)</span>
          ${diffBadgeHtml}
        </div>
        <div class="tile-price">${latest.price.toFixed(2)} €</div>
        <div class="tile-meta">
          <span>${itemNoun}: ${latestFlag} <span class="cm-badge cm-cond-${latestCondCode}">${latestCondLabel}</span></span>
          <span>Händler: ${latestSellerFlag} (${latest.matchedCountry})</span>
          <span>Datum: ${latestDate}</span>
        </div>
      </div>
      <div class="detail-tile glass-panel">
        <div class="tile-tag tag-first">Erster Scan</div>
        <div class="tile-price">${baseline.price.toFixed(2)} €</div>
        <div class="tile-meta">
          <span>${itemNoun}: ${baselineFlag} <span class="cm-badge cm-cond-${baselineCondCode}">${baselineCondLabel}</span></span>
          <span>Händler: ${baselineSellerFlag} (${baseline.matchedCountry})</span>
          <span>Datum: ${baselineDate}</span>
        </div>
      </div>
      <div class="detail-tile glass-panel" id="detail-tcgplayer-tile" style="border-color: rgba(59, 130, 246, 0.3); background: rgba(30, 58, 138, 0.15);">
        <div class="tile-tag" style="background: rgba(59, 130, 246, 0.2); color: #93c5fd; display: flex; align-items: center; justify-content: space-between;">
          <span>🇺🇸 TCGPlayer</span>
          <span style="font-size: 0.7rem; font-weight: 700;">USD</span>
        </div>
        <div class="tile-price" id="detail-tcgplayer-price" style="color: #60a5fa;">Lädt...</div>
        <div class="tile-meta" id="detail-tcgplayer-meta">
          <a href="${tcgplayerSearchUrl}" target="_blank" rel="noopener noreferrer" style="color: #93c5fd; text-decoration: underline; font-weight: 600;">TCGPlayer Angebot ↗</a>
        </div>
      </div>
    `;

    fetchTCGPlayerPrice(meta, { tcg: details.tcg }).then(tcgp => {
      const priceEl = statsSection.querySelector('#detail-tcgplayer-price');
      const metaEl = statsSection.querySelector('#detail-tcgplayer-meta');
      if (priceEl && tcgp?.priceUsd) {
        priceEl.textContent = `$ ${Number(tcgp.priceUsd).toFixed(2)}`;
        if (metaEl) {
          const parts = [];
          if (tcgp.lowPrice) parts.push(`<span>Low: $ ${Number(tcgp.lowPrice).toFixed(2)}</span>`);
          if (tcgp.midPrice) parts.push(`<span>Mid: $ ${Number(tcgp.midPrice).toFixed(2)}</span>`);
          parts.push(`<a href="${tcgp.url}" target="_blank" rel="noopener noreferrer" style="color: #93c5fd; text-decoration: underline; font-weight: 600;">TCGPlayer Angebot ↗</a>`);
          metaEl.innerHTML = parts.join('');
        }
      } else if (priceEl) {
        priceEl.textContent = 'Auf Anfrage';
        priceEl.style.fontSize = '1.1rem';
      }
    }).catch(() => {});

    // 2. Render SVG Chart
    if (filteredHistory.length < 2) {
      chartSection.innerHTML = `
        <div class="chart-header"><span class="chart-title">Preisentwicklung</span></div>
        <p style="text-align: center; color: var(--text-muted); font-size: 0.85rem; padding: 16px 0;">Sammle mehr Preisdaten durch zukünftige Scans, um die Kurve anzuzeigen.</p>
      `;
      return;
    }

    // Chart.js rendering for details view price history
    const sortedHistory = [...filteredHistory].sort((a, b) => new Date(a.scanned_at) - new Date(b.scanned_at));
    const labels = sortedHistory.map(h => new Date(h.scanned_at).toLocaleDateString('de-DE', {
      day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit'
    }));
    const prices = sortedHistory.map(h => h.price);
    const comments = sortedHistory.map(h => h.comment || '');

    chartSection.innerHTML = `
      <div class="chart-header" style="margin-bottom: 8px;">
        <span class="chart-title">Preisentwicklung</span>
      </div>
      <div class="chart-canvas-container">
        <canvas id="detailsValueChart"></canvas>
      </div>
    `;

    const canvas = chartSection.querySelector('#detailsValueChart');
    const ctx = canvas.getContext('2d');

    // Create minimalist shadcn monochrome gradient
    const gradient = ctx.createLinearGradient(0, 0, 0, 180);
    gradient.addColorStop(0, 'rgba(255, 255, 255, 0.12)');
    gradient.addColorStop(1, 'rgba(255, 255, 255, 0.0)');

    new Chart(ctx, {
      type: 'line',
      data: {
        labels: labels,
        datasets: [{
          label: 'Preis',
          data: prices,
          borderColor: '#ffffff',
          borderWidth: 2,
          backgroundColor: gradient,
          fill: true,
          tension: 0.3,
          pointRadius: prices.length < 15 ? 3 : 0,
          pointHoverRadius: 5,
          pointBackgroundColor: '#ffffff',
          pointBorderColor: '#09090b',
          pointBorderWidth: 2
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: false
          },
          tooltip: {
            mode: 'index',
            intersect: false,
            backgroundColor: '#18181b',
            titleColor: '#a1a1aa',
            bodyColor: '#ffffff',
            borderColor: 'rgba(255, 255, 255, 0.1)',
            borderWidth: 1,
            padding: 8,
            bodyFont: {
              family: '-apple-system, BlinkMacSystemFont, sans-serif',
              size: 11,
              weight: '600'
            },
            titleFont: {
              family: '-apple-system, BlinkMacSystemFont, sans-serif',
              size: 9
            },
            callbacks: {
              label: function(context) {
                let label = context.dataset.label || '';
                if (label) {
                  label += ': ';
                }
                if (context.parsed.y !== null) {
                  label += context.parsed.y.toFixed(2) + ' €';
                }
                const comment = comments[context.dataIndex];
                if (comment) {
                  return [label, `"${comment}"`];
                }
                return label;
              }
            }
          }
        },
        scales: {
          x: {
            grid: {
              display: false
            },
            ticks: {
              color: 'rgba(255, 255, 255, 0.4)',
              font: {
                size: 9,
                family: '-apple-system, BlinkMacSystemFont, sans-serif'
              },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 6
            }
          },
          y: {
            grid: {
              color: 'rgba(255, 255, 255, 0.05)',
              drawTicks: false
            },
            ticks: {
              color: 'rgba(255, 255, 255, 0.4)',
              font: {
                size: 9,
                family: '-apple-system, BlinkMacSystemFont, sans-serif'
              },
              padding: 8,
              callback: function(value) {
                return value.toFixed(2) + ' €';
              }
            }
          }
        }
      }
    });
  };

  // Bind dropdown filters selectors change event
  const selCond = filterSection.querySelector('#sel-cond');
  const selLang = filterSection.querySelector('#sel-lang');
  const selLoc = filterSection.querySelector('#sel-loc');

  const saveCardFiltersToDb = async () => {
    if (!currentUser || !details || !details.cardId) return;

    const condVal = details.selectedCondition !== 'ALL' ? details.selectedCondition : null;
    const langVal = details.selectedLanguage !== 'ALL' ? details.selectedLanguage : null;
    const locVal = details.selectedLocation !== 'ALL' ? details.selectedLocation : null;

    try {
      if (details.isMarked) {
        await supabase
          .from('marked_cards')
          .update({
            condition: condVal,
            language: langVal,
            seller_country: locVal
          })
          .eq('user_id', currentUser.id)
          .eq('card_id', details.cardId);

        const localMarked = markedCards.find(m => m.card_id === details.cardId);
        if (localMarked) {
          localMarked.condition = condVal;
          localMarked.language = langVal;
          localMarked.seller_country = locVal;
        }
      }

      if (details.isCollected) {
        const localColl = collectionCards.find(c => c.card_id === details.cardId);
        const updatedComment = formatCollectionMetaComment(condVal, langVal, locVal, localColl?.comment);
        await supabase
          .from('collection_cards')
          .update({
            comment: updatedComment
          })
          .eq('user_id', currentUser.id)
          .eq('card_id', details.cardId);

        if (localColl) {
          localColl.comment = updatedComment;
          localColl.condition = condVal;
          localColl.language = langVal;
          localColl.seller_country = locVal;
        }
      }
    } catch (e) {
      console.warn('Failed to auto-save filter preference:', e?.message || e);
    }
  };

  const onFilterChange = () => {
    details.selectedCondition = selCond.value;
    details.selectedLanguage = selLang.value;
    details.selectedLocation = selLoc.value;
    updatePricesAndChart();
    saveCardFiltersToDb();
  };

  selCond.addEventListener('change', onFilterChange);
  selLang.addEventListener('change', onFilterChange);
  selLoc.addEventListener('change', onFilterChange);

  // Navigation logic (Watchlist, Collection, or Search Grid) following ACTIVE sort & filter order
  cleanupDetailKeydownListener();

  let activeList = [];
  if (lastOriginScreen === 'collection') {
    activeList = getSortedCollectionCards();
  } else if (lastOriginScreen === 'watchlist') {
    activeList = getSortedWatchlistCards();
  } else if (lastOriginScreen === 'analytics' || lastOriginScreen === 'search') {
    if (typeof gridCards !== 'undefined' && gridCards && gridCards.length > 0) {
      activeList = gridCards;
    } else {
      activeList = getSortedWatchlistCards();
    }
  } else {
    const sortedColl = getSortedCollectionCards();
    const sortedWatch = getSortedWatchlistCards();
    if ((sortedColl || []).some(c => c && c.card_id === details.cardId)) {
      activeList = sortedColl;
    } else if ((sortedWatch || []).some(m => m && m.card_id === details.cardId)) {
      activeList = sortedWatch;
    } else if (typeof gridCards !== 'undefined' && gridCards && gridCards.length > 0) {
      activeList = gridCards;
    }
  }

  const currentIndex = activeList.findIndex(c => c.card_id === details.cardId);
  if (currentIndex !== -1) {
    const prevCard = currentIndex > 0 ? activeList[currentIndex - 1] : null;
    const nextCard = currentIndex < activeList.length - 1 ? activeList[currentIndex + 1] : null;

    // 1. Keyboard Arrow Key Navigation (Desktop & Mobile Keyboard)
    detailKeydownListener = (e) => {
      const activeEl = document.activeElement;
      const isInputFocused = activeEl && (
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT' ||
        activeEl.isContentEditable
      );
      if (isInputFocused) return;

      if (e.key === 'ArrowLeft' && prevCard) {
        e.preventDefault();
        loadCardDetails(prevCard.card_id, prevCard.tcg);
      } else if (e.key === 'ArrowRight' && nextCard) {
        e.preventDefault();
        loadCardDetails(nextCard.card_id, nextCard.tcg);
      }
    };
    document.addEventListener('keydown', detailKeydownListener);

    // 2. Desktop Arrow UI Buttons
    if (!checkIsMobile()) {
      if (prevCard) {
        const prevBtn = document.createElement('button');
        prevBtn.className = 'detail-nav-btn prev-btn';
        prevBtn.title = `Vorherige Karte (Pfeil Links): ${cleanCardName(prevCard.card_id)}`;
        prevBtn.innerHTML = `
          <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="24" height="24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
          </svg>
        `;
        prevBtn.addEventListener('click', () => {
          loadCardDetails(prevCard.card_id, prevCard.tcg);
        });
        wrapper.appendChild(prevBtn);
      }
      if (nextCard) {
        const nextBtn = document.createElement('button');
        nextBtn.className = 'detail-nav-btn next-btn';
        nextBtn.title = `Nächste Karte (Pfeil Rechts): ${cleanCardName(nextCard.card_id)}`;
        nextBtn.innerHTML = `
          <svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" width="24" height="24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        `;
        nextBtn.addEventListener('click', () => {
          loadCardDetails(nextCard.card_id, nextCard.tcg);
        });
        wrapper.appendChild(nextBtn);
      }
    }

    // 3. Mobile Touch Swipe Gestures
    let touchStartX = 0;
    let touchStartY = 0;
    
    wrapper.addEventListener('touchstart', (e) => {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }, { passive: true });

    wrapper.addEventListener('touchend', (e) => {
      if (e.changedTouches.length === 0) return;
      const touchEndX = e.changedTouches[0].clientX;
      const touchEndY = e.changedTouches[0].clientY;
      const deltaX = touchEndX - touchStartX;
      const deltaY = touchEndY - touchStartY;

      // Verify horizontal swipe (> 50px)
      if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 50) {
        if (deltaX > 0 && prevCard) {
          loadCardDetails(prevCard.card_id, prevCard.tcg);
        } else if (deltaX < 0 && nextCard) {
          loadCardDetails(nextCard.card_id, nextCard.tcg);
        }
      }
    }, { passive: true });
  }

  // --- Clipped Images Suggestions Logic ---
  const renderClippedImages = (images) => {
    let suggestionsContainer = detailBody.querySelector('#clipped-images-suggestions');
    if (images.length === 0) {
      if (suggestionsContainer) suggestionsContainer.remove();
      return;
    }

    if (!suggestionsContainer) {
      suggestionsContainer = document.createElement('div');
      suggestionsContainer.id = 'clipped-images-suggestions';
      suggestionsContainer.className = 'glass-panel';
      suggestionsContainer.style.cssText = 'display: flex; flex-direction: column; gap: 8px; padding: 12px; margin-top: 12px; border-radius: 8px; width: 100%;';
      suggestionsContainer.innerHTML = `
        <span style="font-size: 0.65rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-secondary); text-align: left;">Geclippte Bilder</span>
        <div class="suggestions-grid" style="display: flex; gap: 8px; overflow-x: auto; padding-bottom: 4px; scrollbar-width: thin;"></div>
      `;
      detailBody.appendChild(suggestionsContainer);
    }

    const grid = suggestionsContainer.querySelector('.suggestions-grid');
    grid.innerHTML = '';

    for (const imgRecord of images) {
      const itemWrapper = document.createElement('div');
      itemWrapper.style.cssText = 'position: relative; flex-shrink: 0; width: 44px; height: 44px;';

      const imgBtn = document.createElement('button');
      imgBtn.style.cssText = 'border: 2px solid var(--border-glass); border-radius: 6px; padding: 0; background: transparent; cursor: pointer; width: 100%; height: 100%; overflow: hidden; transition: all 0.2s ease; display: block;';

      const thumb = document.createElement('img');
      thumb.src = imgRecord.image;
      thumb.style.cssText = 'width: 100%; height: 100%; object-fit: cover;';
      imgBtn.appendChild(thumb);

      imgBtn.addEventListener('mouseenter', () => {
        imgBtn.style.borderColor = 'var(--primary)';
        imgBtn.style.transform = 'scale(1.05)';
      });
      imgBtn.addEventListener('mouseleave', () => {
        imgBtn.style.borderColor = 'var(--border-glass)';
        imgBtn.style.transform = 'scale(1)';
      });

      imgBtn.addEventListener('click', async () => {
        if (confirm("Möchtest du dieses geclippte Bild als Anzeigebild für diese Karte übernehmen?")) {
          try {
            const uploadedUrl = await uploadImageToStorage(details.cardId, imgRecord.image);

            // 1. Save globally in card_images table
            const { error: globalErr } = await supabase
              .from('card_images')
              .upsert({
                card_id: details.cardId,
                tcg: details.tcg,
                image_url: uploadedUrl,
                updated_at: new Date().toISOString()
              });

            if (globalErr) throw globalErr;

            // 2. Keep the private watchlist record updated
            await supabase
              .from('marked_cards')
              .delete()
              .eq('card_id', details.cardId)
              .eq('user_id', currentUser.id);

            const { error } = await supabase
              .from('marked_cards')
              .insert({
                user_id: currentUser.id,
                tcg: details.tcg,
                card_id: details.cardId,
                image_url: uploadedUrl
              });

            if (error) throw error;

            setCachedCardImage(details.cardId, uploadedUrl);
            await fetchMarkedCards(); // Refresh local watchlist copy
            details.imageUrl = uploadedUrl;
            const heroImg = detailBody.querySelector('.hero-img');
            if (heroImg) {
              heroImg.src = uploadedUrl;
            }
            alert("Bild erfolgreich übernommen!");
          } catch (err) {
            alert("Fehler beim Übernehmen: " + err.message);
          }
        }
      });

      const deleteBtn = document.createElement('button');
      deleteBtn.innerHTML = '&times;';
      deleteBtn.title = 'Bild löschen';
      deleteBtn.style.cssText = 'position: absolute; top: -4px; right: -4px; width: 14px; height: 14px; border-radius: 50%; background: rgba(220, 53, 69, 0.9); border: none; color: white; font-size: 10px; font-weight: bold; line-height: 12px; text-align: center; cursor: pointer; z-index: 10; display: flex; align-items: center; justify-content: center; box-shadow: 0 1px 3px rgba(0,0,0,0.3); transition: all 0.2s ease;';

      deleteBtn.addEventListener('mouseenter', () => {
        deleteBtn.style.background = '#dc3545';
        deleteBtn.style.transform = 'scale(1.2)';
      });
      deleteBtn.addEventListener('mouseleave', () => {
        deleteBtn.style.background = 'rgba(220, 53, 69, 0.9)';
        deleteBtn.style.transform = 'scale(1)';
      });

      deleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm("Möchtest du dieses geclippte Bild löschen?")) {
          const handleDeleteReply = (deleteEvent) => {
            document.removeEventListener('TCG_TRACKER_CLIPPED_IMAGES_REPLY', handleDeleteReply);
            renderClippedImages(deleteEvent.detail.images || []);
          };
          document.addEventListener('TCG_TRACKER_CLIPPED_IMAGES_REPLY', handleDeleteReply);

          document.dispatchEvent(new CustomEvent('TCG_TRACKER_DELETE_CLIPPED_IMAGE', {
            detail: { cardId: details.cardId, image: imgRecord.image, timestamp: imgRecord.timestamp }
          }));
        }
      });

      itemWrapper.appendChild(imgBtn);
      itemWrapper.appendChild(deleteBtn);
      grid.appendChild(itemWrapper);
    }
  };

  const handleClippedImagesReply = async (event) => {
    document.removeEventListener('TCG_TRACKER_CLIPPED_IMAGES_REPLY', handleClippedImagesReply);
    renderClippedImages(event.detail.images || []);
  };

  document.addEventListener('TCG_TRACKER_CLIPPED_IMAGES_REPLY', handleClippedImagesReply);

  // Auto clean-up if no extension reply is received
  setTimeout(() => {
    document.removeEventListener('TCG_TRACKER_CLIPPED_IMAGES_REPLY', handleClippedImagesReply);
  }, 1000);

  // Dispatch request to get clipped images
  document.dispatchEvent(new CustomEvent('TCG_TRACKER_GET_CLIPPED_IMAGES', {
    detail: { cardId: details.cardId }
  }));

  // Initial draw
  updatePricesAndChart();
  return wrapper;
}

// Modal Dialog to add Sealed Products (Displays, UPCs, ETBs, Promo Boxes, Tins, Blisters, etc.)
function parseCardmarketProductUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const urlObj = new URL(normalized);
    if (!urlObj.hostname.toLowerCase().includes('cardmarket.com')) return null;

    const parts = urlObj.pathname.split('/').filter(Boolean);
    if (parts.length > 0 && parts[0].length === 2 && /^[a-z]{2}$/i.test(parts[0])) {
      parts.shift();
    }
    const productsIdx = parts.findIndex(p => p.toLowerCase() === 'products');
    if (productsIdx === -1 || parts.length < productsIdx + 3) return null;
    const categorySlug = parts[productsIdx + 1];
    if (categorySlug.toLowerCase() === 'search') return null;

    const tcg = parts[0] || 'Pokemon';
    const cardId = '/' + parts.join('/');
    const info = classifyProductFromId(cardId);
    const meta = formatCardMeta(cardId, '', '', '', tcg);

    const langMap = { '1': 'EN', '2': 'FR', '3': 'DE', '4': 'ES', '5': 'IT', '7': 'JP', '8': 'ZH', '10': 'KO' };
    const langParam = urlObj.searchParams.get('language');
    const detectedLang = langParam ? (langMap[langParam] || null) : null;

    return {
      cardId,
      tcg,
      categorySlug,
      productType: info.productType,
      productTypeLabel: info.productTypeLabel,
      isSealed: info.isSealed,
      title: meta.nameDe,
      language: detectedLang
    };
  } catch (e) {
    return null;
  }
}

function openAddSealedProductModal(defaultTarget = 'collection', refreshContainer = null) {
  if (!currentUser) {
    showToast('Bitte zuerst einloggen.');
    return;
  }

  // Remove any stale dialog instance
  document.querySelectorAll('dialog.sealed-modal').forEach(el => el.remove());

  const dialog = document.createElement('dialog');
  dialog.className = 'sealed-modal';
  dialog.setAttribute('closedby', 'any');
  dialog.setAttribute('aria-labelledby', 'sealed-modal-title');

  const checkCollection = defaultTarget === 'collection';
  const checkWatchlist = defaultTarget === 'watchlist';

  dialog.innerHTML = `
    <div class="sealed-modal-inner">
      <div class="sealed-modal-header">
        <div>
          <span class="sealed-modal-eyebrow">Sealed Tracker</span>
          <h1 id="sealed-modal-title" class="sealed-modal-title">Display oder Promo Box speichern</h1>
        </div>
        <button type="button" class="sealed-modal-close" aria-label="Dialog schließen">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>

      <form id="sealed-add-form" class="sealed-modal-form" novalidate>
        <div class="sealed-field">
          <label for="sealed-cm-url">Cardmarket-Link <span class="sealed-optional">(optional – füllt automatisch aus)</span></label>
          <input
            type="url"
            id="sealed-cm-url"
            name="cardmarket_url"
            placeholder="https://www.cardmarket.com/de/Pokemon/Products/Box-Sets/..."
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            enterkeyhint="next"
            autofocus
          >
          <span id="sealed-url-status" class="sealed-field-hint" aria-live="polite"></span>
        </div>

        <div class="sealed-field">
          <label for="sealed-name">Produktname <span aria-hidden="true" class="sealed-required">*</span></label>
          <input
            type="text"
            id="sealed-name"
            name="product_name"
            placeholder="z.B. Pokémon 151 Ultra-Premium Collection"
            required
            minlength="2"
            maxlength="140"
            enterkeyhint="next"
          >
        </div>

        <div class="sealed-field-grid">
          <div class="sealed-field">
            <label for="sealed-category">Kategorie</label>
            <select id="sealed-category" name="category">
              <option value="Booster-Boxes">Display / Booster Box</option>
              <option value="UPC">UPC / Premium Box</option>
              <option value="Promo-Box">Promo Box / Collection Box</option>
              <option value="Elite-Trainer-Boxes">Elite Trainer Box (ETB)</option>
              <option value="Tins">Tin / Mini Tin</option>
              <option value="Blisters">Blister</option>
              <option value="Booster-Bundles">Booster Bundle</option>
              <option value="Boosters">Booster Pack</option>
              <option value="Theme-Decks">Starter / Theme Deck</option>
              <option value="Cases">Case</option>
              <option value="Sealed">Sonstiges Sealed</option>
            </select>
          </div>

          <div class="sealed-field">
            <label for="sealed-tcg">TCG</label>
            <select id="sealed-tcg" name="tcg">
              <option value="Pokemon">Pokémon</option>
              <option value="OnePiece">One Piece</option>
              <option value="YuGiOh">Yu-Gi-Oh!</option>
              <option value="Magic">Magic</option>
              <option value="Lorcana">Lorcana</option>
              <option value="DragonBall">Dragon Ball</option>
              <option value="Riftbound">Riftbound</option>
              <option value="Digimon">Digimon</option>
              <option value="StarWarsUnlimited">Star Wars Unlimited</option>
            </select>
          </div>
        </div>

        <div class="sealed-field-grid">
          <div class="sealed-field">
            <label for="sealed-language">Sprache</label>
            <select id="sealed-language" name="language">
              <option value="DE">Deutsch (DE)</option>
              <option value="EN">Englisch (EN)</option>
              <option value="JP">Japanisch (JP)</option>
              <option value="ZH">Chinesisch (ZH)</option>
              <option value="KO">Koreanisch (KO)</option>
              <option value="FR">Französisch (FR)</option>
              <option value="ALL">Alle Sprachen</option>
            </select>
          </div>

          <div class="sealed-field">
            <label for="sealed-location">Händlerstandort</label>
            <select id="sealed-location" name="seller_country">
              <option value="DE">Deutschland (DE)</option>
              <option value="ALL">Alle Länder (EU)</option>
            </select>
          </div>
        </div>

        <div class="sealed-field-grid">
          <div class="sealed-field">
            <label for="sealed-purchase-price">Einkaufspreis / EK (€) <span class="sealed-optional">(optional)</span></label>
            <input
              type="text"
              id="sealed-purchase-price"
              name="purchase_price"
              inputmode="decimal"
              placeholder="z.B. 139,90"
              enterkeyhint="next"
            >
          </div>

          <div class="sealed-field">
            <label for="sealed-market-price">Aktueller Marktpreis (€) <span class="sealed-optional">(optional)</span></label>
            <input
              type="text"
              id="sealed-market-price"
              name="market_price"
              inputmode="decimal"
              placeholder="z.B. 189,00"
              enterkeyhint="done"
            >
          </div>
        </div>

        <div class="sealed-field">
          <label for="sealed-image-file">Produktbild <span class="sealed-optional">(optional)</span></label>
          <input type="file" id="sealed-image-file" name="image_file" accept="image/*" class="sealed-file-input">
        </div>

        <fieldset class="sealed-targets-fieldset">
          <legend>Speichern in</legend>
          <div class="sealed-checkbox-row">
            <label class="sealed-checkbox-label">
              <input type="checkbox" id="sealed-save-collection" name="save_collection" ${checkCollection ? 'checked' : ''}>
              <span>Collection (Sammlung)</span>
            </label>
            <label class="sealed-checkbox-label">
              <input type="checkbox" id="sealed-save-watchlist" name="save_watchlist" ${checkWatchlist ? 'checked' : ''}>
              <span>Watchlist (Merkzettel)</span>
            </label>
          </div>
        </fieldset>

        <div id="sealed-form-error" class="sealed-form-error" role="status" aria-live="polite"></div>

        <div class="sealed-modal-actions">
          <button type="button" id="btn-sealed-cancel" class="btn btn-secondary">Abbrechen</button>
          <button type="submit" id="btn-sealed-submit" class="btn btn-primary">Produkt speichern</button>
        </div>
      </form>
    </div>
  `;

  document.body.appendChild(dialog);

  // Fallback light-dismiss for browsers without native dialog closedby support
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = isOutside(e); });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) dialog.close('cancel');
    });
  }

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    dialog.remove();
  });

  const closeBtn = dialog.querySelector('.sealed-modal-close');
  const cancelBtn = dialog.querySelector('#btn-sealed-cancel');
  closeBtn.addEventListener('click', () => dialog.close('cancel'));
  cancelBtn.addEventListener('click', () => dialog.close('cancel'));

  const form = dialog.querySelector('#sealed-add-form');
  const urlInput = dialog.querySelector('#sealed-cm-url');
  const urlStatus = dialog.querySelector('#sealed-url-status');
  const nameInput = dialog.querySelector('#sealed-name');
  const categorySelect = dialog.querySelector('#sealed-category');
  const tcgSelect = dialog.querySelector('#sealed-tcg');
  const langSelect = dialog.querySelector('#sealed-language');
  const locSelect = dialog.querySelector('#sealed-location');
  const purchaseInput = dialog.querySelector('#sealed-purchase-price');
  const marketInput = dialog.querySelector('#sealed-market-price');
  const fileInput = dialog.querySelector('#sealed-image-file');
  const chkCollection = dialog.querySelector('#sealed-save-collection');
  const chkWatchlist = dialog.querySelector('#sealed-save-watchlist');
  const errorBox = dialog.querySelector('#sealed-form-error');
  const submitBtn = dialog.querySelector('#btn-sealed-submit');

  let parsedCmUrl = null;

  const mapTypeToCategoryOption = (productType) => {
    const map = {
      'display': 'Booster-Boxes',
      'upc': 'UPC',
      'promo-box': 'Promo-Box',
      'etb': 'Elite-Trainer-Boxes',
      'tin': 'Tins',
      'blister': 'Blisters',
      'bundle': 'Booster-Bundles',
      'booster': 'Boosters',
      'deck': 'Theme-Decks',
      'case': 'Cases',
      'sealed': 'Sealed',
      'lot': 'Sealed',
      'set': 'Sealed'
    };
    return map[productType] || 'Sealed';
  };

  urlInput.addEventListener('input', () => {
    const raw = urlInput.value.trim();
    errorBox.textContent = '';
    if (!raw) {
      parsedCmUrl = null;
      urlStatus.textContent = '';
      urlStatus.classList.remove('is-matched');
      return;
    }

    const parsed = parseCardmarketProductUrl(raw);
    if (parsed) {
      parsedCmUrl = parsed;
      if (parsed.title && !nameInput.dataset.userEdited) {
        nameInput.value = parsed.title;
      }
      if (parsed.isSealed) {
        categorySelect.value = mapTypeToCategoryOption(parsed.productType);
      }
      const matchingTcg = Array.from(tcgSelect.options).find(
        opt => opt.value.toLowerCase() === parsed.tcg.toLowerCase()
      );
      if (matchingTcg) tcgSelect.value = matchingTcg.value;
      if (parsed.language) {
        const matchingLang = Array.from(langSelect.options).find(opt => opt.value === parsed.language);
        if (matchingLang) langSelect.value = matchingLang.value;
      }
      urlStatus.textContent = `Cardmarket-Link erkannt: ${parsed.productTypeLabel} · ${parsed.tcg}`;
      urlStatus.classList.add('is-matched');
    } else {
      parsedCmUrl = null;
      urlStatus.textContent = 'Kein gültiger Cardmarket-Produktlink erkannt (du kannst das Produkt trotzdem manuell speichern).';
      urlStatus.classList.remove('is-matched');
    }
  });

  nameInput.addEventListener('input', () => {
    nameInput.dataset.userEdited = nameInput.value.trim() ? 'true' : '';
    nameInput.removeAttribute('aria-invalid');
    errorBox.textContent = '';
  });

  const parseOptionalPrice = (raw) => {
    const cleaned = (raw || '').trim().replace(/€/g, '').replace(/\s+/g, '');
    if (!cleaned) return null;
    const normalized = cleaned.includes(',') && cleaned.includes('.')
      ? cleaned.replace(/\./g, '').replace(',', '.')
      : cleaned.replace(',', '.');
    const val = parseFloat(normalized);
    if (isNaN(val) || val < 0) return NaN;
    return parseFloat(val.toFixed(2));
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorBox.textContent = '';

    const productName = nameInput.value.trim();
    if (!productName || productName.length < 2) {
      nameInput.setAttribute('aria-invalid', 'true');
      errorBox.textContent = 'Bitte gib einen Produktnamen ein (mind. 2 Zeichen).';
      nameInput.focus();
      return;
    }

    const saveToCollection = chkCollection.checked;
    const saveToWatchlist = chkWatchlist.checked;
    if (!saveToCollection && !saveToWatchlist) {
      errorBox.textContent = 'Bitte wähle mindestens Collection oder Watchlist aus.';
      chkCollection.focus();
      return;
    }

    const purchasePrice = parseOptionalPrice(purchaseInput.value);
    if (Number.isNaN(purchasePrice)) {
      errorBox.textContent = 'Bitte gib einen gültigen Einkaufspreis ein (z.B. 139,90).';
      purchaseInput.focus();
      return;
    }

    const marketPrice = parseOptionalPrice(marketInput.value);
    if (Number.isNaN(marketPrice)) {
      errorBox.textContent = 'Bitte gib einen gültigen Marktpreis ein (z.B. 189,00).';
      marketInput.focus();
      return;
    }

    const tcg = parsedCmUrl?.tcg || tcgSelect.value || 'Pokemon';
    const categorySlug = categorySelect.value || 'Sealed';
    const language = langSelect.value || 'DE';
    const sellerCountry = locSelect.value || 'DE';

    const nameSlug = productName
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'Sealed-Product';

    const cardId = parsedCmUrl?.cardId || `/Manual/Sealed/${tcg}/${categorySlug}/${nameSlug}`;

    submitBtn.disabled = true;
    submitBtn.textContent = 'Wird gespeichert...';

    try {
      let uploadedImageUrl = null;
      const imageFile = fileInput.files?.[0];
      if (imageFile) {
        const base64Raw = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = (err) => reject(err);
          reader.readAsDataURL(imageFile);
        });
        uploadedImageUrl = await uploadImageToStorage(cardId, base64Raw);
        if (uploadedImageUrl) {
          await supabase.from('card_images').upsert({
            card_id: cardId,
            tcg,
            image_url: uploadedImageUrl,
            updated_at: new Date().toISOString()
          });
          setCachedCardImage(cardId, uploadedImageUrl);
        }
      }

      const nowIso = new Date().toISOString();

      if (saveToCollection) {
        const collectPayload = {
          user_id: currentUser.id,
          tcg,
          card_id: cardId,
          image_url: uploadedImageUrl,
          comment: formatCollectionMetaComment('SEALED', language, sellerCountry),
          created_at: nowIso
        };
        if (purchasePrice !== null) {
          collectPayload.purchase_price = purchasePrice;
        }
        const { error: collErr } = await supabase
          .from('collection_cards')
          .insert(collectPayload);
        if (collErr && collErr.code !== '23505') throw collErr;
        if (collErr && collErr.code === '23505' && purchasePrice !== null) {
          await supabase
            .from('collection_cards')
            .update({ purchase_price: purchasePrice, ...(uploadedImageUrl ? { image_url: uploadedImageUrl } : {}) })
            .eq('user_id', currentUser.id)
            .eq('card_id', cardId);
        }
      }

      if (saveToWatchlist) {
        const { error: markErr } = await supabase
          .from('marked_cards')
          .insert({
            user_id: currentUser.id,
            tcg,
            card_id: cardId,
            image_url: uploadedImageUrl,
            condition: 'SEALED',
            language,
            seller_country: sellerCountry,
            created_at: nowIso
          });
        if (markErr && markErr.code !== '23505') throw markErr;
      }

      if (marketPrice !== null && marketPrice > 0) {
        const metaPrefix = `[${language}|${sellerCountry}|SEALED${uploadedImageUrl ? `|${uploadedImageUrl}` : ''}]`;
        await supabase.from('price_history').insert({
          tcg,
          card_id: cardId,
          price: marketPrice,
          condition: 'SEALED',
          language,
          seller_country: sellerCountry,
          comment: metaPrefix,
          user_id: currentUser.id,
          scanned_at: nowIso
        });
      }

      await Promise.all([fetchMarkedCards(), fetchCollectionCards()]);
      updateDashboardTabCounts();

      dialog.close('saved');
      showToast(`"${productName}" erfolgreich gespeichert!`);

      const targetContainer = refreshContainer || document.getElementById('dashboard-tab-content');
      if (targetContainer && currentView === 'dashboard') {
        if (activeDashboardTab === 'watchlist') {
          renderWatchlistTab(targetContainer);
        } else if (activeDashboardTab === 'collection') {
          renderCollectionTab(targetContainer);
        }
      }
    } catch (err) {
      console.error('Failed to save sealed product:', err);
      errorBox.textContent = `Fehler beim Speichern: ${err.message || 'Unbekannter Fehler'}`;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Produkt speichern';
    }
  });

  dialog.showModal();
}

/**
 * Detail Modal for Cardmarket Official S3 Daily Price Guide items (Singles & Sealed Displays).
 * Displays Trend / Low / Avg7 / Avg30 / Holo-Trend and renders the daily Chart.js history
 * collected in `cm_price_guide_history`.
 */
async function openCardmarketGuideDetailModal(guideItem) {
  if (!guideItem) return;
  document.querySelectorAll('.cm-guide-modal-backdrop').forEach((el) => el.remove());

  const esc = (str) =>
    String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const fmtEur = (val) =>
    val !== null && val !== undefined && !isNaN(parseFloat(val))
      ? `${parseFloat(val).toFixed(2)} €`
      : '–';

  const backdrop = document.createElement('div');
  backdrop.className = 'cm-guide-modal-backdrop';

  const sealedBadge = guideItem.is_sealed
    ? renderSealedTypeBadgeHtml({ isSealed: true, productTypeLabel: guideItem.product_type_label })
    : '';

  const hasHolo =
    guideItem.trend_holo !== null && guideItem.trend_holo !== undefined && !isNaN(parseFloat(guideItem.trend_holo));

  backdrop.innerHTML = `
    <div class="cm-guide-modal" role="dialog" aria-modal="true" aria-label="${esc(guideItem.name)}">
      <div class="cm-guide-modal-header">
        <div style="display: flex; flex-direction: column; gap: 6px; min-width: 0;">
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
            <span class="watchlist-item-tcg">${esc(guideItem.tcg)}</span>
            ${sealedBadge}
            <span class="cm-guide-badge">S3 Price Guide</span>
          </div>
          <h3 class="cm-guide-modal-title">${esc(guideItem.name)}</h3>
          <span style="font-size: 0.74rem; color: var(--text-muted);">
            ${esc(guideItem.category_name || guideItem.product_type_label)} · ID #${esc(guideItem.id_product)} · Stand ${esc(guideItem.snapshot_date || 'heute')}
          </span>
        </div>
        <button type="button" class="cm-guide-modal-close" aria-label="Schließen">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>

      <div class="cm-guide-metrics-grid">
        <div class="cm-guide-metric-card">
          <span class="cm-guide-metric-label">Trend</span>
          <span class="cm-guide-metric-val">${fmtEur(guideItem.trend)}</span>
        </div>
        <div class="cm-guide-metric-card">
          <span class="cm-guide-metric-label">Ab (Low)</span>
          <span class="cm-guide-metric-val">${fmtEur(guideItem.low)}</span>
        </div>
        <div class="cm-guide-metric-card">
          <span class="cm-guide-metric-label">Ø 7 Tage</span>
          <span class="cm-guide-metric-val">${fmtEur(guideItem.avg7)}</span>
        </div>
        <div class="cm-guide-metric-card">
          <span class="cm-guide-metric-label">Ø 30 Tage</span>
          <span class="cm-guide-metric-val">${fmtEur(guideItem.avg30)}</span>
        </div>
        ${hasHolo ? `
          <div class="cm-guide-metric-card">
            <span class="cm-guide-metric-label">Holo Trend</span>
            <span class="cm-guide-metric-val">${fmtEur(guideItem.trend_holo)}</span>
          </div>
          <div class="cm-guide-metric-card">
            <span class="cm-guide-metric-label">Holo Low</span>
            <span class="cm-guide-metric-val">${fmtEur(guideItem.low_holo)}</span>
          </div>
        ` : ''}
      </div>

      <div class="cm-guide-chart-card">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <span style="font-size: 0.78rem; font-weight: 600; color: var(--text-secondary);">Täglicher Trend-Verlauf (S3)</span>
          <span class="cm-guide-history-meta" style="font-size: 0.7rem; color: var(--text-muted);">Lädt Verlauf…</span>
        </div>
        <div class="cm-guide-chart-wrap">
          <canvas class="cm-guide-chart-canvas"></canvas>
        </div>
      </div>

      <div class="cm-guide-footnote">
        Quelle: Offizieller täglicher Cardmarket S3 Price Guide (über alle Sprachen &amp; Zustände aggregiert). Für exakte DE/NM-Angebote nach Verkäuferland direkt auf Cardmarket öffnen.
      </div>

      <div class="cm-guide-modal-actions">
        <a href="${esc(guideItem.cardmarket_search_url)}" target="_blank" rel="noopener noreferrer" class="cm-guide-btn-primary">
          Auf Cardmarket öffnen ↗
        </a>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);

  let chartInstance = null;
  const closeModal = () => {
    if (chartInstance) {
      chartInstance.destroy();
      chartInstance = null;
    }
    document.removeEventListener('keydown', onEsc);
    backdrop.remove();
  };
  const onEsc = (e) => {
    if (e.key === 'Escape') closeModal();
  };
  document.addEventListener('keydown', onEsc);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  backdrop.querySelector('.cm-guide-modal-close')?.addEventListener('click', closeModal);

  const historyMetaEl = backdrop.querySelector('.cm-guide-history-meta');
  const canvas = backdrop.querySelector('.cm-guide-chart-canvas');
  const historyRows = await fetchCardmarketGuideHistory(guideItem.id_product, 180);

  if (!document.body.contains(backdrop)) return;

  const series = historyRows.length > 0
    ? historyRows
    : [{ snapshot_date: guideItem.snapshot_date || new Date().toISOString().slice(0, 10), trend: guideItem.trend, low: guideItem.low }];

  if (historyMetaEl) {
    historyMetaEl.textContent =
      series.length <= 1
        ? '1 Snapshot (wächst täglich)'
        : `${series.length} Tage`;
  }

  if (canvas) {
    const labels = series.map((r) => {
      const parts = String(r.snapshot_date || '').split('-');
      return parts.length === 3 ? `${parts[2]}.${parts[1]}.` : r.snapshot_date;
    });
    const trendData = series.map((r) => (r.trend !== null && r.trend !== undefined ? parseFloat(r.trend) : null));
    const lowData = series.map((r) => (r.low !== null && r.low !== undefined ? parseFloat(r.low) : null));

    chartInstance = new Chart(canvas.getContext('2d'), {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Trend (€)',
            data: trendData,
            borderColor: '#f4f4f5',
            backgroundColor: 'rgba(244, 244, 245, 0.08)',
            borderWidth: 2,
            tension: 0.25,
            fill: true,
            pointRadius: series.length <= 3 ? 4 : 2,
            pointHoverRadius: 5,
          },
          {
            label: 'Low (€)',
            data: lowData,
            borderColor: '#71717a',
            borderDash: [4, 4],
            borderWidth: 1.5,
            tension: 0.25,
            fill: false,
            pointRadius: series.length <= 3 ? 3 : 0,
            pointHoverRadius: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            display: true,
            labels: { color: '#a1a1aa', boxWidth: 10, font: { size: 11 } },
          },
          tooltip: {
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.y != null ? ctx.parsed.y.toFixed(2) + ' €' : '–'}`,
            },
          },
        },
        scales: {
          x: {
            ticks: { color: '#71717a', maxTicksLimit: 6, font: { size: 10 } },
            grid: { color: 'rgba(255,255,255,0.04)' },
          },
          y: {
            ticks: {
              color: '#71717a',
              font: { size: 10 },
              callback: (v) => `${Number(v).toFixed(0)} €`,
            },
            grid: { color: 'rgba(255,255,255,0.05)' },
          },
        },
      },
    });
  }
}

// Start PWA Router
init();

// Trigger Vercel Webhook Sync
