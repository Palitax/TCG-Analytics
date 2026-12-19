/**
 * Whatnot Fee & Tax Break-Even Calculator (DE / EU)
 *
 * Calculates per-card minimum selling prices on Whatnot given a card's
 * Buy-In (Einkaufspreis / EK) or Cardmarket reference price (CM),
 * accounting for Whatnot commission, payment processing fees, optional
 * VAT on fees, and German sales tax models.
 */

const STORAGE_KEY = 'tcg_whatnot_fee_settings_v1';

export const WHATNOT_PRESETS = {
  de_standard: {
    id: 'de_standard',
    label: 'Whatnot Standard (8% + 2,9% + 0,30 €)',
    commissionPct: 8.0,
    processingPct: 2.9,
    processingFixed: 0.30,
    feeVatPct: 0,
  },
  eu_reverse: {
    id: 'eu_reverse',
    label: 'EU Netto / USt-IdNr. (6,67% + 2,42% + 0,25 €)',
    commissionPct: 6.67,
    processingPct: 2.42,
    processingFixed: 0.25,
    feeVatPct: 0,
  },
  eu_kleinunternehmer: {
    id: 'eu_kleinunternehmer',
    label: 'EU Netto + 19% USt auf Gebühren',
    commissionPct: 6.67,
    processingPct: 2.42,
    processingFixed: 0.25,
    feeVatPct: 19,
  },
};

export const DEFAULT_WHATNOT_SETTINGS = {
  commissionPct: 8.0,      // Whatnot commission % on item sale price
  processingPct: 2.9,      // Payment processing % on sale price
  processingFixed: 0.30,   // Fixed EUR payment processing fee per order
  feeVatPct: 0,            // Optional VAT % charged on Whatnot fees (e.g. 19% without VAT ID)
  taxMode: 'standard_vat', // 'standard_vat' | 'margin_vat' | 'none'
  taxRatePct: 19.0,        // German VAT / USt % (19% standard)
  extraFixedCost: 0,       // Optional per-card packaging/sleeve cost in EUR
  showBuyIn: true,         // Toggle Buy-In visibility in overlay
};

export function parseLocalizedNumber(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  const str = String(raw)
    .replace(/[€$£\s]/g, '')
    .trim();
  if (!str) return null;

  // Handle both "1.234,56" (DE) and "1234.56" (EN)
  let normalized = str;
  if (normalized.includes(',') && normalized.includes('.')) {
    if (normalized.lastIndexOf(',') > normalized.lastIndexOf('.')) {
      normalized = normalized.replace(/\./g, '').replace(',', '.');
    } else {
      normalized = normalized.replace(/,/g, '');
    }
  } else if (normalized.includes(',')) {
    normalized = normalized.replace(',', '.');
  }

  const parsed = parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatEuro(value, fallback = '—') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return fallback;
  }
  return `${Number(value).toFixed(2).replace('.', ',')} €`;
}

export function formatPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0%';
  const rounded = Math.round(num * 100) / 100;
  return `${String(rounded).replace('.', ',')}%`;
}

export function normalizeWhatnotSettings(input = {}) {
  const merged = { ...DEFAULT_WHATNOT_SETTINGS, ...(input || {}) };
  const clamp = (val, min, max, fallback) => {
    const n = parseLocalizedNumber(val);
    if (n === null) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  const validModes = new Set(['standard_vat', 'margin_vat', 'none']);

  return {
    commissionPct: clamp(merged.commissionPct, 0, 50, DEFAULT_WHATNOT_SETTINGS.commissionPct),
    processingPct: clamp(merged.processingPct, 0, 25, DEFAULT_WHATNOT_SETTINGS.processingPct),
    processingFixed: clamp(merged.processingFixed, 0, 20, DEFAULT_WHATNOT_SETTINGS.processingFixed),
    feeVatPct: clamp(merged.feeVatPct, 0, 30, DEFAULT_WHATNOT_SETTINGS.feeVatPct),
    taxMode: validModes.has(merged.taxMode) ? merged.taxMode : DEFAULT_WHATNOT_SETTINGS.taxMode,
    taxRatePct: clamp(merged.taxRatePct, 0, 50, DEFAULT_WHATNOT_SETTINGS.taxRatePct),
    extraFixedCost: clamp(merged.extraFixedCost, 0, 50, DEFAULT_WHATNOT_SETTINGS.extraFixedCost),
    showBuyIn: merged.showBuyIn !== false,
  };
}

export function loadWhatnotSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WHATNOT_SETTINGS };
    const parsed = JSON.parse(raw);
    return normalizeWhatnotSettings(parsed);
  } catch {
    return { ...DEFAULT_WHATNOT_SETTINGS };
  }
}

export function saveWhatnotSettings(settings) {
  const clean = normalizeWhatnotSettings(settings);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  return clean;
}

/**
 * Extracts a card's numeric Buy-In price if present (from manual edit, future CSV list, or Whatnot Stückpreis).
 */
export function resolveCardBuyInPrice(card) {
  if (!card || typeof card !== 'object') return null;

  const candidates = [
    card.buyInPrice,
    card.buy_in_price,
    card.purchasePrice,
    card.purchase_price,
    card.whatnot?.stueckpreis,
  ];

  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === '') continue;
    const num = parseLocalizedNumber(candidate);
    if (num !== null && num > 0) {
      return Math.round(num * 100) / 100;
    }
  }
  return null;
}

/**
 * Evaluates exact Whatnot fees, taxes, and net payout for a given gross sale price `P`.
 */
export function evaluateWhatnotSale(salePrice, buyInPrice, rawSettings = DEFAULT_WHATNOT_SETTINGS) {
  const s = normalizeWhatnotSettings(rawSettings);
  const P = Number(salePrice);
  if (!Number.isFinite(P) || P < 0) return null;

  const cost = Number.isFinite(Number(buyInPrice)) && Number(buyInPrice) > 0 ? Number(buyInPrice) : null;
  const feeMultiplier = 1 + s.feeVatPct / 100;

  const baseCommission = P * (s.commissionPct / 100);
  const baseProcessing = P * (s.processingPct / 100) + s.processingFixed;
  const baseFees = baseCommission + baseProcessing;
  const feeVat = baseFees * (s.feeVatPct / 100);
  const totalFees = baseFees * feeMultiplier;

  const t = s.taxRatePct / 100;
  let salesTax = 0;
  if (s.taxMode === 'standard_vat' && t > 0) {
    salesTax = P * (t / (1 + t));
  } else if (s.taxMode === 'margin_vat' && t > 0) {
    // § 25a UStG: VAT is only levied on positive gross margin (P - buyIn)
    const basisCost = cost !== null ? cost : 0;
    const positiveMargin = Math.max(0, P - basisCost);
    salesTax = positiveMargin * (t / (1 + t));
  }

  const netPayout = P - totalFees - salesTax - s.extraFixedCost;
  const profit = cost !== null ? netPayout - cost : null;

  return {
    grossPrice: P,
    commission: baseCommission,
    processing: baseProcessing,
    feeVat,
    totalFees,
    salesTax,
    extraFixedCost: s.extraFixedCost,
    netPayout,
    profit,
  };
}

/**
 * Calculates the minimum Whatnot gross sale price needed so that net payout
 * after fees, taxes, and fixed costs covers `targetNet` (rounded UP to the next cent).
 */
export function calculateMinWhatnotPrice(targetNet, rawSettings = DEFAULT_WHATNOT_SETTINGS) {
  const s = normalizeWhatnotSettings(rawSettings);
  const C = Number(targetNet);
  if (!Number.isFinite(C) || C <= 0) return null;

  const feeMultiplier = 1 + s.feeVatPct / 100;
  const rFee = ((s.commissionPct + s.processingPct) / 100) * feeMultiplier;
  const fFee = s.processingFixed * feeMultiplier + s.extraFixedCost;
  const t = s.taxRatePct / 100;

  let rawMin = null;

  if (s.taxMode === 'standard_vat' && t > 0) {
    const denom = 1 / (1 + t) - rFee;
    if (denom <= 0.01) return null;
    rawMin = (C + fFee) / denom;
  } else if (s.taxMode === 'margin_vat' && t > 0) {
    // Net(P) = P * (1 - rFee) - fFee - (P - C) * (t / (1 + t)) = C
    // => P * (1/(1+t) - rFee) = C/(1+t) + fFee
    const denom = 1 / (1 + t) - rFee;
    if (denom <= 0.01) return null;
    rawMin = (C / (1 + t) + fFee) / denom;
  } else {
    // 'none' (Kleinunternehmer § 19 UStG)
    const denom = 1 - rFee;
    if (denom <= 0.01) return null;
    rawMin = (C + fFee) / denom;
  }

  if (!Number.isFinite(rawMin) || rawMin <= 0) return null;
  // Round UP to the nearest cent so seller never undercuts break-even
  return Math.ceil(rawMin * 100 - 1e-9) / 100;
}

export const DEFAULT_INBOUND_SHIPPING_PCT = 3;

/**
 * Calculates the exact Whatnot break-even selling price ("Benötigt") for a card's net purchase price (EK netto),
 * including inbound shipping (default 3% of EK netto), Whatnot commission & payment processing fees,
 * optional VAT on fees, extra fixed costs, and German sales tax (Standard 19% USt, §25a margin VAT, or §19 0%).
 *
 * For §25a margin VAT, inbound shipping (s * EK) does NOT reduce the taxable margin — only EK itself does:
 *   Net(P) = P * (1 - rFee) - fFee - (P - EK) * (t / (1 + t)) = EK * (1 + s)
 *   => P = (EK * (1 / (1 + t) + s) + fFee) / (1 / (1 + t) - rFee)
 */
export function calculateCardTypeBreakEven(
  ekNetRaw,
  rawSettings = null,
  shippingPctRaw = DEFAULT_INBOUND_SHIPPING_PCT
) {
  const settings = normalizeWhatnotSettings(rawSettings || loadWhatnotSettings());
  const ekNet = parseLocalizedNumber(ekNetRaw);
  if (ekNet === null || !Number.isFinite(ekNet) || ekNet <= 0) return null;

  const shippingPctParsed = parseLocalizedNumber(shippingPctRaw);
  const shippingPct =
    shippingPctParsed !== null && Number.isFinite(shippingPctParsed) && shippingPctParsed >= 0
      ? shippingPctParsed
      : DEFAULT_INBOUND_SHIPPING_PCT;

  const s = shippingPct / 100;
  const shippingCostExact = ekNet * s;
  const landedCostExact = ekNet + shippingCostExact;

  const feeMultiplier = 1 + settings.feeVatPct / 100;
  const rFee = ((settings.commissionPct + settings.processingPct) / 100) * feeMultiplier;
  const fFee = settings.processingFixed * feeMultiplier + settings.extraFixedCost;
  const t = settings.taxRatePct / 100;

  let rawMin = null;
  if (settings.taxMode === 'standard_vat' && t > 0) {
    const denom = 1 / (1 + t) - rFee;
    if (denom <= 0.01) return null;
    rawMin = (landedCostExact + fFee) / denom;
  } else if (settings.taxMode === 'margin_vat' && t > 0) {
    const denom = 1 / (1 + t) - rFee;
    if (denom <= 0.01) return null;
    rawMin = (ekNet * (1 / (1 + t) + s) + fFee) / denom;
  } else {
    const denom = 1 - rFee;
    if (denom <= 0.01) return null;
    rawMin = (landedCostExact + fFee) / denom;
  }

  if (!Number.isFinite(rawMin) || rawMin <= 0) return null;
  const neededPrice = Math.ceil(rawMin * 100 - 1e-9) / 100;
  const atNeeded = evaluateWhatnotSale(neededPrice, ekNet, settings);

  return {
    ekNet: Math.round(ekNet * 100) / 100,
    shippingPct,
    shippingCost: Math.round(shippingCostExact * 100) / 100,
    landedCost: Math.round(landedCostExact * 100) / 100,
    neededPrice,
    totalFees: atNeeded ? Math.round(atNeeded.totalFees * 100) / 100 : 0,
    salesTax: atNeeded ? Math.round(atNeeded.salesTax * 100) / 100 : 0,
    extraFixedCost: settings.extraFixedCost,
    netPayoutAtNeeded: atNeeded ? Math.round(atNeeded.netPayout * 100) / 100 : 0,
    settings,
  };
}

/**
 * Evaluates actual net profit/loss of a sold card after Whatnot fees, taxes, EK netto, and inbound shipping (3%).
 */
export function evaluateSoldAgainstBreakEven(
  soldPriceRaw,
  ekNetRaw,
  rawSettings = null,
  shippingPctRaw = DEFAULT_INBOUND_SHIPPING_PCT
) {
  const settings = normalizeWhatnotSettings(rawSettings || loadWhatnotSettings());
  const soldPrice = parseLocalizedNumber(soldPriceRaw);
  const ekNet = parseLocalizedNumber(ekNetRaw);
  if (soldPrice === null || !Number.isFinite(soldPrice) || soldPrice < 0) return null;
  if (ekNet === null || !Number.isFinite(ekNet) || ekNet <= 0) return null;

  const shippingPctParsed = parseLocalizedNumber(shippingPctRaw);
  const shippingPct =
    shippingPctParsed !== null && Number.isFinite(shippingPctParsed) && shippingPctParsed >= 0
      ? shippingPctParsed
      : DEFAULT_INBOUND_SHIPPING_PCT;

  const evalRes = evaluateWhatnotSale(soldPrice, ekNet, settings);
  if (!evalRes) return null;

  const shippingCostExact = ekNet * (shippingPct / 100);
  const profitExact = evalRes.netPayout - ekNet - shippingCostExact;

  return {
    soldPrice: Math.round(soldPrice * 100) / 100,
    ekNet: Math.round(ekNet * 100) / 100,
    shippingPct,
    shippingCost: Math.round(shippingCostExact * 100) / 100,
    totalFees: Math.round(evalRes.totalFees * 100) / 100,
    salesTax: Math.round(evalRes.salesTax * 100) / 100,
    netPayout: Math.round(evalRes.netPayout * 100) / 100,
    profit: Math.round(profitExact * 100) / 100,
  };
}

export function getTaxModeShortLabel(settings) {
  const s = normalizeWhatnotSettings(settings);
  if (s.taxMode === 'standard_vat') return `${formatPercent(s.taxRatePct)} USt`;
  if (s.taxMode === 'margin_vat') return `${formatPercent(s.taxRatePct)} §25a`;
  return '0% (§19)';
}

export function getSettingsSummaryText(settings) {
  const s = normalizeWhatnotSettings(settings);
  const totalFeePct = Math.round((s.commissionPct + s.processingPct) * 100) / 100;
  const fixedStr = `${s.processingFixed.toFixed(2).replace('.', ',')}€`;
  const vatSuffix = s.feeVatPct > 0 ? ` (+${formatPercent(s.feeVatPct)} USt)` : '';
  return `${formatPercent(totalFeePct)} + ${fixedStr}${vatSuffix} · ${getTaxModeShortLabel(s)}`;
}

/**
 * Full per-card pricing calculation for the Stream Overlay.
 */
export function calculateCardWhatnotMetrics(card, rawSettings = DEFAULT_WHATNOT_SETTINGS) {
  const settings = normalizeWhatnotSettings(rawSettings);
  const buyInPrice = resolveCardBuyInPrice(card);
  const cmPrice =
    card && card.lastPrice !== null && card.lastPrice !== undefined && Number.isFinite(Number(card.lastPrice)) && Number(card.lastPrice) > 0
      ? Math.round(Number(card.lastPrice) * 100) / 100
      : null;

  // Primary break-even basis: Buy-In (EK) when present; otherwise Cardmarket (CM) so every card shows a live calculation
  const basis = buyInPrice !== null ? 'buy_in' : cmPrice !== null ? 'cm' : 'none';
  const basisAmount = basis === 'buy_in' ? buyInPrice : basis === 'cm' ? cmPrice : null;

  const minWhatnotPrice = basisAmount !== null ? calculateMinWhatnotPrice(basisAmount, settings) : null;
  const breakdownAtMin =
    minWhatnotPrice !== null ? evaluateWhatnotSale(minWhatnotPrice, basisAmount, settings) : null;

  // What the seller nets if the card sells right at Cardmarket price
  const saleAtCm = cmPrice !== null ? evaluateWhatnotSale(cmPrice, buyInPrice, settings) : null;

  // Spread between CM and Min. Whatnot (only meaningful when Min. Whatnot is based on EK)
  const cmVsMinDiff =
    basis === 'buy_in' && cmPrice !== null && minWhatnotPrice !== null
      ? Math.round((cmPrice - minWhatnotPrice) * 100) / 100
      : null;

  return {
    settings,
    buyInPrice,
    cmPrice,
    basis, // 'buy_in' | 'cm' | 'none'
    basisAmount,
    minWhatnotPrice,
    breakdownAtMin,
    netAtCm: saleAtCm ? saleAtCm.netPayout : null,
    profitAtCm: saleAtCm ? saleAtCm.profit : null,
    cmVsMinDiff,
    summaryText: getSettingsSummaryText(settings),
  };
}
