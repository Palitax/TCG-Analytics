#!/usr/bin/env node
/**
 * Live TCGGO Ultra (RapidAPI) test for 3 Japanese Pokémon cards:
 *   1. Ditto (メタモン) 121/103 AR - 30th Celebration JP (M6a), cm_id=907886
 *   2. Pikachu (ピカチュウ) 001/028 - 25th Anniversary Collection (s8a), cm_id=577365
 *   3. Victini (ビクティニ) 288/SV-P - SV-P Promo, cm_id=829092
 *
 * Reads TCGGO_RAPIDAPI_KEY from process.env or `.env.local` (never logs key).
 */

const fs = require('fs');
const path = require('path');

const HOST = 'cardmarket-api-tcg.p.rapidapi.com';
const BASE_URL = `https://${HOST}`;

function loadRapidApiKey() {
  if (process.env.TCGGO_RAPIDAPI_KEY) {
    return process.env.TCGGO_RAPIDAPI_KEY.trim();
  }
  const envPath = path.resolve(__dirname, '..', '.env.local');
  if (!fs.existsSync(envPath)) {
    throw new Error('TCGGO_RAPIDAPI_KEY not found in env or .env.local');
  }
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (key === 'TCGGO_RAPIDAPI_KEY') {
      return trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    }
  }
  throw new Error('TCGGO_RAPIDAPI_KEY entry missing in .env.local');
}

async function tcgGoGet(endpoint, apiKey) {
  const url = `${BASE_URL}${endpoint}`;
  const t0 = performance.now();
  const resp = await fetch(url, {
    headers: {
      'x-rapidapi-key': apiKey,
      'x-rapidapi-host': HOST,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(30000),
  });
  const text = await resp.text();
  const elapsedMs = Math.round(performance.now() - t0);
  const sizeKb = (Buffer.byteLength(text, 'utf8') / 1024).toFixed(2);

  const rateHeaders = {};
  for (const [k, v] of resp.headers.entries()) {
    if (/ratelimit|rate-limit|remaining|limit/i.test(k)) {
      rateHeaders[k] = v;
    }
  }

  console.log(`\n[HTTP ${resp.status}] ${endpoint} (${elapsedMs} ms, ${sizeKb} KB)`);
  if (Object.keys(rateHeaders).length > 0) {
    console.log(`  RateLimit headers: ${JSON.stringify(rateHeaders)}`);
  }

  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} on ${endpoint}: ${text.slice(0, 400)}`);
  }

  return { data: JSON.parse(text), elapsedMs, sizeKb };
}

function printCard(card, sourceLabel) {
  console.log(`\n------------------------------------------------------------`);
  console.log(`[${sourceLabel}] ${card.name} (${card.name_numbered || card.card_number || 'n/a'})`);
  console.log(
    `  ids: tcggo=${card.id} | cardmarket_id=${card.cardmarket_id} | tcgid=${card.tcgid} | tcgplayer_id=${card.tcgplayer_id}`
  );
  console.log(
    `  numbers: card_number=${card.card_number} | card_code_number=${card.card_code_number} | lang=${card.lang}`
  );
  console.log(
    `  episode: ${JSON.stringify(
      card.episode
        ? { id: card.episode.id, name: card.episode.name, code: card.episode.code, slug: card.episode.slug }
        : null
    )}`
  );
  console.log(`  image: ${card.image}`);
  console.log(`  tcggo_url: ${card.tcggo_url}`);
  console.log(`  prices: ${JSON.stringify(card.prices, null, 2)}`);
  if (Array.isArray(card.variants) && card.variants.length > 0) {
    console.log(
      `  variants (${card.variants.length}): ${JSON.stringify(
        card.variants.map((v) => ({
          id: v.id,
          type: v.type,
          label: v.label,
          cardmarket_id: v.cardmarket_id,
          prices: v.prices,
        })),
        null,
        2
      )}`
    );
  } else {
    console.log(`  variants: []`);
  }
}

async function main() {
  const apiKey = loadRapidApiKey();

  // Test 1: Batch lookup by cardmarket_ids in 1 request
  const targetCmIds = [907886, 577365, 829092];
  const batchResp = await tcgGoGet(
    `/pokemon-jp/cards?cardmarket_ids=${targetCmIds.join(',')}&include_variants=1`,
    apiKey
  );
  const batchCards = Array.isArray(batchResp.data?.data) ? batchResp.data.data : [];
  console.log(`Batch returned ${batchCards.length} card(s) (results=${batchResp.data?.results})`);

  const foundCmIds = new Set();
  for (const card of batchCards) {
    if (card.cardmarket_id != null) foundCmIds.add(Number(card.cardmarket_id));
    printCard(card, 'BATCH cardmarket_ids');
  }

  // Test 2: Targeted search fallback for any missing cards (or verify name+number mapping)
  const fallbackQueries = [
    {
      cmId: 907886,
      label: 'Ditto 121/103 AR',
      endpoints: ['/pokemon-jp/cards/search?name=Ditto&card_number=121&include_variants=1'],
    },
    {
      cmId: 577365,
      label: 'Pikachu 001/028 s8a',
      endpoints: [
        '/pokemon-jp/cards/search?name=Pikachu&card_number=001&include_variants=1',
        '/pokemon-jp/cards/search?name=Pikachu&card_number=1&include_variants=1',
      ],
    },
    {
      cmId: 829092,
      label: 'Victini 288/SV-P',
      endpoints: ['/pokemon-jp/cards/search?name=Victini&card_number=288&include_variants=1'],
    },
  ];

  console.log('\n=== SEARCH FALLBACK & MAPPING CHECK ===');
  for (const q of fallbackQueries) {
    if (foundCmIds.has(q.cmId)) {
      console.log(`Already matched via batch cardmarket_ids: ${q.label} (${q.cmId})`);
      continue;
    }
    let matchedAny = false;
    for (const ep of q.endpoints) {
      const res = await tcgGoGet(ep, apiKey);
      const list = Array.isArray(res.data?.data) ? res.data.data : [];
      console.log(`Search "${q.label}" (${ep}) -> ${list.length} hit(s)`);
      if (list.length > 0) {
        matchedAny = true;
        for (const card of list) {
          printCard(card, `SEARCH ${q.label}`);
        }
        break;
      }
    }
    if (!matchedAny) {
      console.log(`[MISS] No results in pokemon-jp for ${q.label}`);
    }
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
