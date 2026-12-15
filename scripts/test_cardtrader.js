#!/usr/bin/env node
/**
 * Live CardTrader API v2 test for 3 Japanese Pokémon cards:
 *   1. Ditto (メタモン) 121/103 AR - 30th Celebration JP (M6a)
 *   2. Pikachu (ピカチュウ) 001/028 - 25th Anniversary Collection (s8a)
 *   3. Victini (ビクティニ) 288/SV-P - Scarlet & Violet Promos JP (SV-P)
 *
 * Reads CARDTRADER_TOKEN from process.env or `.env.local` (never logs token).
 */

const fs = require('fs');
const path = require('path');

const API_BASE = 'https://api.cardtrader.com/api/v2';

const EU_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR',
  'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL',
  'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

function loadToken() {
  if (process.env.CARDTRADER_TOKEN) {
    return process.env.CARDTRADER_TOKEN.trim();
  }
  const envPath = path.resolve(__dirname, '..', '.env.local');
  if (!fs.existsSync(envPath)) {
    throw new Error('CARDTRADER_TOKEN not found in env or .env.local');
  }
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (key === 'CARDTRADER_TOKEN') {
      return trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    }
  }
  throw new Error('CARDTRADER_TOKEN entry missing in .env.local');
}

async function apiGet(endpoint, token) {
  const url = `${API_BASE}${endpoint}`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`HTTP ${resp.status} on ${endpoint}: ${body.slice(0, 300)}`);
  }
  return resp.json();
}

function getSellerCountry(item) {
  return (
    item?.user?.country_code ||
    item?.seller?.country_code ||
    item?.seller?.country ||
    item?.user?.country ||
    null
  );
}

function getPriceEur(item) {
  if (item?.price && typeof item.price === 'object' && item.price.cents != null) {
    return item.price.cents / 100;
  }
  if (item?.price_cents != null) {
    return Number(item.price_cents) / 100;
  }
  if (typeof item?.price === 'number') {
    return item.price;
  }
  if (typeof item?.price === 'string' && !Number.isNaN(Number(item.price))) {
    return Number(item.price);
  }
  return null;
}

function getLang(props) {
  if (!props || typeof props !== 'object') return null;
  for (const [k, v] of Object.entries(props)) {
    if (k === 'language' || k.endsWith('_language')) {
      return v;
    }
  }
  return null;
}

function isJapanese(lang) {
  if (!lang) return false;
  const s = String(lang).trim().toLowerCase();
  return s === 'ja' || s === 'jp' || s === 'jpn' || s === 'japanese';
}

function isNearMint(cond) {
  if (!cond) return false;
  const s = String(cond).trim().toLowerCase();
  return s === 'near mint' || s === 'nm' || s === 'mint';
}

function isGraded(item, props) {
  if (item?.graded === true) return true;
  if (props?.graded === true || props?.graded === 'true') return true;
  if (props?.grading_company || props?.grade) return true;
  return false;
}

function formatEur(val) {
  return val == null ? 'n/a' : `€${val.toFixed(2)}`;
}

function summarizeMarketplace(cardLabel, blueprint, listings) {
  console.log(`\n============================================================`);
  console.log(`CARD: ${cardLabel}`);
  if (blueprint) {
    console.log(
      `Blueprint: id=${blueprint.id} | name="${blueprint.name}" | version="${blueprint.version || ''}" | card_market_ids=${JSON.stringify(blueprint.card_market_ids || null)}`
    );
    console.log(`Fixed properties: ${JSON.stringify(blueprint.fixed_properties || {})}`);
  }
  console.log(`Total listings returned: ${listings.length}`);

  if (listings.length > 0) {
    const first = listings[0];
    console.log(`First listing keys: ${JSON.stringify(Object.keys(first))}`);
    console.log(`First listing price raw: ${JSON.stringify(first.price ?? first.price_cents)}`);
    console.log(`First listing user/seller raw: ${JSON.stringify(first.user ?? first.seller ?? null)}`);
    console.log(`First listing properties_hash: ${JSON.stringify(first.properties_hash)}`);
  }

  const langs = new Set();
  const conds = new Set();
  const countries = new Set();
  const propKeys = new Set();

  const matchingJpNm = [];
  const gradedJpNm = [];

  for (const item of listings) {
    const props = item.properties_hash || {};
    for (const k of Object.keys(props)) propKeys.add(k);

    const lang = getLang(props);
    const cond = props.condition || null;
    const country = getSellerCountry(item);

    if (lang) langs.add(lang);
    if (cond) conds.add(cond);
    if (country) countries.add(country);

    if (isJapanese(lang) && isNearMint(cond)) {
      const priceEur = getPriceEur(item);
      if (priceEur != null) {
        const entry = {
          priceEur,
          country: country ? String(country).toUpperCase() : 'UNKNOWN',
          quantity: item.quantity ?? 1,
          lang,
          cond,
        };
        if (isGraded(item, props)) {
          gradedJpNm.push(entry);
        } else {
          matchingJpNm.push(entry);
        }
      }
    }
  }

  matchingJpNm.sort((a, b) => a.priceEur - b.priceEur);
  gradedJpNm.sort((a, b) => a.priceEur - b.priceEur);

  const deList = matchingJpNm.filter((x) => x.country === 'DE');
  const euList = matchingJpNm.filter((x) => EU_COUNTRIES.has(x.country));

  console.log(`Distinct properties_hash keys: ${JSON.stringify([...propKeys])}`);
  console.log(`Distinct languages: ${JSON.stringify([...langs])}`);
  console.log(`Distinct conditions: ${JSON.stringify([...conds])}`);
  console.log(`Distinct seller countries (${countries.size}): ${JSON.stringify([...countries].sort())}`);

  console.log(
    `[DE + JP + NM (ungraded)] count=${deList.length} | cheapest=${formatEur(deList[0]?.priceEur)} | top3=${deList
      .slice(0, 3)
      .map((x) => formatEur(x.priceEur))
      .join(', ')}`
  );
  console.log(
    `[EU + JP + NM (ungraded)] count=${euList.length} | cheapest=${formatEur(euList[0]?.priceEur)} (${euList[0]?.country || 'n/a'}) | top3=${euList
      .slice(0, 3)
      .map((x) => `${formatEur(x.priceEur)}(${x.country})`)
      .join(', ')}`
  );
  console.log(
    `[ALL + JP + NM (ungraded)] count=${matchingJpNm.length} | cheapest=${formatEur(matchingJpNm[0]?.priceEur)} (${matchingJpNm[0]?.country || 'n/a'})`
  );
  if (gradedJpNm.length > 0) {
    console.log(
      `[JP + NM (graded)] count=${gradedJpNm.length} | cheapest=${formatEur(gradedJpNm[0]?.priceEur)} (${gradedJpNm[0]?.country || 'n/a'})`
    );
  }
}

async function main() {
  const token = loadToken();

  // 1. Find Pokemon game_id
  const gamesResp = await apiGet('/games', token);
  const games = Array.isArray(gamesResp) ? gamesResp : gamesResp.array || [];
  const pokemonGame = games.find((g) => /pok[eé]mon/i.test(g.name || g.display_name || ''));
  if (!pokemonGame) {
    throw new Error(`Pokemon game not found in /games: ${JSON.stringify(games)}`);
  }
  console.log(`Pokemon game: id=${pokemonGame.id}, name=${pokemonGame.name}`);

  // 2. Fetch expansions for Pokemon
  const expansionsAll = await apiGet('/expansions', token);
  const pkmnExpansions = expansionsAll.filter((e) => e.game_id === pokemonGame.id);
  console.log(`Total Pokemon expansions on CardTrader: ${pkmnExpansions.length}`);

  const findExpansions = (regex) =>
    pkmnExpansions.filter((e) => regex.test(`${e.code || ''} ${e.name || ''}`));

  console.log('\n--- Matching expansion candidates ---');
  const dittoExps = findExpansions(/30th|celebration|m6a/i);
  const pikachuExps = findExpansions(/25th|s8a/i);
  const victiniExps = findExpansions(/sv-p|scarlet.*violet.*promo|promo.*jp|japanese.*promo/i);

  console.log('Ditto candidates:', dittoExps.map((e) => ({ id: e.id, code: e.code, name: e.name })));
  console.log('Pikachu candidates:', pikachuExps.map((e) => ({ id: e.id, code: e.code, name: e.name })));
  console.log('Victini candidates:', victiniExps.map((e) => ({ id: e.id, code: e.code, name: e.name })));

  // Fallback helper to inspect all promo / JP expansions if needed
  const targets = [
    {
      label: '1) Ditto (メタモン) 121/103 AR - 30th Celebration JP',
      knownBlueprintId: 412465,
      exps: dittoExps,
      matchBlueprint: (bp) =>
        /ditto/i.test(bp.name || '') &&
        (/121/.test(JSON.stringify(bp)) || /121/.test(bp.version || '')),
    },
    {
      label: '2) Pikachu (ピカチュウ) 001/028 - 25th Anniversary Collection (s8a)',
      knownBlueprintId: null,
      exps: pikachuExps,
      matchBlueprint: (bp) =>
        /pikachu/i.test(bp.name || '') &&
        (/001\/028|001\b/.test(JSON.stringify(bp.fixed_properties || {})) ||
          /001\/028|001\b/.test(bp.version || '') ||
          /001\/028/.test(bp.name || '')),
    },
    {
      label: '3) Victini (ビクティニ) 288/SV-P - SV-P Promos',
      knownBlueprintId: null,
      exps: victiniExps,
      matchBlueprint: (bp) =>
        /victini/i.test(bp.name || '') && /288/.test(JSON.stringify(bp)),
    },
  ];

  for (const t of targets) {
    let matchedBp = null;

    for (const exp of t.exps) {
      const bps = await apiGet(`/blueprints/export?expansion_id=${exp.id}`, token);
      const hits = bps.filter(t.matchBlueprint);
      if (hits.length > 0) {
        console.log(`\nMatched in expansion ${exp.id} (${exp.code} | ${exp.name}): ${hits.length} blueprint(s)`);
        hits.forEach((h) =>
          console.log(`  -> id=${h.id} name="${h.name}" version="${h.version || ''}" fixed=${JSON.stringify(h.fixed_properties)} cm_ids=${JSON.stringify(h.card_market_ids)}`)
        );
        matchedBp = hits[0];
        break;
      }
    }

    const bpId = matchedBp?.id || t.knownBlueprintId;
    if (!bpId) {
      console.log(`\n[WARN] Could not match blueprint for: ${t.label}`);
      // Print any Victini/Pikachu/Ditto blueprints or promo expansions to help refine
      continue;
    }

    const mkt = await apiGet(`/marketplace/products?blueprint_id=${bpId}`, token);
    const listings = mkt[String(bpId)] || [];
    summarizeMarketplace(t.label, matchedBp || { id: bpId, name: '(known blueprint fallback)' }, listings);
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
