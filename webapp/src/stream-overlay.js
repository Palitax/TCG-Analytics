import { getGermanCardDetails, formatCardMeta, resolveOverlayNames } from './tcg-translations.js';
import { extractCardCode, parseCardCodeComponents } from './csv-parser.js';
import { saveManualPrice, removeManualPrice } from './manual-prices.js';
import {
  getEffectiveCardTags,
  renderCardTagPillsHtml,
} from './card-tags.js';
import {
  DEFAULT_WHATNOT_SETTINGS,
  WHATNOT_PRESETS,
  loadWhatnotSettings,
  saveWhatnotSettings,
  normalizeWhatnotSettings,
  parseLocalizedNumber,
  formatEuro,
  formatPercent,
  resolveCardBuyInPrice,
  evaluateWhatnotSale,
  calculateCardWhatnotMetrics,
} from './whatnot-calculator.js';

function escapeNoteHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

export function getCardmarketSearchUrl(item) {
  if (
    item.cardDetails?.cardmarket_url &&
    !String(item.cardDetails.cardmarket_url).startsWith('/Manual/') &&
    !String(item.cardDetails.cardmarket_url).includes('/Manual/')
  ) {
    const path = item.cardDetails.cardmarket_url.startsWith('/') ? item.cardDetails.cardmarket_url : `/${item.cardDetails.cardmarket_url}`;
    return `https://www.cardmarket.com${path}`;
  }

  const rawFullName = item.detectedName || item.rawName || '';
  let code = (item.detectedCode || item.rawCode || '').trim();
  if (!code && rawFullName) {
    code = extractCardCode(rawFullName) || '';
  }

  let searchQuery = '';

  const parsedComp = parseCardCodeComponents(code, rawFullName, item.rawSet || item.setNameDe || item.set);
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
    // 1. If code contains set code + number (e.g. "CBB4C 2805", "CBB4C 2805/07", "sv2a 173", "PAF 091/091")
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
      const fallbackCleanName = rawFullName.replace(/\([^)]*\)/g, '').split(/\s+LV\./i)[0].trim();
      const numOnly = code.split('/')[0];
      searchQuery = fallbackCleanName ? `${fallbackCleanName} ${numOnly}` : numOnly;
    } else {
      searchQuery = code.replace(/^([A-Za-z0-9]{2,6})\s+(\d{1,4})/i, '$1$2');
    }
  } else if (!searchQuery) {
    let cleanName = rawFullName.replace(/\([^)]*\)/g, '').split(/\s+LV\./i)[0].trim();
    if (!cleanName || cleanName.toLowerCase() === 'karte') cleanName = '';
    let cleanSet = (item.rawSet || item.setNameDe || item.cardDetails?.set_name || item.cardDetails?.expansion || '').trim();
    searchQuery = [cleanName, cleanSet].filter(Boolean).join(' ') || 'Karte';
  }

  const gameSlug = getGameSlug(item, code);
  const cmSearchUrl = new URL(`https://www.cardmarket.com/de/${gameSlug}/Products/Search`);
  cmSearchUrl.searchParams.set('searchString', searchQuery.trim());
  return cmSearchUrl.toString();
}

function getCountryFlag(countryCodeStr) {
  if (!countryCodeStr) return '🌐';
  const c = countryCodeStr.toUpperCase().trim();
  if (c === 'DE' || c === 'DEUTSCHLAND' || c === 'GERMANY') return '🇩🇪';
  if (c === 'EN' || c === 'UK' || c === 'GB' || c === 'GROSSBRITANNIEN') return '🇬🇧';
  if (c === 'US' || c === 'USA') return '🇺🇸';
  if (c === 'JP' || c === 'JAPAN') return '🇯🇵';
  if (c === 'FR' || c === 'FRANKREICH' || c === 'FRANCE') return '🇫🇷';
  if (c === 'IT' || c === 'ITALIEN' || c === 'ITALY') return '🇮🇹';
  if (c === 'ES' || c === 'SPANIEN' || c === 'SPAIN') return '🇪🇸';
  if (c === 'AT' || c === 'ÖSTERREICH' || c === 'AUSTRIA') return '🇦🇹';
  if (c === 'CH' || c === 'SCHWEIZ' || c === 'SWITZERLAND') return '🇨🇭';
  if (c === 'NL' || c === 'NIEDERLANDE' || c === 'NETHERLANDS') return '🇳🇱';
  if (c === 'ZH' || c === 'CHINA' || c === 'TAIWAN') return '🇨🇳';
  return '🌐';
}

function getLanguageFlag(langStr) {
  if (!langStr) return '🇬🇧';
  const l = langStr.toUpperCase().trim();
  if (l === 'DE' || l === 'DEUTSCH' || l === 'GERMAN') return '🇩🇪';
  if (l === 'EN' || l === 'ENGLISCH' || l === 'ENGLISH') return '🇬🇧';
  if (l === 'JP' || l === 'JAPANISCH' || l === 'JAPANESE') return '🇯🇵';
  if (l === 'FR' || l === 'FRANZÖSISCH' || l === 'FRENCH') return '🇫🇷';
  if (l === 'IT' || l === 'ITALIENISCH' || l === 'ITALIAN') return '🇮🇹';
  if (l === 'ES' || l === 'SPANISCH' || l === 'SPANISH') return '🇪🇸';
  if (l === 'ZH' || l === 'CHINESISCH' || l === 'CHINESE') return '🇨🇳';
  if (l === 'KO' || l === 'KOREANISCH' || l === 'KOREAN') return '🇰🇷';
  return '🌐';
}

function renderFilterBadges(filterInfo, rawCond, rawLang) {
  let cond = rawCond || 'NM';
  let sellerCountry = 'DE';
  let cardLang = rawLang || 'EN';
  const isManualPrice = Boolean(filterInfo && /manuell|manual/i.test(filterInfo));

  if (filterInfo && !isManualPrice) {
    const parts = filterInfo.split(',').map(s => s.trim());
    if (parts.length >= 3) {
      cond = parts[0] || cond;
      sellerCountry = parts[1] || sellerCountry;
      cardLang = parts[2] || cardLang;
    } else if (filterInfo.includes('|')) {
      const partsAlt = filterInfo.replace(/[\[\]]/g, '').split('|');
      if (partsAlt.length >= 3) {
        cardLang = partsAlt[0] || cardLang;
        sellerCountry = partsAlt[1] || sellerCountry;
        cond = partsAlt[2] || cond;
      }
    }
  }

  const sellerFlag = getCountryFlag(sellerCountry);
  const langFlag = getLanguageFlag(cardLang);

  return `
    <div class="so-filter-badges-row">
      ${isManualPrice ? `
        <span class="so-filter-badge is-manual" title="Manuell gepflegter & synchronisierter Preis">
          Manuell Sync
        </span>
      ` : ''}
      <span class="so-filter-badge is-cond" title="Zustand">
        ${cond}
      </span>
      <span class="so-filter-badge" title="Verkäufer Standort: ${sellerCountry}">
        ${sellerFlag} ${sellerCountry}
      </span>
      <span class="so-filter-badge" title="Kartensprache: ${cardLang}">
        ${langFlag} ${cardLang}
      </span>
    </div>
  `;
}

function getProxiedImageUrl(url) {
  if (!url) return null;
  if (typeof url === 'string') {
    if (url.includes('cardmarket.com')) {
      const isWeb = typeof window !== 'undefined' && window.location && window.location.protocol.startsWith('http');
      const origin = isWeb ? window.location.origin : '';
      return `${origin}/api/image-proxy?url=${encodeURIComponent(url)}`;
    }
    if (url.includes('api-supabase.rohdedigital.de')) {
      const isWeb = typeof window !== 'undefined' && window.location && window.location.protocol.startsWith('http');
      const origin = isWeb ? window.location.origin : '';
      return `${origin}/supabase-proxy${url.replace('https://api-supabase.rohdedigital.de', '')}`;
    }
  }
  return url;
}

export class StreamOverlay {
  constructor(container, options = {}) {
    this.container = container;
    this.queue = options.queue || [];
    this.currentIndex = 0;
    this.isFullscreen = false;
    this.isTransitioning = false;
    this.isListOpen = false;
    this.searchTerm = '';
    this.currentInputPrice = '';
    this.whatnotSettings = loadWhatnotSettings();
    this.isEditingBuyIn = false;
    this.isEditingCm = false;
    this.syncStatus = 'idle'; // 'idle' | 'syncing' | 'synced' | 'error'
    this.syncStatusText = '';
    this.onProgress = options.onProgress || null;
    this.onChange = options.onChange || null;
    this.onSyncRequest = options.onSyncRequest || null;
    this.onOpenExternalCm = options.onOpenExternalCm || null;
    this.getCardVote = typeof options.getCardVote === 'function' ? options.getCardVote : null;
    this.onRateCard = typeof options.onRateCard === 'function' ? options.onRateCard : null;
    this.onSaveStreamToHistory = typeof options.onSaveStreamToHistory === 'function' ? options.onSaveStreamToHistory : null;
    this.onOpenSavedHistoryEntry = typeof options.onOpenSavedHistoryEntry === 'function' ? options.onOpenSavedHistoryEntry : null;
    this.savedStreamEntryId = null;
    this.savedStreamAt = null;
    this.streamSaveTitle = '';
    this.streamSaveDate = '';
    this.noteSyncTimer = null;
    this.hasPendingNoteSync = false;
    this.keyListener = null;

    this.bindKeyboardShortcuts();
  }

  getDefaultStreamSaveMeta() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return {
      dateIso: `${yyyy}-${mm}-${dd}`,
      title: `Stream ${dd}.${mm}.${yyyy}`,
    };
  }

  resolveVoteForCard(card) {
    if (!card) return null;
    if (this.getCardVote) {
      const externalVote = this.getCardVote(card);
      if (externalVote === 'up' || externalVote === 'down') return externalVote;
      if (externalVote === null) return null;
    }
    return card.userVote === 'up' || card.userVote === 'down' ? card.userVote : null;
  }

  rateCard(card, vote) {
    if (!card) return;
    if (this.onRateCard) {
      const nextVote = this.onRateCard(card, vote);
      card.userVote = nextVote || null;
    } else {
      card.userVote = card.userVote === vote ? null : vote;
    }
    this.render();
  }

  setSyncStatus(status, text = '') {
    this.syncStatus = status || 'idle';
    this.syncStatusText = text || '';
    const syncBtn = this.container?.querySelector('#so-sync-trigger-btn');
    if (syncBtn) {
      syncBtn.disabled = this.syncStatus === 'syncing';
      syncBtn.dataset.state = this.syncStatus;
      const iconEl = syncBtn.querySelector('.so-sync-icon');
      const labelEl = syncBtn.querySelector('.so-sync-label');
      if (iconEl) {
        iconEl.classList.toggle('so-spin', this.syncStatus === 'syncing');
      }
      if (labelEl) {
        if (this.syncStatus === 'syncing') {
          labelEl.textContent = 'Sync...';
        } else if (this.syncStatus === 'error') {
          labelEl.textContent = 'Retry Sync';
        } else {
          labelEl.textContent = this.syncStatusText || 'Sync';
        }
      }
    }
  }

  getStats() {
    const totalCards = this.queue.length;
    const soldCards = this.queue.filter(c => c.isSold || (c.soldPrice !== undefined && c.soldPrice !== null && !isNaN(c.soldPrice)));
    const soldCount = soldCards.length;
    const totalRevenue = soldCards.reduce((acc, c) => acc + (Number(c.soldPrice) || 0), 0);
    const avgPrice = soldCount > 0 ? (totalRevenue / soldCount) : 0;

    let totalNetRevenue = 0;
    let totalBuyInSold = 0;
    let soldWithBuyInCount = 0;
    let totalProfitWithBuyIn = 0;

    for (const c of soldCards) {
      const sp = Number(c.soldPrice) || 0;
      const buyIn = resolveCardBuyInPrice(c);
      const evalRes = evaluateWhatnotSale(sp, buyIn, this.whatnotSettings);
      if (evalRes) {
        totalNetRevenue += evalRes.netPayout;
        if (buyIn !== null) {
          soldWithBuyInCount++;
          totalBuyInSold += buyIn;
          totalProfitWithBuyIn += evalRes.profit ?? 0;
        }
      }
    }

    return {
      totalCards,
      soldCount,
      totalRevenue,
      avgPrice,
      totalNetRevenue,
      totalBuyInSold,
      soldWithBuyInCount,
      totalProfitWithBuyIn,
    };
  }

  bindKeyboardShortcuts() {
    this.keyListener = (e) => {
      // Do not intercept shortcuts when native modal dialog is open
      if (this.container?.querySelector('#so-fees-dialog[open]')) {
        return;
      }

      // If typing in search input, only handle Escape
      if (document.activeElement?.id === 'so-list-search-inp') {
        if (e.code === 'Escape') {
          this.closeListModal();
        }
        return;
      }

      // If typing inside the card note textarea, only blur on Escape
      if (document.activeElement?.id === 'so-card-note-input') {
        if (e.code === 'Escape') {
          e.preventDefault();
          document.activeElement.blur();
        }
        return;
      }

      // If typing inside Buy-In input, handle only in that input's listener
      if (document.activeElement?.id === 'so-buyin-input') {
        return;
      }

      // If typing inside the price input, allow standard typing & Enter/Escape
      if (document.activeElement?.id === 'so-price-input') {
        if (e.code === 'Escape') {
          document.activeElement.blur();
        } else if (e.code === 'Enter' && !e.isComposing) {
          e.preventDefault();
          const soldBtn = this.container?.querySelector('#so-sold-btn');
          if (soldBtn) soldBtn.classList.add('sold-animated');
          this.markAsSold();
        }
        return;
      }

      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
        if (e.code === 'Escape') {
          this.closeListModal();
        }
        return;
      }

      if (e.code === 'KeyL') {
        e.preventDefault();
        this.toggleListModal();
      } else if (e.code === 'Escape') {
        if (this.isListOpen) {
          e.preventDefault();
          this.closeListModal();
        } else if (this.isFullscreen) {
          e.preventDefault();
          this.toggleFullscreen();
        }
      } else if (e.code === 'Enter' || e.code === 'Space') {
        if (!this.isListOpen) {
          e.preventDefault();
          const soldBtn = this.container?.querySelector('#so-sold-btn');
          if (soldBtn) soldBtn.classList.add('sold-animated');
          this.markAsSold();
        }
      } else if (e.code === 'ArrowRight') {
        if (!this.isListOpen) {
          e.preventDefault();
          this.nextCard();
        }
      } else if (e.code === 'ArrowLeft') {
        if (!this.isListOpen) {
          e.preventDefault();
          this.prevCard();
        }
      } else if (e.code === 'KeyF') {
        e.preventDefault();
        this.toggleFullscreen();
      } else if (!this.isListOpen && this.currentIndex < this.queue.length) {
        // Direct numeric keypad entry via physical keyboard
        if ((e.key >= '0' && e.key <= '9') || e.key === ',' || e.key === '.') {
          e.preventDefault();
          this.handleKeypadInput(e.key);
        } else if (e.key === 'Backspace') {
          e.preventDefault();
          this.handleKeypadInput('backspace');
        } else if (e.key === 'c' || e.key === 'C') {
          this.handleKeypadInput('clear');
        }
      }
    };
    window.addEventListener('keydown', this.keyListener);
  }

  destroy() {
    if (this.noteSyncTimer) {
      clearTimeout(this.noteSyncTimer);
      this.noteSyncTimer = null;
    }
    if (this.keyListener) {
      window.removeEventListener('keydown', this.keyListener);
      this.keyListener = null;
    }
  }

  flushNoteInput({ triggerOnChange = true, trim = true } = {}) {
    if (this.noteSyncTimer) {
      clearTimeout(this.noteSyncTimer);
      this.noteSyncTimer = null;
    }
    const currentCard = this.queue[this.currentIndex];
    const noteEl = this.container?.querySelector('#so-card-note-input');
    if (currentCard && noteEl) {
      const raw = String(noteEl.value || '').slice(0, 500);
      const nextVal = trim ? raw.trim() : raw;
      if ((currentCard.note || '') !== nextVal) {
        currentCard.note = nextVal;
        this.hasPendingNoteSync = true;
      }
      if (trim && noteEl.value !== nextVal) {
        noteEl.value = nextVal;
      }
    }
    if (triggerOnChange && this.hasPendingNoteSync) {
      this.hasPendingNoteSync = false;
      if (this.onChange) this.onChange(this.queue, this.currentIndex);
    } else if (!triggerOnChange) {
      this.hasPendingNoteSync = false;
    }
  }

  scheduleNoteSync(rawValue) {
    const currentCard = this.queue[this.currentIndex];
    if (!currentCard) return;
    const clamped = String(rawValue || '').slice(0, 500);
    currentCard.note = clamped;
    this.hasPendingNoteSync = true;

    const statusEl = this.container?.querySelector('#so-note-status');
    const clearBtn = this.container?.querySelector('#so-note-clear-btn');
    const noteCard = this.container?.querySelector('.so-note-card');
    const hasText = clamped.trim().length > 0;
    if (statusEl) {
      statusEl.textContent = hasText ? 'Speichert...' : 'Optional';
      statusEl.className = `so-note-status ${hasText ? 'is-saving' : ''}`;
    }
    if (clearBtn) {
      clearBtn.hidden = !hasText;
    }
    if (noteCard) {
      noteCard.classList.toggle('has-note', hasText);
    }

    if (this.noteSyncTimer) clearTimeout(this.noteSyncTimer);
    this.noteSyncTimer = setTimeout(() => {
      this.noteSyncTimer = null;
      if (!this.hasPendingNoteSync) return;
      this.hasPendingNoteSync = false;
      if (this.onChange) this.onChange(this.queue, this.currentIndex);
      const liveStatus = this.container?.querySelector('#so-note-status');
      if (liveStatus) {
        const savedHasText = (this.queue[this.currentIndex]?.note || '').trim().length > 0;
        liveStatus.textContent = savedHasText ? 'Gespeichert' : 'Optional';
        liveStatus.className = `so-note-status ${savedHasText ? 'is-saved' : ''}`;
      }
    }, 450);
  }

  loadQueue(items, options = {}) {
    const { index = 0, silent = true } = options || {};
    const activeEl = document.activeElement;
    const isTypingNote = activeEl && activeEl.id === 'so-card-note-input';
    const prevIndex = this.currentIndex;
    const prevDraftNote = isTypingNote ? activeEl.value : null;
    const prevSelStart = isTypingNote ? activeEl.selectionStart : null;
    const prevSelEnd = isTypingNote ? activeEl.selectionEnd : null;

    this.queue = Array.isArray(items) ? items : [];
    const safeIndex = Math.max(0, Math.min(Number.isFinite(index) ? index : 0, this.queue.length));
    this.currentIndex = safeIndex;
    this.isListOpen = false;
    this.isEditingBuyIn = false;
    this.isEditingCm = false;
    this.searchTerm = '';

    // Preserve actively edited note if a background sync lands on the same card
    if (isTypingNote && safeIndex === prevIndex && this.queue[this.currentIndex] && prevDraftNote !== null) {
      this.queue[this.currentIndex].note = prevDraftNote.slice(0, 500);
    }

    const activeCard = this.queue[this.currentIndex];
    this.currentInputPrice = (activeCard && activeCard.soldPrice != null) ? String(activeCard.soldPrice).replace('.', ',') : '';
    this.render();

    if (isTypingNote && safeIndex === prevIndex) {
      const nextNoteEl = this.container?.querySelector('#so-card-note-input');
      if (nextNoteEl) {
        nextNoteEl.focus();
        if (typeof prevSelStart === 'number' && typeof prevSelEnd === 'number') {
          try { nextNoteEl.setSelectionRange(prevSelStart, prevSelEnd); } catch {}
        }
      }
    }

    if (!silent && this.onChange) this.onChange(this.queue, this.currentIndex);
  }

  jumpToCard(index) {
    if (index < 0 || index >= this.queue.length) return;
    this.flushNoteInput({ triggerOnChange: false, trim: true });
    this.currentIndex = index;
    this.isListOpen = false;
    this.isEditingBuyIn = false;
    this.isEditingCm = false;
    const targetCard = this.queue[this.currentIndex];
    this.currentInputPrice = (targetCard && targetCard.soldPrice != null) ? String(targetCard.soldPrice).replace('.', ',') : '';
    this.render();
    if (this.onChange) this.onChange(this.queue, this.currentIndex);
  }

  startEditBuyIn() {
    if (this.currentIndex >= this.queue.length) return;
    this.isEditingCm = false;
    this.isEditingBuyIn = true;
    this.render();
    const buyInInput = this.container?.querySelector('#so-buyin-input');
    if (buyInInput) {
      buyInInput.focus();
      buyInInput.select();
    }
  }

  saveBuyInInput(rawValue) {
    if (this.currentIndex >= this.queue.length) return;
    const currentCard = this.queue[this.currentIndex];
    const parsed = parseLocalizedNumber(rawValue);

    if (parsed !== null && parsed > 0) {
      currentCard.buyInPrice = Math.round(parsed * 100) / 100;
      currentCard.buyInSource = 'manual';
    } else {
      currentCard.buyInPrice = null;
      currentCard.buyInSource = null;
      if (currentCard.whatnot && currentCard.whatnot.stueckpreis) {
        currentCard.whatnot.stueckpreis = '';
      }
    }

    this.isEditingBuyIn = false;
    this.render();
    if (this.onChange) this.onChange(this.queue, this.currentIndex);
  }

  cancelEditBuyIn() {
    this.isEditingBuyIn = false;
    this.render();
  }

  startEditCmPrice() {
    if (this.currentIndex >= this.queue.length) return;
    this.isEditingBuyIn = false;
    this.isEditingCm = true;
    this.render();
    const cmInput = this.container?.querySelector('#so-cm-input');
    if (cmInput) {
      cmInput.focus();
      cmInput.select();
    }
  }

  saveCmPriceInput(rawValue) {
    if (this.currentIndex >= this.queue.length) return;
    const currentCard = this.queue[this.currentIndex];
    const parsed = parseLocalizedNumber(rawValue);
    const codeKey = (currentCard.detectedCode || currentCard.rawCode || currentCard.detectedName || currentCard.rawName || '').trim();

    if (parsed !== null && parsed >= 0) {
      const rounded = Math.round(parsed * 100) / 100;
      currentCard.lastPrice = rounded;
      currentCard.isManualPrice = true;
      currentCard.priceSource = 'manual';
      currentCard.status = 'matched';
      currentCard.lastCheckRelative = 'Manuell';
      currentCard.filterInfo = 'Manuell hinterlegt';
      if (codeKey) {
        saveManualPrice(codeKey, rounded, {
          name: currentCard.detectedName || currentCard.rawName,
          set: currentCard.setNameDe || currentCard.rawSet,
          tcg: currentCard.tcg,
          language: currentCard.rawLanguage,
          condition: currentCard.rawCondition,
          cardmarket_url: currentCard.cardDetails?.cardmarket_url
        });
      }
    } else {
      currentCard.lastPrice = null;
      currentCard.isManualPrice = false;
      currentCard.lastCheckRelative = null;
      currentCard.filterInfo = null;
      currentCard.status = 'needs_review';
      if (codeKey) {
        removeManualPrice(codeKey);
      }
    }

    this.isEditingCm = false;
    this.render();
    if (this.onChange) this.onChange(this.queue, this.currentIndex);
  }

  cancelEditCmPrice() {
    this.isEditingCm = false;
    this.render();
  }

  openFeesDialog() {
    const dialog = this.container?.querySelector('#so-fees-dialog');
    if (dialog && typeof dialog.showModal === 'function' && !dialog.open) {
      dialog.showModal();
      this.updateFeesDialogPreview(dialog);
    }
  }

  getActivePreviewPrice(card) {
    if (this.currentInputPrice && this.currentInputPrice.trim() !== '') {
      const parsed = parseLocalizedNumber(this.currentInputPrice);
      if (parsed !== null && parsed >= 0) {
        return { price: parsed, isTyped: true };
      }
    }
    if (card && typeof card.lastPrice === 'number' && card.lastPrice > 0) {
      return { price: card.lastPrice, isTyped: false };
    }
    return { price: null, isTyped: false };
  }

  renderLivePayoutBarHtml(card) {
    if (!card) return '';
    const metrics = calculateCardWhatnotMetrics(card, this.whatnotSettings);
    const { price, isTyped } = this.getActivePreviewPrice(card);
    if (price === null) {
      return `<span class="so-payout-muted">Gib einen Verkaufspreis ein für die Live-Netto-Berechnung</span>`;
    }

    const evalRes = evaluateWhatnotSale(price, metrics.buyInPrice, this.whatnotSettings);
    if (!evalRes) return '';

    const netStr = formatEuro(evalRes.netPayout);
    const isBelowMin = metrics.minWhatnotPrice !== null && price + 1e-9 < metrics.minWhatnotPrice;

    let profitBadge = '';
    if (metrics.buyInPrice !== null && evalRes.profit !== null) {
      const sign = evalRes.profit >= 0 ? '+' : '−';
      const profitCls = evalRes.profit >= 0 ? 'is-positive' : 'is-negative';
      profitBadge = `<span class="so-payout-pill ${profitCls}">Gewinn ${sign}${formatEuro(Math.abs(evalRes.profit))}</span>`;
    } else if (isBelowMin) {
      profitBadge = `<span class="so-payout-pill is-warn">Unter Min. (${formatEuro(metrics.minWhatnotPrice)})</span>`;
    } else if (metrics.minWhatnotPrice !== null) {
      profitBadge = `<span class="so-payout-pill is-positive">Über Min.</span>`;
    }

    const prefixLabel = isTyped ? 'Netto nach Geb. & St.:' : 'Bei CM-Preis netto:';
    return `
      <span class="so-payout-label">${prefixLabel} <strong class="so-payout-val">${netStr}</strong></span>
      ${profitBadge}
    `;
  }

  toggleListModal() {
    this.isListOpen = !this.isListOpen;
    this.render();
  }

  closeListModal() {
    this.isListOpen = false;
    this.render();
  }

  handleKeypadInput(key) {
    if (this.currentIndex >= this.queue.length) return;
    let str = this.currentInputPrice || '';

    if (key === 'clear' || key === 'C') {
      str = '';
    } else if (key === 'backspace' || key === 'Backspace' || key === 'Delete') {
      str = str.slice(0, -1);
    } else if (key === ',' || key === '.') {
      if (!str.includes(',')) {
        str = str === '' ? '0,' : str + ',';
      }
    } else if (/^[0-9]$/.test(key)) {
      if (str.includes(',')) {
        const parts = str.split(',');
        if (parts[1].length < 2) {
          str += key;
        }
      } else {
        if (str === '0') {
          str = key;
        } else if (str.length < 6) {
          str += key;
        }
      }
    }

    this.currentInputPrice = str;
    this.updatePriceDisplay();
  }

  setPricePreset(val) {
    if (typeof val === 'number') {
      this.currentInputPrice = (Math.round(val * 100) / 100).toString().replace('.', ',');
    } else if (typeof val === 'string') {
      this.currentInputPrice = val;
    }
    this.updatePriceDisplay();
  }

  adjustPrice(delta) {
    let currentVal = 0;
    if (this.currentInputPrice && this.currentInputPrice.trim() !== '') {
      currentVal = parseFloat(this.currentInputPrice.replace(',', '.')) || 0;
    } else {
      const currentCard = this.queue[this.currentIndex];
      currentVal = (currentCard && typeof currentCard.lastPrice === 'number') ? currentCard.lastPrice : 0;
    }
    const newVal = Math.max(0, currentVal + delta);
    this.setPricePreset(newVal);
  }

  getSoldButtonLabel(card) {
    if (this.currentInputPrice && this.currentInputPrice.trim() !== '') {
      const parsed = parseFloat(this.currentInputPrice.replace(',', '.'));
      if (!isNaN(parsed)) {
        return `Verkauft für ${parsed.toFixed(2).replace('.', ',')} €`;
      }
    }
    if (card && typeof card.lastPrice === 'number') {
      return `Verkauft für ${card.lastPrice.toFixed(2).replace('.', ',')} € (CM)`;
    }
    return 'Als verkauft markieren';
  }

  updatePriceDisplay() {
    const inputEl = this.container?.querySelector('#so-price-input');
    const soldBtnText = this.container?.querySelector('#so-sold-btn-text');
    const clearBtn = this.container?.querySelector('#so-input-clear');
    const currentCard = this.queue[this.currentIndex];

    const val = this.currentInputPrice || '';
    if (inputEl && inputEl.value !== val) {
      inputEl.value = val;
    }

    if (soldBtnText) {
      soldBtnText.textContent = this.getSoldButtonLabel(currentCard);
    }

    if (clearBtn) {
      clearBtn.style.display = val ? 'flex' : 'none';
    }

    const livePayoutBar = this.container?.querySelector('#so-live-payout-bar');
    if (livePayoutBar && currentCard) {
      livePayoutBar.innerHTML = this.renderLivePayoutBarHtml(currentCard);
    }
  }

  nextCard() {
    if (this.isTransitioning) return;
    this.flushNoteInput({ triggerOnChange: false, trim: true });
    this.isTransitioning = true;

    const grid = this.container.querySelector('.so-content-grid');
    if (grid) grid.classList.add('so-slide-out');

    setTimeout(() => {
      if (this.currentIndex < this.queue.length - 1) {
        this.currentIndex++;
      } else {
        this.currentIndex = this.queue.length; // Finished
      }
      const nextCard = this.queue[this.currentIndex];
      this.isEditingBuyIn = false;
      this.isEditingCm = false;
      this.currentInputPrice = (nextCard && nextCard.soldPrice != null) ? String(nextCard.soldPrice).replace('.', ',') : '';

      this.render();
      if (this.onChange) this.onChange(this.queue, this.currentIndex);
      const newGrid = this.container.querySelector('.so-content-grid');
      if (newGrid) {
        newGrid.classList.add('so-slide-in');
        setTimeout(() => {
          newGrid.classList.remove('so-slide-in');
          this.isTransitioning = false;
        }, 250);
      } else {
        this.isTransitioning = false;
      }
    }, 200);
  }

  prevCard() {
    if (this.isTransitioning) return;
    this.flushNoteInput({ triggerOnChange: false, trim: true });
    this.isTransitioning = true;

    const grid = this.container.querySelector('.so-content-grid');
    if (grid) grid.classList.add('so-slide-out');

    setTimeout(() => {
      if (this.currentIndex > 0) {
        this.currentIndex--;
      }
      const prevCard = this.queue[this.currentIndex];
      this.isEditingBuyIn = false;
      this.isEditingCm = false;
      this.currentInputPrice = (prevCard && prevCard.soldPrice != null) ? String(prevCard.soldPrice).replace('.', ',') : '';

      this.render();
      if (this.onChange) this.onChange(this.queue, this.currentIndex);
      const newGrid = this.container.querySelector('.so-content-grid');
      if (newGrid) {
        newGrid.classList.add('so-slide-in');
        setTimeout(() => {
          newGrid.classList.remove('so-slide-in');
          this.isTransitioning = false;
        }, 250);
      } else {
        this.isTransitioning = false;
      }
    }, 200);
  }

  markAsSold(explicitPrice) {
    if (this.isTransitioning) return;
    if (this.currentIndex >= this.queue.length) return;
    this.flushNoteInput({ triggerOnChange: false, trim: true });

    const currentCard = this.queue[this.currentIndex];
    let finalPrice = 0;

    if (explicitPrice !== undefined && explicitPrice !== null && !isNaN(explicitPrice)) {
      finalPrice = explicitPrice;
    } else if (this.currentInputPrice && this.currentInputPrice.trim() !== '') {
      const parsed = parseFloat(this.currentInputPrice.replace(',', '.'));
      finalPrice = isNaN(parsed) ? (currentCard?.lastPrice || 0) : parsed;
    } else if (currentCard && typeof currentCard.lastPrice === 'number') {
      finalPrice = currentCard.lastPrice;
    } else {
      finalPrice = 0;
    }

    currentCard.isSold = true;
    currentCard.soldPrice = finalPrice;
    currentCard.soldAt = new Date().toISOString();

    this.isTransitioning = true;

    const grid = this.container.querySelector('.so-content-grid');
    if (grid) grid.classList.add('so-slide-out');

    setTimeout(() => {
      if (this.currentIndex < this.queue.length - 1) {
        this.currentIndex++;
      } else {
        this.currentIndex = this.queue.length;
      }
      const nextCard = this.queue[this.currentIndex];
      this.isEditingBuyIn = false;
      this.isEditingCm = false;
      this.currentInputPrice = (nextCard && nextCard.soldPrice != null) ? String(nextCard.soldPrice).replace('.', ',') : '';

      this.render();
      if (this.onChange) this.onChange(this.queue, this.currentIndex);

      const newGrid = this.container.querySelector('.so-content-grid');
      if (newGrid) {
        newGrid.classList.add('so-slide-in');
        setTimeout(() => {
          newGrid.classList.remove('so-slide-in');
          this.isTransitioning = false;
        }, 250);
      } else {
        this.isTransitioning = false;
      }
    }, 200);
  }

  toggleFullscreen() {
    this.isFullscreen = !this.isFullscreen;
    const activeView = this.container.querySelector('.stream-overlay-active');
    
    if (this.isFullscreen) {
      if (activeView) activeView.classList.add('is-fullscreen');
      try {
        if (this.container.requestFullscreen) {
          this.container.requestFullscreen();
        }
      } catch (e) {}
    } else {
      if (activeView) activeView.classList.remove('is-fullscreen');
      try {
        if (document.exitFullscreen) {
          document.exitFullscreen();
        }
      } catch (e) {}
    }
    this.render();
  }

  renderCardListItemHtml(card, originalIndex, currentIndex) {
    const resolved = resolveOverlayNames(card);
    const nameDe = resolved.nameDe;
    const nameEn = resolved.nameEn;
    const setNameDe = resolved.setNameDe;
    const cardCode = resolved.cardCode;
    const variantTag = resolved.variantTag;
    const isCurrent = originalIndex === currentIndex;
    const isSold = card.isSold || originalIndex < currentIndex;
    const hasPrice = card.lastPrice !== null && card.lastPrice !== undefined;
    const priceDisplay = hasPrice ? `${card.lastPrice.toFixed(2).replace('.', ',')} €` : '-';
    const soldPriceDisplay = (card.soldPrice !== undefined && card.soldPrice !== null) ? `${Number(card.soldPrice).toFixed(2).replace('.', ',')} €` : null;
    const rawImage = card.imageUrl || card.cardDetails?.image_url || null;
    const imageSrc = getProxiedImageUrl(rawImage);
    const langFlag = getLanguageFlag(card.rawLanguage);
    const metrics = calculateCardWhatnotMetrics(card, this.whatnotSettings);
    const currentVote = this.resolveVoteForCard(card);
    const cardTags = getEffectiveCardTags(card);
    const cardTagsHtml = renderCardTagPillsHtml(cardTags, {
      size: 'sm',
      maxVisible: 3,
      tagSource: card.tagSource || null,
    });

    return `
      <div class="so-list-card-item ${isCurrent ? 'is-current' : ''} ${isSold ? 'is-sold' : ''} ${currentVote === 'up' ? 'is-vote-up' : ''} ${currentVote === 'down' ? 'is-vote-down' : ''}" data-card-idx="${originalIndex}">
        <div class="so-list-index-badge">#${originalIndex + 1}</div>
        ${imageSrc ? `<img src="${imageSrc}" class="so-list-thumb" alt="${nameDe}" onerror="this.onerror=null; this.src='/logo.png';" />` : `
          <div class="so-list-thumb-placeholder">🃏</div>
        `}
        <div class="so-list-info">
          <div class="so-list-title-de"><span class="so-list-lang-prefix">Deutsch:</span> ${nameDe}</div>
          ${nameEn ? `<div class="so-list-title-en">Original: ${nameEn}</div>` : ''}
          <div class="so-list-set-code">
            <span>${setNameDe}</span>
            ${cardCode ? `<span>• <strong>${cardCode}</strong></span>` : ''}
            ${variantTag ? `<span class="so-list-pill" style="background: rgba(168,85,247,0.15); color: #d8b4fe; border-color: rgba(168,85,247,0.3); font-weight: 700;">${variantTag}</span>` : ''}
          </div>
          <div style="display: flex; gap: 6px; margin-top: 4px; align-items: center; flex-wrap: wrap;">
            ${cardTagsHtml}
            <span class="so-list-pill">${card.rawCondition || 'NM'}</span>
            <span class="so-list-pill">${langFlag} ${card.rawLanguage || 'EN'}</span>
            ${this.whatnotSettings.showBuyIn && metrics.buyInPrice !== null ? `<span class="so-list-pill is-ek">EK ${formatEuro(metrics.buyInPrice)}</span>` : ''}
            ${metrics.minWhatnotPrice !== null ? `<span class="so-list-pill is-whatnot" title="Min. Whatnot (${metrics.basis === 'buy_in' ? 'Break-Even EK' : 'Basis CM'})">Min. ${formatEuro(metrics.minWhatnotPrice)}</span>` : ''}
            ${isCurrent ? `<span class="so-list-status-badge current">Aktiv</span>` : ''}
            ${isSold ? `<span class="so-list-status-badge sold">✓ Verkauft ${soldPriceDisplay ? `(${soldPriceDisplay})` : ''}</span>` : ''}
            ${card.note && card.note.trim() ? `<span class="so-list-pill is-note" title="${escapeNoteHtml(card.note.trim())}">Notiz</span>` : ''}
          </div>
        </div>
        <div class="so-list-right-col">
          <div class="so-list-vote-actions" role="group" aria-label="Karte bewerten">
            <button
              type="button"
              class="so-list-vote-btn is-up ${currentVote === 'up' ? 'is-active' : ''}"
              data-list-vote="up"
              data-card-idx="${originalIndex}"
              aria-pressed="${currentVote === 'up' ? 'true' : 'false'}"
              title="Upvote / Favorit (auch im Kenzo Tool grün)"
              aria-label="Upvote für ${nameDe}"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="${currentVote === 'up' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M7 10v12" />
                <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
              </svg>
            </button>
            <button
              type="button"
              class="so-list-vote-btn is-down ${currentVote === 'down' ? 'is-active' : ''}"
              data-list-vote="down"
              data-card-idx="${originalIndex}"
              aria-pressed="${currentVote === 'down' ? 'true' : 'false'}"
              title="Downvote (auch im Kenzo Tool rot)"
              aria-label="Downvote für ${nameDe}"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="${currentVote === 'down' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M17 14V2" />
                <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
              </svg>
            </button>
          </div>
          <div class="so-list-price">
            <div>${soldPriceDisplay || priceDisplay}</div>
            <div style="font-size: 0.6875rem; color: #71717a; font-weight: 500;">${soldPriceDisplay ? 'Verkaufspreis' : 'CM Preis'}</div>
          </div>
        </div>
      </div>
    `;
  }

  renderFeesDialogHtml(activeCard) {
    const s = this.whatnotSettings;
    const fmtInput = (n) => String(Math.round(Number(n) * 100) / 100).replace('.', ',');

    return `
      <dialog id="so-fees-dialog" class="so-fees-dialog" aria-labelledby="so-fees-dialog-title" closedby="any">
        <div class="so-fees-dialog-shell">
          <div class="so-fees-dialog-header">
            <div>
              <h1 id="so-fees-dialog-title" class="so-fees-dialog-title">Whatnot Gebühren & Steuern</h1>
              <p class="so-fees-dialog-subtitle">Berechnet den minimalen Verkaufspreis pro Karte automatisch.</p>
            </div>
            <button type="button" class="so-list-close-btn" id="so-fees-close-btn" aria-label="Dialog schließen">✕</button>
          </div>

          <form id="so-fees-form" method="dialog" class="so-fees-form">
            <div class="so-fees-presets">
              <span class="so-fees-section-label">Vorlagen</span>
              <div class="so-fees-preset-row">
                ${Object.values(WHATNOT_PRESETS).map((preset) => `
                  <button type="button" class="so-fees-preset-btn" data-preset="${preset.id}">
                    ${preset.label}
                  </button>
                `).join('')}
              </div>
            </div>

            <div class="so-fees-fields-grid">
              <div class="so-fees-field">
                <label for="so-fee-commission">Whatnot Provision (%)</label>
                <input type="text" id="so-fee-commission" name="commissionPct" inputmode="decimal" value="${fmtInput(s.commissionPct)}" autocomplete="off" autocorrect="off" spellcheck="false" />
              </div>
              <div class="so-fees-field">
                <label for="so-fee-processing">Zahlungsgebühr (%)</label>
                <input type="text" id="so-fee-processing" name="processingPct" inputmode="decimal" value="${fmtInput(s.processingPct)}" autocomplete="off" autocorrect="off" spellcheck="false" />
              </div>
              <div class="so-fees-field">
                <label for="so-fee-fixed">Fixgebühr / Verkauf (€)</label>
                <input type="text" id="so-fee-fixed" name="processingFixed" inputmode="decimal" value="${fmtInput(s.processingFixed)}" autocomplete="off" autocorrect="off" spellcheck="false" />
              </div>
              <div class="so-fees-field">
                <label for="so-fee-vat">USt auf Gebühren (%)</label>
                <input type="text" id="so-fee-vat" name="feeVatPct" inputmode="decimal" value="${fmtInput(s.feeVatPct)}" autocomplete="off" autocorrect="off" spellcheck="false" />
              </div>
              <div class="so-fees-field">
                <label for="so-fee-extra">Zusatzkosten / Karte (€)</label>
                <input type="text" id="so-fee-extra" name="extraFixedCost" inputmode="decimal" value="${fmtInput(s.extraFixedCost)}" autocomplete="off" autocorrect="off" spellcheck="false" />
              </div>
              <div class="so-fees-field">
                <label for="so-fee-taxrate">Steuersatz / USt (%)</label>
                <input type="text" id="so-fee-taxrate" name="taxRatePct" inputmode="decimal" value="${fmtInput(s.taxRatePct)}" autocomplete="off" autocorrect="off" spellcheck="false" ${s.taxMode === 'none' ? 'disabled' : ''} />
              </div>
            </div>

            <fieldset class="so-tax-fieldset">
              <legend>Steuer-Modell (DE / EU)</legend>
              <div class="so-tax-radio-list">
                <label class="so-tax-radio-option" for="so-tax-standard">
                  <input type="radio" id="so-tax-standard" name="taxMode" value="standard_vat" ${s.taxMode === 'standard_vat' ? 'checked' : ''} />
                  <span class="so-tax-radio-copy">
                    <strong>Regelbesteuerung (USt auf Verkaufspreis)</strong>
                    <small>z. B. 19% MwSt aus dem Brutto-Verkaufspreis</small>
                  </span>
                </label>
                <label class="so-tax-radio-option" for="so-tax-margin">
                  <input type="radio" id="so-tax-margin" name="taxMode" value="margin_vat" ${s.taxMode === 'margin_vat' ? 'checked' : ''} />
                  <span class="so-tax-radio-copy">
                    <strong>Differenzbesteuerung (§ 25a UStG)</strong>
                    <small>19% USt nur auf die Marge (Verkaufspreis − EK)</small>
                  </span>
                </label>
                <label class="so-tax-radio-option" for="so-tax-none">
                  <input type="radio" id="so-tax-none" name="taxMode" value="none" ${s.taxMode === 'none' ? 'checked' : ''} />
                  <span class="so-tax-radio-copy">
                    <strong>Kleinunternehmer (§ 19 UStG) / Keine USt</strong>
                    <small>0% Verkaufs-USt (ggf. 19% USt auf Gebühren oben setzen)</small>
                  </span>
                </label>
              </div>
            </fieldset>

            <div class="so-fees-checkbox-row">
              <input type="checkbox" id="so-fee-show-buyin" name="showBuyIn" ${s.showBuyIn ? 'checked' : ''} />
              <label for="so-fee-show-buyin">Einkaufspreis (EK) im Stream Overlay anzeigen</label>
            </div>

            <div class="so-fees-preview-box" id="so-fees-live-preview" aria-live="polite"></div>

            <div class="so-fees-dialog-footer">
              <button type="button" class="shadcn-btn shadcn-btn-secondary" id="so-fees-reset-btn">Standard</button>
              <div class="so-fees-footer-right">
                <button type="button" class="shadcn-btn shadcn-btn-secondary" id="so-fees-cancel-btn">Abbrechen</button>
                <button type="submit" class="shadcn-btn shadcn-btn-primary" value="save">Übernehmen</button>
              </div>
            </div>
          </form>
        </div>
      </dialog>
    `;
  }

  readSettingsFromDialog(dialog) {
    if (!dialog) return { ...this.whatnotSettings };
    const form = dialog.querySelector('#so-fees-form');
    if (!form) return { ...this.whatnotSettings };
    const checkedTaxMode = form.querySelector('input[name="taxMode"]:checked')?.value || this.whatnotSettings.taxMode;

    return normalizeWhatnotSettings({
      commissionPct: form.querySelector('#so-fee-commission')?.value,
      processingPct: form.querySelector('#so-fee-processing')?.value,
      processingFixed: form.querySelector('#so-fee-fixed')?.value,
      feeVatPct: form.querySelector('#so-fee-vat')?.value,
      extraFixedCost: form.querySelector('#so-fee-extra')?.value,
      taxRatePct: form.querySelector('#so-fee-taxrate')?.value,
      taxMode: checkedTaxMode,
      showBuyIn: Boolean(form.querySelector('#so-fee-show-buyin')?.checked),
    });
  }

  updateFeesDialogPreview(dialog) {
    const previewEl = dialog?.querySelector('#so-fees-live-preview');
    if (!previewEl) return;

    const draft = this.readSettingsFromDialog(dialog);
    const activeCard = this.queue[this.currentIndex];
    const activeBuyIn = resolveCardBuyInPrice(activeCard);
    const activeCm = activeCard && typeof activeCard.lastPrice === 'number' && activeCard.lastPrice > 0 ? activeCard.lastPrice : null;

    const sampleCard = activeBuyIn !== null
      ? { buyInPrice: activeBuyIn, lastPrice: activeCm }
      : activeCm !== null
        ? { buyInPrice: null, lastPrice: activeCm }
        : { buyInPrice: 10, lastPrice: 15 };

    const sampleLabel = activeBuyIn !== null
      ? `Aktuelle Karte (EK ${formatEuro(activeBuyIn)})`
      : activeCm !== null
        ? `Aktuelle Karte (CM ${formatEuro(activeCm)})`
        : 'Beispielkarte (EK 10,00 €)';

    const metrics = calculateCardWhatnotMetrics(sampleCard, draft);
    const bd = metrics.breakdownAtMin;

    if (!bd || metrics.minWhatnotPrice === null) {
      previewEl.innerHTML = `<div class="so-preview-warn">Gebühren + Steuern überschreiten 100% — bitte Werte prüfen.</div>`;
      return;
    }

    previewEl.innerHTML = `
      <div class="so-preview-top">
        <span class="so-preview-heading">Rechenbeispiel · ${sampleLabel}</span>
        <span class="so-preview-min-val">Min. ${formatEuro(metrics.minWhatnotPrice)}</span>
      </div>
      <div class="so-preview-grid">
        <div><span>Provision (${formatPercent(draft.commissionPct)})</span><strong>−${formatEuro(bd.commission)}</strong></div>
        <div><span>Zahlung (${formatPercent(draft.processingPct)} + ${formatEuro(draft.processingFixed)})</span><strong>−${formatEuro(bd.processing)}</strong></div>
        ${draft.feeVatPct > 0 ? `<div><span>USt auf Gebühren (${formatPercent(draft.feeVatPct)})</span><strong>−${formatEuro(bd.feeVat)}</strong></div>` : ''}
        ${draft.extraFixedCost > 0 ? `<div><span>Zusatzkosten</span><strong>−${formatEuro(bd.extraFixedCost)}</strong></div>` : ''}
        <div><span>Verkaufssteuer</span><strong>−${formatEuro(bd.salesTax)}</strong></div>
        <div class="is-net"><span>Netto-Auszahlung</span><strong>${formatEuro(bd.netPayout)}</strong></div>
      </div>
    `;
  }

  attachFeesDialogEvents() {
    const dialog = this.container?.querySelector('#so-fees-dialog');
    if (!dialog) return;

    const form = dialog.querySelector('#so-fees-form');
    const closeBtn = dialog.querySelector('#so-fees-close-btn');
    const cancelBtn = dialog.querySelector('#so-fees-cancel-btn');
    const resetBtn = dialog.querySelector('#so-fees-reset-btn');
    const taxRateInput = dialog.querySelector('#so-fee-taxrate');

    const syncTaxRateDisabled = () => {
      if (!taxRateInput) return;
      const mode = dialog.querySelector('input[name="taxMode"]:checked')?.value;
      taxRateInput.disabled = mode === 'none';
    };

    if (closeBtn) {
      closeBtn.addEventListener('click', () => dialog.close('cancel'));
    }
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => dialog.close('cancel'));
    }

    // Fallback for browsers without native dialog closedby="any" (e.g. Safari / iPadOS)
    if (!('closedBy' in HTMLDialogElement.prototype)) {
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
          dialog.close('cancel');
        }
        pressedOutside = false;
      });
    }

    // Preset buttons
    dialog.querySelectorAll('.so-fees-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const presetId = btn.getAttribute('data-preset');
        const preset = WHATNOT_PRESETS[presetId];
        if (!preset) return;
        const fmt = (n) => String(n).replace('.', ',');
        const commEl = dialog.querySelector('#so-fee-commission');
        const procEl = dialog.querySelector('#so-fee-processing');
        const fixEl = dialog.querySelector('#so-fee-fixed');
        const vatEl = dialog.querySelector('#so-fee-vat');
        if (commEl) commEl.value = fmt(preset.commissionPct);
        if (procEl) procEl.value = fmt(preset.processingPct);
        if (fixEl) fixEl.value = fmt(preset.processingFixed);
        if (vatEl) vatEl.value = fmt(preset.feeVatPct);
        this.updateFeesDialogPreview(dialog);
      });
    });

    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        const d = DEFAULT_WHATNOT_SETTINGS;
        const fmt = (n) => String(n).replace('.', ',');
        dialog.querySelector('#so-fee-commission').value = fmt(d.commissionPct);
        dialog.querySelector('#so-fee-processing').value = fmt(d.processingPct);
        dialog.querySelector('#so-fee-fixed').value = fmt(d.processingFixed);
        dialog.querySelector('#so-fee-vat').value = fmt(d.feeVatPct);
        dialog.querySelector('#so-fee-extra').value = fmt(d.extraFixedCost);
        dialog.querySelector('#so-fee-taxrate').value = fmt(d.taxRatePct);
        const stdRadio = dialog.querySelector('#so-tax-standard');
        if (stdRadio) stdRadio.checked = true;
        const showBuyInEl = dialog.querySelector('#so-fee-show-buyin');
        if (showBuyInEl) showBuyInEl.checked = d.showBuyIn;
        syncTaxRateDisabled();
        this.updateFeesDialogPreview(dialog);
      });
    }

    if (form) {
      form.addEventListener('input', () => {
        syncTaxRateDisabled();
        this.updateFeesDialogPreview(dialog);
      });
      form.addEventListener('change', () => {
        syncTaxRateDisabled();
        this.updateFeesDialogPreview(dialog);
      });
    }

    dialog.addEventListener('close', () => {
      const action = dialog.returnValue;
      dialog.returnValue = '';
      if (action === 'save') {
        const nextSettings = this.readSettingsFromDialog(dialog);
        this.whatnotSettings = saveWhatnotSettings(nextSettings);
        this.render();
      }
    });
  }

  renderListDrawerHtml(totalCards, stats) {
    const q = (this.searchTerm || '').toLowerCase().trim();
    const pipelineCmTotal = this.queue.reduce((acc, card) => {
      const p = card && card.lastPrice !== null && card.lastPrice !== undefined && !isNaN(Number(card.lastPrice))
        ? Number(card.lastPrice)
        : 0;
      const qty = Math.max(1, parseInt(card?.quantity, 10) || 1);
      return acc + p * qty;
    }, 0);
    const filtered = this.queue.map((card, idx) => ({ card, originalIndex: idx })).filter(({ card, originalIndex }) => {
      if (!q) return true;
      const resolved = resolveOverlayNames(card);
      const nameDe = (resolved.nameDe || '').toLowerCase();
      const nameEn = (resolved.nameEn || '').toLowerCase();
      const setName = (resolved.setNameDe || '').toLowerCase();
      const code = (resolved.cardCode || '').toLowerCase();
      const tagsStr = getEffectiveCardTags(card).join(' ').toLowerCase();
      const indexStr = String(originalIndex + 1);
      return nameDe.includes(q) || nameEn.includes(q) || setName.includes(q) || code.includes(q) || tagsStr.includes(q) || indexStr === q;
    });

    return `
      <div class="so-list-drawer-backdrop" id="so-list-backdrop">
        <div class="so-list-drawer" id="so-list-drawer">
          <div class="so-list-header">
            <div style="display: flex; align-items: center; gap: 10px;">
              <span style="font-size: 1.25rem;">📋</span>
              <div>
                <h2 style="font-size: 1.1rem; font-weight: 700; color: #ffffff; margin: 0;">Karten-Übersicht</h2>
                <div style="font-size: 0.75rem; color: #a1a1aa;">
                  ${stats.soldCount} von ${totalCards} verkauft • Pipeline CM: <strong style="color: #4ade80;">${formatEuro(pipelineCmTotal)}</strong>
                </div>
              </div>
            </div>
            <button class="so-list-close-btn" id="so-list-close-btn" title="Schließen (Esc)">✕</button>
          </div>

          <div class="so-list-search-bar">
            <div style="position: relative;">
              <input type="text" class="so-list-search-input" id="so-list-search-inp" placeholder="Karte, Set, Nummer oder Code suchen..." value="${this.searchTerm || ''}" />
              ${this.searchTerm ? `<button id="so-list-clear-search" style="position: absolute; right: 10px; top: 50%; transform: translateY(-50%); background: none; border: none; color: #a1a1aa; cursor: pointer; font-size: 0.9rem;">✕</button>` : ''}
            </div>
          </div>

          <div class="so-list-scroll">
            ${filtered.length === 0 ? `
              <div style="text-align: center; padding: 48px 20px; color: #71717a;">
                Keine Karten für "<strong>${this.searchTerm}</strong>" gefunden.
              </div>
            ` : filtered.map(({ card, originalIndex }) => this.renderCardListItemHtml(card, originalIndex, this.currentIndex)).join('')}
          </div>
        </div>
      </div>
    `;
  }

  render() {
    if (!this.container) return;

    if (this.queue.length === 0) {
      const syncLabel = this.syncStatus === 'syncing' ? 'Sync...' : (this.syncStatus === 'error' ? 'Retry Sync' : 'Aus Cloud laden');
      this.container.innerHTML = `
        <div class="stream-overlay-empty glass-panel">
          <div class="empty-icon" style="margin-bottom: 1rem;">
            <svg style="width: 52px; height: 52px; color: #a1a1aa; margin: 0 auto; display: block;" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
          </div>
          <h2 style="font-size: 1.35rem; font-weight: 700; color: #ffffff; margin-bottom: 0.5rem;">Keine Karten in der Stream-Queue</h2>
          <p style="color: #a1a1aa; max-width: 440px; margin-top: 0.5rem; font-size: 0.875rem; line-height: 1.5;">
            Importiere eine CSV-Datei im Bulk Scan Tab und klicke auf <strong>"An Stream Overlay senden"</strong>, um deine Verkaufssession auf dem iPad zu starten!
          </p>
          ${this.onSyncRequest ? `
            <button class="so-btn-list-trigger so-btn-sync-trigger" id="so-sync-trigger-btn" data-state="${this.syncStatus}" style="margin-top: 1.25rem;" ${this.syncStatus === 'syncing' ? 'disabled' : ''}>
              <svg class="so-sync-icon ${this.syncStatus === 'syncing' ? 'so-spin' : ''}" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                <path d="M16 16h5v5" />
              </svg>
              <span class="so-sync-label">${syncLabel}</span>
            </button>
          ` : ''}
        </div>
      `;
      const emptySyncBtn = this.container.querySelector('#so-sync-trigger-btn');
      if (emptySyncBtn && this.onSyncRequest) {
        emptySyncBtn.addEventListener('click', () => this.onSyncRequest());
      }
      return;
    }

    const totalCards = this.queue.length;
    const stats = this.getStats();

    if (this.currentIndex >= totalCards) {
      const profitSign = stats.totalProfitWithBuyIn >= 0 ? '+' : '−';
      const profitColor = stats.totalProfitWithBuyIn >= 0 ? '#4ade80' : '#f87171';
      const defaults = this.getDefaultStreamSaveMeta();
      const currentTitleVal = this.streamSaveTitle || defaults.title;
      const currentDateVal = this.streamSaveDate || defaults.dateIso;
      const savedTimeStr = this.savedStreamAt
        ? new Date(this.savedStreamAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
        : '';

      this.container.innerHTML = `
        <div class="stream-overlay-finished glass-panel">
          <div class="finished-badge" style="display: inline-flex; align-items: center; gap: 8px;">
            <svg style="width: 16px; height: 16px; color: #4ade80;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span>Session beendet!</span>
          </div>
          <h1 style="font-size: 2.2rem; font-weight: 800; margin: 0.5rem 0; color: #ffffff;">Stream-Session abgeschlossen</h1>
          <div class="session-stats">
            <div class="stat-box">
              <span class="stat-label">Gesamtkarten</span>
              <span class="stat-val">${stats.totalCards}</span>
            </div>
            <div class="stat-box accent">
              <span class="stat-label">Verkaufte Karten</span>
              <span class="stat-val">${stats.soldCount}</span>
            </div>
            <div class="stat-box accent">
              <span class="stat-label">Ø Verkaufspreis</span>
              <span class="stat-val">${stats.soldCount > 0 ? formatEuro(stats.avgPrice) : '—'}</span>
            </div>
            <div class="stat-box accent">
              <span class="stat-label">Gesamtumsatz</span>
              <span class="stat-val" style="color: #4ade80;">${formatEuro(stats.totalRevenue)}</span>
            </div>
            <div class="stat-box">
              <span class="stat-label">Whatnot Netto</span>
              <span class="stat-val" style="color: #fbbf24;">${formatEuro(stats.totalNetRevenue)}</span>
            </div>
            ${stats.soldWithBuyInCount > 0 ? `
              <div class="stat-box">
                <span class="stat-label">Netto-Gewinn (${stats.soldWithBuyInCount} mit EK)</span>
                <span class="stat-val" style="color: ${profitColor};">${profitSign}${formatEuro(Math.abs(stats.totalProfitWithBuyIn))}</span>
              </div>
            ` : ''}
          </div>

          ${this.onSaveStreamToHistory ? `
            <div class="so-finish-save-card">
              <div class="so-finish-save-header">
                <div>
                  <h2 class="so-finish-save-title">Stream &amp; CSV im Verlauf sichern</h2>
                  <p class="so-finish-save-desc">
                    Speichert alle ${stats.totalCards} Karten inkl. Verkaufspreis, Cardmarket-Preis &amp; EK dauerhaft im CSV-Verlauf – dort kannst du sie jederzeit prüfen und nachträglich bewerten.
                  </p>
                </div>
                ${this.savedStreamEntryId ? `
                  <span class="so-finish-saved-pill">
                    <svg width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                    Gespeichert (${savedTimeStr})
                  </span>
                ` : ''}
              </div>
              <div class="so-finish-save-fields">
                <label class="so-finish-field">
                  <span>Stream-Name</span>
                  <input type="text" id="so-finish-stream-name" class="so-finish-input" value="${currentTitleVal.replace(/"/g, '&quot;')}" placeholder="z. B. Whatnot Stream Freitag" />
                </label>
                <label class="so-finish-field is-date">
                  <span>Stream-Datum</span>
                  <input type="date" id="so-finish-stream-date" class="so-finish-input" value="${currentDateVal}" min="2000-01-01" max="2099-12-31" />
                </label>
              </div>
              <div class="so-finish-save-actions">
                <button type="button" class="btn btn-primary btn-lg" id="so-save-history-btn">
                  <svg style="width: 16px; height: 16px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
                  </svg>
                  ${this.savedStreamEntryId ? 'Im CSV-Verlauf aktualisieren' : 'Stream im CSV-Verlauf speichern'}
                </button>
                <button type="button" class="btn btn-secondary btn-lg" id="so-download-stream-csv-btn">
                  <svg style="width: 16px; height: 16px;" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                  </svg>
                  Speichern &amp; CSV laden
                </button>
                ${this.savedStreamEntryId && this.onOpenSavedHistoryEntry ? `
                  <button type="button" class="btn btn-secondary btn-lg so-finish-open-verlauf-btn" id="so-open-saved-history-btn">
                    Im CSV-Verlauf öffnen &amp; bewerten →
                  </button>
                ` : ''}
              </div>
            </div>
          ` : ''}

          <div style="display: flex; gap: 12px; margin-top: 1rem; flex-wrap: wrap; justify-content: center;">
            <button class="btn btn-secondary btn-lg" id="so-finish-list-btn">
              📋 Karten-Liste ansehen
            </button>
            <button class="btn btn-secondary btn-lg" id="so-restart-btn">
              <svg style="width: 16px; height: 16px;" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              Session neu starten
            </button>
          </div>
        </div>
        ${this.isListOpen ? this.renderListDrawerHtml(totalCards, stats) : ''}
        ${this.renderFeesDialogHtml(null)}
      `;

      const nameInp = this.container.querySelector('#so-finish-stream-name');
      const dateInp = this.container.querySelector('#so-finish-stream-date');
      if (nameInp) {
        nameInp.addEventListener('input', (e) => {
          this.streamSaveTitle = e.target.value;
        });
      }
      if (dateInp) {
        dateInp.addEventListener('change', (e) => {
          this.streamSaveDate = e.target.value;
        });
      }

      const triggerSave = (downloadFile = false) => {
        if (!this.onSaveStreamToHistory) return;
        const chosenTitle = (nameInp?.value || this.streamSaveTitle || defaults.title).trim();
        const chosenDate = (dateInp?.value || this.streamSaveDate || defaults.dateIso).trim();
        this.streamSaveTitle = chosenTitle;
        this.streamSaveDate = chosenDate;
        const saved = this.onSaveStreamToHistory({
          queue: this.queue,
          displayName: chosenTitle,
          customDate: chosenDate,
          existingEntryId: this.savedStreamEntryId,
          downloadCsv: downloadFile,
        });
        if (saved?.id) {
          this.savedStreamEntryId = saved.id;
          this.savedStreamAt = Date.now();
          this.render();
        }
      };

      const saveHistoryBtn = this.container.querySelector('#so-save-history-btn');
      if (saveHistoryBtn) {
        saveHistoryBtn.addEventListener('click', () => triggerSave(false));
      }

      const downloadCsvBtn = this.container.querySelector('#so-download-stream-csv-btn');
      if (downloadCsvBtn) {
        downloadCsvBtn.addEventListener('click', () => triggerSave(true));
      }

      const openSavedBtn = this.container.querySelector('#so-open-saved-history-btn');
      if (openSavedBtn && this.onOpenSavedHistoryEntry && this.savedStreamEntryId) {
        openSavedBtn.addEventListener('click', () => {
          this.onOpenSavedHistoryEntry(this.savedStreamEntryId);
        });
      }

      const restartBtn = this.container.querySelector('#so-restart-btn');
      if (restartBtn) {
        restartBtn.addEventListener('click', () => {
          this.currentIndex = 0;
          this.isEditingBuyIn = false;
          const firstCard = this.queue[0];
          this.currentInputPrice = (firstCard && firstCard.soldPrice != null) ? String(firstCard.soldPrice).replace('.', ',') : '';
          this.render();
          if (this.onChange) this.onChange(this.queue, this.currentIndex);
        });
      }

      const finishListBtn = this.container.querySelector('#so-finish-list-btn');
      if (finishListBtn) {
        finishListBtn.addEventListener('click', () => {
          this.toggleListModal();
        });
      }

      this.attachListDrawerEvents();
      this.attachFeesDialogEvents();
      return;
    }

    const currentCard = this.queue[this.currentIndex];
    const resolved = resolveOverlayNames(currentCard);
    const cardCode = resolved.cardCode || 'Code k.A.';
    const nameDe = resolved.nameDe || 'Karte';
    const nameEn = resolved.nameEn || '';
    const setNameDe = resolved.setNameDe || 'TCG Set';
    const variantTag = resolved.variantTag;
    const variantLabel = resolved.variantLabel;

    const metrics = calculateCardWhatnotMetrics(currentCard, this.whatnotSettings);
    const hasPrice = metrics.cmPrice !== null;
    const priceDisplay = hasPrice ? formatEuro(metrics.cmPrice) : 'Keine DB-Daten';
    const checkDisplay = currentCard.lastCheckRelative || currentCard.lastCheckDate || 'Noch nicht gecheckt';
    const filterDisplay = currentCard.filterInfo || 'Standard Filter';
    const rawImage = currentCard.imageUrl || currentCard.cardDetails?.image_url || null;
    const imageSrc = getProxiedImageUrl(rawImage);
    const cmUrl = getCardmarketSearchUrl(currentCard);

    const filterBadgesHtml = renderFilterBadges(filterDisplay, currentCard.rawCondition, currentCard.rawLanguage);
    const soldButtonText = this.getSoldButtonLabel(currentCard);
    const displayVal = this.currentInputPrice || '';
    const buyInEditVal = metrics.buyInPrice !== null ? metrics.buyInPrice.toFixed(2).replace('.', ',') : '';
    const isMinAboveCm = metrics.basis === 'buy_in' && metrics.cmVsMinDiff !== null && metrics.cmVsMinDiff < 0;

    const basisBadgeHtml =
      metrics.basis === 'buy_in'
        ? `<span class="so-basis-pill is-ek">Break-Even EK</span>`
        : metrics.basis === 'cm'
          ? `<span class="so-basis-pill is-cm">Basis CM</span>`
          : `<span class="so-basis-pill">Kein Wert</span>`;

    let whatnotSubHtml = `<span class="so-kpi-sub-muted">EK oder CM nötig</span>`;
    if (metrics.breakdownAtMin && metrics.minWhatnotPrice !== null) {
      const feeStr = formatEuro(metrics.breakdownAtMin.totalFees);
      const taxStr = formatEuro(metrics.breakdownAtMin.salesTax);
      let spreadHtml = '';
      if (metrics.cmVsMinDiff !== null) {
        if (metrics.cmVsMinDiff >= 0) {
          spreadHtml = `<span class="so-spread-tag is-ok">${formatEuro(metrics.cmVsMinDiff)} unter CM</span>`;
        } else {
          spreadHtml = `<span class="so-spread-tag is-warn">${formatEuro(Math.abs(metrics.cmVsMinDiff))} über CM</span>`;
        }
      }
      whatnotSubHtml = `
        <span class="so-kpi-sub-muted">Geb. ${feeStr}${metrics.breakdownAtMin.salesTax > 0 ? ` · St. ${taxStr}` : ''}</span>
        ${spreadHtml}
      `;
    }

    const showBuyIn = this.whatnotSettings.showBuyIn;
    const buyInSourceLabel = currentCard.buyInSource === 'csv' ? 'CSV' : (metrics.buyInPrice !== null ? 'Manuell' : 'Optional');
    const activeVote = this.resolveVoteForCard(currentCard);
    const activeCardTags = getEffectiveCardTags(currentCard);
    const activeCardTagsHtml = renderCardTagPillsHtml(activeCardTags, {
      size: 'lg',
      maxVisible: 4,
      tagSource: currentCard.tagSource || null,
    });

    this.container.innerHTML = `
      <div class="stream-overlay-active glass-panel ${this.isFullscreen ? 'is-fullscreen' : ''}">
        ${this.isFullscreen ? `
          <button class="so-fullscreen-close" id="so-close-fs-btn" title="Vollbild beenden">
            ✕ Beenden
          </button>
        ` : ''}

        <div class="so-header">
          <div class="so-header-stats">
            <div class="so-stat-pill">
              <span class="so-live-dot"></span>
              <span>Karte <strong>${this.currentIndex + 1}</strong> von <strong>${totalCards}</strong></span>
            </div>
            <div class="so-stat-pill avg-price" title="Durchschnittlicher Verkaufspreis über ${stats.soldCount} verkaufte Karten">
              <span style="color: #4ade80; font-weight: 800;">Ø</span>
              <span>Verkaufspreis: <strong>${stats.soldCount > 0 ? stats.avgPrice.toFixed(2).replace('.', ',') + ' €' : '—'}</strong></span>
              ${stats.soldCount > 0 ? `<span class="so-stat-badge-sub">(${stats.soldCount} verkauft • ${stats.totalRevenue.toFixed(2).replace('.', ',')} €)</span>` : ''}
            </div>
          </div>

          <div style="display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap;">
            ${this.onSyncRequest ? `
              <button type="button" class="so-btn-list-trigger so-btn-sync-trigger" id="so-sync-trigger-btn" data-state="${this.syncStatus}" title="Neueste CSV aus der Cloud abrufen" ${this.syncStatus === 'syncing' ? 'disabled' : ''}>
                <svg class="so-sync-icon ${this.syncStatus === 'syncing' ? 'so-spin' : ''}" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                  <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                  <path d="M16 16h5v5" />
                </svg>
                <span class="so-sync-label">${this.syncStatus === 'syncing' ? 'Sync...' : (this.syncStatus === 'error' ? 'Retry Sync' : (this.syncStatusText || 'Sync'))}</span>
              </button>
            ` : ''}
            <button type="button" class="so-btn-list-trigger so-btn-fees-trigger" id="so-fees-trigger-btn" title="Whatnot Gebühren & Steuern konfigurieren (${metrics.summaryText})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="4" y1="21" x2="4" y2="14" />
                <line x1="4" y1="10" x2="4" y2="3" />
                <line x1="12" y1="21" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12" y2="3" />
                <line x1="20" y1="21" x2="20" y2="16" />
                <line x1="20" y1="12" x2="20" y2="3" />
                <line x1="1" y1="14" x2="7" y2="14" />
                <line x1="9" y1="8" x2="15" y2="8" />
                <line x1="17" y1="16" x2="23" y2="16" />
              </svg>
              <span>Gebühren</span>
            </button>
            <button type="button" class="so-btn-list-trigger" id="so-list-trigger-btn" title="Karten-Liste öffnen (Taste L)">
              <span>📋</span> Liste (${totalCards})
            </button>
            ${this.onSaveStreamToHistory ? `
              <button type="button" class="so-btn-list-trigger so-btn-finish-trigger" id="so-finish-stream-btn" title="Stream abschließen & komplett im CSV-Verlauf speichern">
                <svg width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span>Abschließen</span>
              </button>
            ` : ''}
            <button type="button" class="so-btn-fs-trigger" id="so-fs-trigger-btn" title="Vollbild Modus für iPad (Taste F)">
              ${this.isFullscreen ? '↙ Beenden' : '⛶ Vollbild'}
            </button>
          </div>
        </div>

        <div class="so-content-grid">
          <div class="so-image-container">
            ${imageSrc ? `<img src="${imageSrc}" alt="${nameDe}" class="so-card-img" onerror="this.onerror=null; this.src='/logo.png';" />` : `
              <div class="so-no-img-box">
                <svg style="width: 44px; height: 44px; color: #71717a; margin-bottom: 8px; opacity: 0.7;" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
                  <rect x="3" y="3" width="18" height="18" rx="3" />
                  <circle cx="8.5" cy="8.5" r="1.5" fill="currentColor" />
                  <path stroke-linecap="round" stroke-linejoin="round" d="M21 15l-5-5L5 21" />
                </svg>
                <div style="color: #a1a1aa; font-weight: 500; font-size: 0.875rem;">Kein Scan-Bild</div>
              </div>
            `}
          </div>

          <div class="so-details-container">
            <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap;">
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <div class="so-card-badge">${cardCode}</div>
                ${variantTag ? `
                  <div class="so-card-badge" style="background: rgba(168, 85, 247, 0.15); border-color: rgba(168, 85, 247, 0.35); color: #d8b4fe; font-weight: 700;">
                    ${variantLabel || variantTag}
                  </div>
                ` : ''}
                ${activeCardTagsHtml}
              </div>
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <div class="so-vote-group" role="group" aria-label="Karte bewerten">
                  <button
                    type="button"
                    id="so-vote-up-btn"
                    class="so-vote-btn is-up ${activeVote === 'up' ? 'is-active' : ''}"
                    aria-pressed="${activeVote === 'up' ? 'true' : 'false'}"
                    title="Grüner Daumen hoch: In Upvotes speichern & an Kenzo Tool senden"
                    aria-label="Karte positiv bewerten (Upvote)"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="${activeVote === 'up' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M7 10v12" />
                      <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
                    </svg>
                    <span>${activeVote === 'up' ? 'Upvoted' : 'Gut'}</span>
                  </button>
                  <button
                    type="button"
                    id="so-vote-down-btn"
                    class="so-vote-btn is-down ${activeVote === 'down' ? 'is-active' : ''}"
                    aria-pressed="${activeVote === 'down' ? 'true' : 'false'}"
                    title="Roter Daumen runter: In Downvotes speichern & an Kenzo Tool senden"
                    aria-label="Karte negativ bewerten (Downvote)"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="${activeVote === 'down' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M17 14V2" />
                      <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
                    </svg>
                    <span>${activeVote === 'down' ? 'Downvoted' : 'Schlecht'}</span>
                  </button>
                </div>
                <a href="${cmUrl}" target="_blank" rel="noopener noreferrer" id="so-cm-external-link" class="btn btn-secondary btn-sm">
                  Cardmarket ↗
                </a>
              </div>
            </div>

            <div class="so-header-and-note-row">
              <div class="so-card-header-block">
                <div class="so-card-set-banner">
                  <span class="so-set-icon">📁</span>
                  <span class="so-set-label">Set:</span>
                  <strong class="so-set-name">${setNameDe}</strong>
                </div>
                <h1 class="so-card-title"><span class="so-card-lang-prefix">Deutsch:</span> <span class="so-card-name-de">${nameDe}</span></h1>
                ${nameEn ? `<div class="so-card-subtitle-en">Original: ${nameEn}</div>` : ''}
              </div>

              <div class="so-note-card ${(currentCard.note || '').trim() ? 'has-note' : ''}">
                <div class="so-note-header">
                  <label for="so-card-note-input" class="so-note-label">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                    <span>Notiz</span>
                  </label>
                  <div class="so-note-header-right">
                    <span id="so-note-status" class="so-note-status ${(currentCard.note || '').trim() ? 'is-saved' : ''}" aria-live="polite">
                      ${(currentCard.note || '').trim() ? 'Gespeichert' : 'Optional'}
                    </span>
                    <button type="button" id="so-note-clear-btn" class="so-note-clear-btn" title="Notiz löschen" aria-label="Notiz löschen" ${(currentCard.note || '').trim() ? '' : 'hidden'}>✕</button>
                  </div>
                </div>
                <textarea
                  id="so-card-note-input"
                  class="so-note-textarea"
                  rows="3"
                  maxlength="500"
                  placeholder="Notiz zu dieser Karte im Stream..."
                  aria-label="Notiz für diese Karte im Stream"
                >${escapeNoteHtml(currentCard.note || '')}</textarea>
              </div>
            </div>

            <!-- 3-Column Financial KPI Grid: Buy-In (EK) -> Cardmarket (CM) -> Min. Whatnot -->
            <div class="so-kpi-grid ${showBuyIn ? 'cols-3' : 'cols-2'}">
              ${showBuyIn ? `
                <div class="so-kpi-card is-buyin ${this.isEditingBuyIn ? 'is-editing' : ''}">
                  <div class="so-kpi-top">
                    <span class="so-kpi-eyebrow">Einkauf (EK)</span>
                    <span class="so-kpi-tag ${metrics.buyInPrice !== null ? 'is-active' : ''}">${buyInSourceLabel}</span>
                  </div>
                  ${this.isEditingBuyIn ? `
                    <div class="so-buyin-edit-row">
                      <span class="so-buyin-currency">€</span>
                      <input type="text" id="so-buyin-input" class="so-buyin-input" inputmode="decimal" value="${buyInEditVal}" placeholder="0,00" autocomplete="off" aria-label="Einkaufspreis in Euro" />
                      <button type="button" class="so-buyin-action-btn is-save" id="so-buyin-save-btn" title="Speichern">✓</button>
                      <button type="button" class="so-buyin-action-btn is-cancel" id="so-buyin-cancel-btn" title="Abbrechen">✕</button>
                    </div>
                  ` : `
                    <button type="button" class="so-buyin-display-btn" id="so-buyin-edit-trigger" title="Einkaufspreis (EK) für diese Karte eingeben oder ändern">
                      <span class="so-kpi-value ${metrics.buyInPrice === null ? 'is-empty' : ''}">${metrics.buyInPrice !== null ? formatEuro(metrics.buyInPrice) : '—'}</span>
                      <span class="so-kpi-sub">
                        <span class="so-kpi-sub-muted">${metrics.buyInPrice !== null ? 'Tippen zum Ändern' : '+ EK eintragen'}</span>
                      </span>
                    </button>
                  `}
                </div>
              ` : ''}

              <div class="so-kpi-card is-cm ${this.isEditingCm ? 'is-editing' : ''}">
                <div class="so-kpi-top">
                  <span class="so-kpi-eyebrow">Cardmarket (CM)</span>
                  <span class="so-kpi-check-time" title="Letzter Preis-Check">${checkDisplay}</span>
                </div>
                ${this.isEditingCm ? `
                  <div class="so-buyin-edit-row">
                    <span class="so-buyin-currency">€</span>
                    <input type="text" id="so-cm-input" class="so-buyin-input" inputmode="decimal" value="${hasPrice ? Number(currentCard.lastPrice).toFixed(2).replace('.', ',') : ''}" placeholder="0,00" autocomplete="off" aria-label="Cardmarket Preis in Euro" />
                    <button type="button" class="so-buyin-action-btn is-save" id="so-cm-save-btn" title="Speichern">✓</button>
                    <button type="button" class="so-buyin-action-btn is-cancel" id="so-cm-cancel-btn" title="Abbrechen">✕</button>
                  </div>
                ` : `
                  <button type="button" class="so-buyin-display-btn" id="so-cm-edit-trigger" title="Cardmarket-Preis manuell überschreiben">
                    <span class="so-kpi-value ${hasPrice ? 'is-emerald' : 'is-empty'}">${priceDisplay}</span>
                    <span class="so-kpi-sub">
                      ${metrics.netAtCm !== null
                        ? `<span class="so-kpi-sub-muted">Netto: <strong>${formatEuro(metrics.netAtCm)}</strong> • Tippen zum Ändern</span>`
                        : `<span class="so-kpi-sub-muted">+ CM-Preis manuell eintragen</span>`}
                    </span>
                  </button>
                `}
              </div>

              <div class="so-kpi-card is-whatnot ${isMinAboveCm ? 'is-alert' : ''}">
                <div class="so-kpi-top">
                  <span class="so-kpi-eyebrow">Min. Whatnot</span>
                  ${basisBadgeHtml}
                </div>
                <div class="so-kpi-value ${metrics.minWhatnotPrice !== null ? (isMinAboveCm ? 'is-danger' : 'is-amber') : 'is-empty'}">
                  ${metrics.minWhatnotPrice !== null ? formatEuro(metrics.minWhatnotPrice) : '—'}
                </div>
                <div class="so-kpi-sub">
                  ${whatnotSubHtml}
                </div>
              </div>
            </div>

            <!-- Compact Check Filter & Fee Formula Bar -->
            <div class="so-meta-strip">
              ${filterBadgesHtml}
              <button type="button" class="so-formula-chip" id="so-formula-chip-btn" title="Whatnot Gebühren & Steuern anpassen">
                <span>${metrics.summaryText}</span>
              </button>
            </div>

            <!-- Quick-Sell Terminal with Zahlenraster -->
            <div class="so-sell-terminal">
              <div class="so-terminal-header">
                <div class="so-terminal-label">Verkaufspreis eingeben</div>
                <div class="so-quick-chips">
                  ${metrics.minWhatnotPrice !== null ? `
                    <button type="button" class="so-quick-chip chip-min" id="so-chip-min-btn" title="Min. Whatnot Preis übernehmen">
                      Min ${formatEuro(metrics.minWhatnotPrice)}
                    </button>
                  ` : ''}
                  ${metrics.cmPrice !== null ? `
                    <button type="button" class="so-quick-chip chip-cm" id="so-chip-cm-btn" title="Cardmarket Preis übernehmen">
                      CM ${formatEuro(metrics.cmPrice)}
                    </button>
                  ` : ''}
                </div>
              </div>

              <div class="so-terminal-body">
                <!-- Price Display Input -->
                <div class="so-price-input-box">
                  <div class="so-input-currency">€</div>
                  <input type="text" class="so-price-display-input" id="so-price-input" 
                         inputmode="decimal" placeholder="0,00" value="${displayVal}" autocomplete="off" />
                  <button type="button" class="so-input-clear-btn" id="so-input-clear" title="Löschen" style="display: ${displayVal ? 'flex' : 'none'};">✕</button>
                </div>

                <!-- Live Whatnot Net Payout & Profit Indicator -->
                <div class="so-live-payout-bar" id="so-live-payout-bar" aria-live="polite">
                  ${this.renderLivePayoutBarHtml(currentCard)}
                </div>

                <!-- Touch-friendly Zahlenraster (Numpad) -->
                <div class="so-numpad-grid">
                  <button type="button" class="so-numpad-btn" data-key="1">1</button>
                  <button type="button" class="so-numpad-btn" data-key="2">2</button>
                  <button type="button" class="so-numpad-btn" data-key="3">3</button>
                  <button type="button" class="so-numpad-btn" data-key="4">4</button>
                  <button type="button" class="so-numpad-btn" data-key="5">5</button>
                  <button type="button" class="so-numpad-btn" data-key="6">6</button>
                  <button type="button" class="so-numpad-btn" data-key="7">7</button>
                  <button type="button" class="so-numpad-btn" data-key="8">8</button>
                  <button type="button" class="so-numpad-btn" data-key="9">9</button>
                  <button type="button" class="so-numpad-btn" data-key=",">,</button>
                  <button type="button" class="so-numpad-btn" data-key="0">0</button>
                  <button type="button" class="so-numpad-btn action-backspace" data-key="backspace" title="Rücktaste">⌫</button>
                </div>
              </div>

              <!-- High-Contrast SOLD Button -->
              <div class="so-action-bar">
                <button class="so-btn-sold" id="so-sold-btn">
                  <span class="sold-icon">✓</span>
                  <span class="sold-text" id="so-sold-btn-text">${soldButtonText}</span>
                </button>
              </div>
            </div>

            <div class="so-nav-row">
              <button class="so-shadcn-nav-btn" id="so-prev-btn" ${this.currentIndex === 0 ? 'disabled' : ''}>
                <span>◄</span> Vorherige
              </button>
              <button class="so-shadcn-nav-btn" id="so-skip-btn">
                Überspringen <span>►</span>
              </button>
            </div>
          </div>
        </div>
      </div>
      ${this.isListOpen ? this.renderListDrawerHtml(totalCards, stats) : ''}
      ${this.renderFeesDialogHtml(currentCard)}
    `;

    // Event Listeners
    const syncBtn = this.container.querySelector('#so-sync-trigger-btn');
    if (syncBtn && this.onSyncRequest) {
      syncBtn.addEventListener('click', () => this.onSyncRequest());
    }

    const feesBtn = this.container.querySelector('#so-fees-trigger-btn');
    if (feesBtn) {
      feesBtn.addEventListener('click', () => this.openFeesDialog());
    }

    const formulaChipBtn = this.container.querySelector('#so-formula-chip-btn');
    if (formulaChipBtn) {
      formulaChipBtn.addEventListener('click', () => this.openFeesDialog());
    }

    const buyInEditTrigger = this.container.querySelector('#so-buyin-edit-trigger');
    if (buyInEditTrigger) {
      buyInEditTrigger.addEventListener('click', () => this.startEditBuyIn());
    }

    const buyInInput = this.container.querySelector('#so-buyin-input');
    const buyInSaveBtn = this.container.querySelector('#so-buyin-save-btn');
    const buyInCancelBtn = this.container.querySelector('#so-buyin-cancel-btn');

    if (buyInSaveBtn && buyInInput) {
      buyInSaveBtn.addEventListener('click', () => this.saveBuyInInput(buyInInput.value));
    }
    if (buyInCancelBtn) {
      buyInCancelBtn.addEventListener('click', () => this.cancelEditBuyIn());
    }
    if (buyInInput) {
      buyInInput.addEventListener('input', (e) => {
        let clean = e.target.value.replace(/[^0-9,\.]/g, '').replace('.', ',');
        const commaIdx = clean.indexOf(',');
        if (commaIdx !== -1) {
          clean = clean.slice(0, commaIdx + 1) + clean.slice(commaIdx + 1).replace(/,/g, '');
          const parts = clean.split(',');
          if (parts[1].length > 2) {
            clean = parts[0] + ',' + parts[1].slice(0, 2);
          }
        }
        buyInInput.value = clean;
      });
      buyInInput.addEventListener('keydown', (e) => {
        if (e.code === 'Enter' && !e.isComposing) {
          e.preventDefault();
          this.saveBuyInInput(buyInInput.value);
        } else if (e.code === 'Escape') {
          e.preventDefault();
          this.cancelEditBuyIn();
        }
      });
    }

    const cmEditTrigger = this.container.querySelector('#so-cm-edit-trigger');
    if (cmEditTrigger) {
      cmEditTrigger.addEventListener('click', () => this.startEditCmPrice());
    }

    const cmInput = this.container.querySelector('#so-cm-input');
    const cmSaveBtn = this.container.querySelector('#so-cm-save-btn');
    const cmCancelBtn = this.container.querySelector('#so-cm-cancel-btn');

    if (cmSaveBtn && cmInput) {
      cmSaveBtn.addEventListener('click', () => this.saveCmPriceInput(cmInput.value));
    }
    if (cmCancelBtn) {
      cmCancelBtn.addEventListener('click', () => this.cancelEditCmPrice());
    }
    if (cmInput) {
      cmInput.addEventListener('input', (e) => {
        let clean = e.target.value.replace(/[^0-9,\.]/g, '').replace('.', ',');
        const commaIdx = clean.indexOf(',');
        if (commaIdx !== -1) {
          clean = clean.slice(0, commaIdx + 1) + clean.slice(commaIdx + 1).replace(/,/g, '');
          const parts = clean.split(',');
          if (parts[1].length > 2) {
            clean = parts[0] + ',' + parts[1].slice(0, 2);
          }
        }
        cmInput.value = clean;
      });
      cmInput.addEventListener('keydown', (e) => {
        if (e.code === 'Enter' && !e.isComposing) {
          e.preventDefault();
          this.saveCmPriceInput(cmInput.value);
        } else if (e.code === 'Escape') {
          e.preventDefault();
          this.cancelEditCmPrice();
        }
      });
    }

    const chipMinBtn = this.container.querySelector('#so-chip-min-btn');
    if (chipMinBtn && metrics.minWhatnotPrice !== null) {
      chipMinBtn.addEventListener('click', () => this.setPricePreset(metrics.minWhatnotPrice));
    }

    const chipCmBtn = this.container.querySelector('#so-chip-cm-btn');
    if (chipCmBtn && metrics.cmPrice !== null) {
      chipCmBtn.addEventListener('click', () => this.setPricePreset(metrics.cmPrice));
    }

    const listBtn = this.container.querySelector('#so-list-trigger-btn');
    if (listBtn) {
      listBtn.addEventListener('click', () => this.toggleListModal());
    }

    const finishStreamBtn = this.container.querySelector('#so-finish-stream-btn');
    if (finishStreamBtn) {
      finishStreamBtn.addEventListener('click', () => {
        this.flushNoteInput({ triggerOnChange: true, trim: true });
        this.isEditingBuyIn = false;
        this.isEditingCm = false;
        this.currentIndex = this.queue.length;
        this.render();
      });
    }

    const noteTextarea = this.container.querySelector('#so-card-note-input');
    const noteClearBtn = this.container.querySelector('#so-note-clear-btn');
    if (noteTextarea) {
      noteTextarea.addEventListener('input', (e) => {
        this.scheduleNoteSync(e.target.value);
      });
      noteTextarea.addEventListener('blur', () => {
        this.flushNoteInput({ triggerOnChange: true, trim: true });
        const statusEl = this.container?.querySelector('#so-note-status');
        const hasText = (this.queue[this.currentIndex]?.note || '').trim().length > 0;
        if (statusEl) {
          statusEl.textContent = hasText ? 'Gespeichert' : 'Optional';
          statusEl.className = `so-note-status ${hasText ? 'is-saved' : ''}`;
        }
      });
    }
    if (noteClearBtn && noteTextarea) {
      noteClearBtn.addEventListener('click', () => {
        noteTextarea.value = '';
        this.scheduleNoteSync('');
        this.flushNoteInput({ triggerOnChange: true, trim: true });
        noteTextarea.focus();
      });
    }

    const fsBtn = this.container.querySelector('#so-fs-trigger-btn');
    if (fsBtn) {
      fsBtn.addEventListener('click', () => this.toggleFullscreen());
    }

    const closeFsBtn = this.container.querySelector('#so-close-fs-btn');
    if (closeFsBtn) {
      closeFsBtn.addEventListener('click', () => this.toggleFullscreen());
    }

    const soldBtn = this.container.querySelector('#so-sold-btn');
    if (soldBtn) {
      soldBtn.addEventListener('click', () => {
        soldBtn.classList.add('sold-animated');
        this.markAsSold();
      });
    }

    const prevBtn = this.container.querySelector('#so-prev-btn');
    if (prevBtn) {
      prevBtn.addEventListener('click', () => this.prevCard());
    }

    const skipBtn = this.container.querySelector('#so-skip-btn');
    if (skipBtn) {
      skipBtn.addEventListener('click', () => this.nextCard());
    }

    const voteUpBtn = this.container.querySelector('#so-vote-up-btn');
    if (voteUpBtn) {
      voteUpBtn.addEventListener('click', () => {
        this.rateCard(this.queue[this.currentIndex], 'up');
      });
    }

    const voteDownBtn = this.container.querySelector('#so-vote-down-btn');
    if (voteDownBtn) {
      voteDownBtn.addEventListener('click', () => {
        this.rateCard(this.queue[this.currentIndex], 'down');
      });
    }

    // Numpad button click listeners
    const numpadBtns = this.container.querySelectorAll('.so-numpad-btn');
    numpadBtns.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.getAttribute('data-key');
        if (key) {
          this.handleKeypadInput(key);
        }
      });
    });

    const inputClear = this.container.querySelector('#so-input-clear');
    if (inputClear) {
      inputClear.addEventListener('click', () => this.handleKeypadInput('clear'));
    }

    const cmExternalLink = this.container.querySelector('#so-cm-external-link');
    if (cmExternalLink) {
      const notifyExternalCm = () => {
        const currentCard = this.queue[this.currentIndex];
        if (currentCard && this.onOpenExternalCm) {
          this.onOpenExternalCm(currentCard);
        }
      };
      cmExternalLink.addEventListener('click', notifyExternalCm);
      cmExternalLink.addEventListener('auxclick', (e) => {
        if (e.button === 1) notifyExternalCm();
      });
    }

    // Direct input on the display field
    const priceInput = this.container.querySelector('#so-price-input');
    if (priceInput) {
      priceInput.addEventListener('input', (e) => {
        let clean = e.target.value.replace(/[^0-9,\.]/g, '').replace('.', ',');
        const commaIndex = clean.indexOf(',');
        if (commaIndex !== -1) {
          clean = clean.slice(0, commaIndex + 1) + clean.slice(commaIndex + 1).replace(/,/g, '');
          const parts = clean.split(',');
          if (parts[1].length > 2) {
            clean = parts[0] + ',' + parts[1].slice(0, 2);
          }
        }
        this.currentInputPrice = clean;
        priceInput.value = clean;
        this.updatePriceDisplay();
      });

      priceInput.addEventListener('keydown', (e) => {
        if (e.code === 'Enter' && !e.isComposing) {
          e.preventDefault();
          const btn = this.container.querySelector('#so-sold-btn');
          if (btn) btn.classList.add('sold-animated');
          this.markAsSold();
        }
      });
    }

    this.attachListDrawerEvents();
    this.attachFeesDialogEvents();
  }

  attachListDrawerEvents() {
    if (!this.isListOpen) return;

    const backdrop = this.container.querySelector('#so-list-backdrop');
    const closeBtn = this.container.querySelector('#so-list-close-btn');
    const searchInp = this.container.querySelector('#so-list-search-inp');
    const clearSearchBtn = this.container.querySelector('#so-list-clear-search');

    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
          this.closeListModal();
        }
      });
    }

    if (closeBtn) {
      closeBtn.addEventListener('click', () => this.closeListModal());
    }

    if (searchInp) {
      searchInp.addEventListener('input', (e) => {
        this.searchTerm = e.target.value;
        const scrollContainer = this.container.querySelector('.so-list-scroll');
        if (scrollContainer) {
          const q = (this.searchTerm || '').toLowerCase().trim();
          const filtered = this.queue.map((card, idx) => ({ card, originalIndex: idx })).filter(({ card, originalIndex }) => {
            if (!q) return true;
            const resolved = resolveOverlayNames(card);
            const nameDe = (resolved.nameDe || '').toLowerCase();
            const nameEn = (resolved.nameEn || '').toLowerCase();
            const setName = (resolved.setNameDe || '').toLowerCase();
            const code = (resolved.cardCode || '').toLowerCase();
            const indexStr = String(originalIndex + 1);
            return nameDe.includes(q) || nameEn.includes(q) || setName.includes(q) || code.includes(q) || indexStr === q;
          });

          if (filtered.length === 0) {
            scrollContainer.innerHTML = `<div style="text-align: center; padding: 48px 20px; color: #71717a;">Keine Karten für "<strong>${this.searchTerm}</strong>" gefunden.</div>`;
          } else {
            scrollContainer.innerHTML = filtered.map(({ card, originalIndex }) => this.renderCardListItemHtml(card, originalIndex, this.currentIndex)).join('');
          }
        }
      });
    }

    if (clearSearchBtn) {
      clearSearchBtn.addEventListener('click', () => {
        this.searchTerm = '';
        this.render();
      });
    }

    // Card item click handler delegation (handles inline vote buttons + jump-to-card)
    const scrollEl = this.container.querySelector('.so-list-scroll');
    if (scrollEl) {
      scrollEl.addEventListener('click', (e) => {
        const voteBtn = e.target.closest('[data-list-vote]');
        if (voteBtn) {
          e.stopPropagation();
          const vote = voteBtn.getAttribute('data-list-vote');
          const idx = parseInt(voteBtn.getAttribute('data-card-idx'), 10);
          if (!isNaN(idx) && this.queue[idx] && (vote === 'up' || vote === 'down')) {
            this.rateCard(this.queue[idx], vote);
          }
          return;
        }
        const itemEl = e.target.closest('.so-list-card-item');
        if (itemEl) {
          const idx = parseInt(itemEl.getAttribute('data-card-idx'), 10);
          if (!isNaN(idx)) {
            this.jumpToCard(idx);
          }
        }
      });
    }
  }
}
