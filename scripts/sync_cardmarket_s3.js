#!/usr/bin/env node
/**
 * Cardmarket Official S3 Daily Price Guide & Catalog Sync
 *
 * Downloads Cardmarket's official public daily JSON snapshots from AWS S3
 * (products_singles, products_nonsingles/sealed, and price_guide) with zero
 * website scraping and zero Cloudflare blocks, merges them, and upserts:
 *   1) Latest daily snapshot into `cm_price_guide`
 *   2) Daily historical data point into `cm_price_guide_history`
 *
 * Usage:
 *   SUPABASE_URL="https://api-supabase.rohdedigital.de" \
 *   SUPABASE_SERVICE_ROLE_KEY="<your-service-role-key>" \
 *   node scripts/sync_cardmarket_s3.js
 *
 * Options:
 *   --games=6,18        Comma-separated game IDs or names (default: 6,18 -> Pokemon, OnePiece)
 *                       Supported: 6 (Pokemon), 18 (OnePiece), 1 (Magic), 3 (YuGiOh), 19 (Lorcana), or "all"
 *   --sealed-only       Sync only sealed/non-single products (displays, ETBs, boosters, boxes)
 *   --skip-history      Only upsert latest snapshot into `cm_price_guide` (skip history rows)
 *   --dry-run           Download, parse, and print statistics/samples without writing to Supabase
 *   --batch-size=500    Rows per PostgREST upsert batch (default: 500)
 */

const S3_BASE_URL = 'https://downloads.s3.cardmarket.com/productCatalog';

const GAME_REGISTRY = {
  1: { id: 1, tcg: 'Magic', label: 'Magic: The Gathering' },
  3: { id: 3, tcg: 'YuGiOh', label: 'Yu-Gi-Oh!' },
  6: { id: 6, tcg: 'Pokemon', label: 'Pokémon TCG' },
  18: { id: 18, tcg: 'OnePiece', label: 'One Piece Card Game' },
  19: { id: 19, tcg: 'Lorcana', label: 'Disney Lorcana' },
};

const DEFAULT_GAME_IDS = [6, 18];

function parseArgs(argv) {
  const opts = {
    gameIds: [...DEFAULT_GAME_IDS],
    sealedOnly: false,
    skipHistory: false,
    dryRun: false,
    batchSize: 500,
    concurrency: 3,
  };

  for (const arg of argv.slice(2)) {
    if (arg === '--sealed-only') {
      opts.sealedOnly = true;
    } else if (arg === '--skip-history') {
      opts.skipHistory = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg.startsWith('--games=')) {
      const raw = arg.slice('--games='.length).trim();
      if (raw.toLowerCase() === 'all') {
        opts.gameIds = Object.keys(GAME_REGISTRY).map(Number);
      } else {
        const parsed = [];
        for (const token of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
          const num = Number(token);
          if (GAME_REGISTRY[num]) {
            parsed.push(num);
            continue;
          }
          const matched = Object.values(GAME_REGISTRY).find(
            (g) => g.tcg.toLowerCase() === token.toLowerCase()
          );
          if (matched) parsed.push(matched.id);
        }
        if (parsed.length > 0) {
          opts.gameIds = Array.from(new Set(parsed));
        }
      }
    } else if (arg.startsWith('--batch-size=')) {
      const n = parseInt(arg.slice('--batch-size='.length), 10);
      if (Number.isFinite(n) && n >= 50 && n <= 2000) {
        opts.batchSize = n;
      }
    }
  }

  return opts;
}

function normalizeText(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function toNumeric(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function parseSourceTimestamp(raw) {
  if (!raw || typeof raw !== 'string') return null;
  // Cardmarket format e.g. "2026-12-02T02:40:58+0100" -> add colon in timezone offset for strict ISO-8601
  const normalized = raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/**
 * Classifies a Cardmarket non-single product into the webapp's sealed taxonomy
 * (`display`, `etb`, `upc-promo`, `tin-blister`, `booster-deck`, `sealed`, or `accessory`).
 */
function classifySealedProduct(name, categoryName) {
  const cat = normalizeText(categoryName);
  const title = normalizeText(name);
  const combined = `${cat} ${title}`;

  // Accessories (non-sealed merchandise like sleeves, binders, playmats, deck boxes)
  if (
    /\b(sleeve|sleeves|playmat|binder|portfolio|album|deck box|deckbox|dice|coin|toploader|storage box|card case|life counter|divider|page|pages|memorabilia|artbook|guidebook|plush|figure|apparel|poster|pin)\b/i.test(
      cat
    ) ||
    /\b(sleeves|playmat|portfolio|9-pocket|4-pocket|toploader|deckbox)\b/i.test(title)
  ) {
    return { productType: 'accessory', productGroup: 'accessory', isSealed: false };
  }

  // Cases & Booster Boxes / Displays
  if (/\bcase\b/i.test(title) && /(booster|display|box|etb|elite trainer|tin|bundle)/i.test(title)) {
    return { productType: 'case', productGroup: 'display', isSealed: true };
  }
  if (
    cat.includes('display') ||
    cat.includes('booster box') ||
    /\b(booster box|display|half booster box|18-pack|24-pack|36-pack)\b/i.test(title)
  ) {
    return { productType: 'display', productGroup: 'display', isSealed: true };
  }

  // Elite Trainer Boxes (ETB)
  if (cat.includes('elite trainer') || /\b(elite trainer box|top-trainer-box|etb)\b/i.test(title)) {
    return { productType: 'etb', productGroup: 'etb', isSealed: true };
  }

  // Ultra / Super Premium Collections (UPC / SPC)
  if (/\b(ultra[- ]?premium|upc)\b/i.test(combined)) {
    return { productType: 'upc', productGroup: 'upc-promo', isSealed: true };
  }
  if (/\b(super[- ]?premium|spc)\b/i.test(combined)) {
    return { productType: 'promo-box', productGroup: 'upc-promo', isSealed: true };
  }

  // Booster Bundles
  if (/\b(booster bundle|bundle)\b/i.test(combined)) {
    return { productType: 'bundle', productGroup: 'upc-promo', isSealed: true };
  }

  // Tins & Blisters
  if (cat.includes('tin') || /\b(mini tin|tin box|collector chest|lunchbox|tin)\b/i.test(title)) {
    return { productType: 'tin', productGroup: 'tin-blister', isSealed: true };
  }
  if (cat.includes('blister') || /\b(blister|checklane|3-pack|three-pack)\b/i.test(title)) {
    return { productType: 'blister', productGroup: 'tin-blister', isSealed: true };
  }

  // Box Sets / Collections / Build & Battle / PreRelease
  if (
    cat.includes('box set') ||
    cat.includes('collection') ||
    cat.includes('prerelease') ||
    /\b(box set|collection|build & battle|build and battle|prerelease|pre-release|gift box|special set|tournament collection|ex box|v box|vmax box|vstar box|premium collection)\b/i.test(
      title
    )
  ) {
    return { productType: 'promo-box', productGroup: 'upc-promo', isSealed: true };
  }

  // Preconstructed / Starter / Theme Decks
  if (cat.includes('deck') || /\b(starter deck|theme deck|battle deck|league battle|structure deck|deck)\b/i.test(title)) {
    return { productType: 'deck', productGroup: 'booster-deck', isSealed: true };
  }

  // Individual Booster Packs
  if (cat.includes('booster') || /\bbooster\b/i.test(title)) {
    return { productType: 'booster', productGroup: 'booster-deck', isSealed: true };
  }

  // Lots / Complete Sets / Other Sealed
  if (cat.includes('lot') || cat.includes('set')) {
    return { productType: 'set', productGroup: 'sealed', isSealed: true };
  }

  return { productType: 'sealed', productGroup: 'sealed', isSealed: true };
}

async function fetchJsonWithRetry(url, attempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'TCG-Card-Tracker-S3-Sync/1.0',
        },
        signal: AbortSignal.timeout(60000),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }
      return await resp.json();
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        const delayMs = attempt * 1500;
        console.warn(`  [Retry ${attempt}/${attempts - 1}] Failed ${url}: ${err.message}. Waiting ${delayMs}ms...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw new Error(`Failed to fetch ${url} after ${attempts} attempts: ${lastError?.message}`);
}

async function postgrestUpsert(supabaseUrl, apiKey, table, rows, onConflict, batchSize, concurrency) {
  if (!rows || rows.length === 0) return 0;

  const chunks = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }

  let completedRows = 0;
  let nextChunkIdx = 0;
  const endpoint = `${supabaseUrl}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`;

  const worker = async () => {
    while (nextChunkIdx < chunks.length) {
      const idx = nextChunkIdx++;
      const batch = chunks[idx];
      let lastErr = null;

      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const resp = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'apikey': apiKey,
              'Authorization': `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'Prefer': 'resolution=merge-duplicates,return=minimal',
            },
            body: JSON.stringify(batch),
            signal: AbortSignal.timeout(45000),
          });

          if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 400)}`);
          }

          completedRows += batch.length;
          if (completedRows % 5000 < batchSize || idx === chunks.length - 1) {
            console.log(`  [${table}] Upserted ${completedRows} / ${rows.length} rows...`);
          }
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, attempt * 1500));
          }
        }
      }

      if (lastErr) {
        throw new Error(`[${table}] Batch ${idx + 1}/${chunks.length} failed: ${lastErr.message}`);
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker());
  await Promise.all(workers);
  return completedRows;
}

async function createSyncRunLog(supabaseUrl, apiKey, snapshotDate, gameNames) {
  try {
    const resp = await fetch(`${supabaseUrl}/rest/v1/cm_price_guide_sync_runs`, {
      method: 'POST',
      headers: {
        'apikey': apiKey,
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation',
      },
      body: JSON.stringify({
        snapshot_date: snapshotDate,
        games: gameNames,
        status: 'running',
      }),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return Array.isArray(data) && data[0]?.id ? data[0].id : null;
  } catch {
    return null;
  }
}

async function updateSyncRunLog(supabaseUrl, apiKey, runId, patch) {
  if (!runId) return;
  try {
    await fetch(`${supabaseUrl}/rest/v1/cm_price_guide_sync_runs?id=eq.${runId}`, {
      method: 'PATCH',
      headers: {
        'apikey': apiKey,
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal',
      },
      body: JSON.stringify({
        ...patch,
        finished_at: new Date().toISOString(),
      }),
    });
  } catch {
    // Best-effort audit log
  }
}

async function processGame(game, opts) {
  console.log(`\n=== [${game.tcg}] Downloading Cardmarket S3 feeds (game_id=${game.id}) ===`);

  const priceGuideUrl = `${S3_BASE_URL}/priceGuide/price_guide_${game.id}.json`;
  const nonsinglesUrl = `${S3_BASE_URL}/productList/products_nonsingles_${game.id}.json`;
  const singlesUrl = `${S3_BASE_URL}/productList/products_singles_${game.id}.json`;

  const [priceGuideJson, nonsinglesJson, singlesJson] = await Promise.all([
    fetchJsonWithRetry(priceGuideUrl),
    fetchJsonWithRetry(nonsinglesUrl),
    opts.sealedOnly ? Promise.resolve({ products: [] }) : fetchJsonWithRetry(singlesUrl),
  ]);

  const sourceCreatedAt = parseSourceTimestamp(priceGuideJson.createdAt);
  const snapshotDate = (sourceCreatedAt || new Date().toISOString()).slice(0, 10);

  const priceGuides = Array.isArray(priceGuideJson.priceGuides) ? priceGuideJson.priceGuides : [];
  const priceByProductId = new Map();
  for (const pg of priceGuides) {
    if (pg && pg.idProduct != null) {
      priceByProductId.set(Number(pg.idProduct), pg);
    }
  }

  console.log(
    `  Loaded ${priceByProductId.size} price guides, ${(singlesJson.products || []).length} singles, ${(nonsinglesJson.products || []).length} non-singles (snapshot: ${snapshotDate})`
  );

  const mergedById = new Map();
  let singlesCount = 0;
  let sealedCount = 0;

  // 1. Process Singles
  for (const prod of singlesJson.products || []) {
    const idProduct = Number(prod.idProduct);
    if (!Number.isFinite(idProduct) || !prod.name) continue;
    const pg = priceByProductId.get(idProduct) || {};

    mergedById.set(idProduct, {
      id_product: idProduct,
      game_id: game.id,
      tcg: game.tcg,
      name: String(prod.name).trim(),
      name_normalized: normalizeText(prod.name),
      is_sealed: false,
      id_category: prod.idCategory != null ? Number(prod.idCategory) : null,
      category_name: prod.categoryName ? String(prod.categoryName).trim() : null,
      product_type: 'single',
      product_group: 'singles',
      id_expansion: prod.idExpansion != null ? Number(prod.idExpansion) : null,
      id_metacard: prod.idMetacard != null ? Number(prod.idMetacard) : null,
      date_added: prod.dateAdded ? String(prod.dateAdded) : null,

      trend: toNumeric(pg.trend),
      low: toNumeric(pg.low),
      avg: toNumeric(pg.avg),
      avg1: toNumeric(pg.avg1),
      avg7: toNumeric(pg.avg7),
      avg30: toNumeric(pg.avg30),

      trend_holo: toNumeric(pg['trend-holo']),
      low_holo: toNumeric(pg['low-holo']),
      avg_holo: toNumeric(pg['avg-holo']),
      avg1_holo: toNumeric(pg['avg1-holo']),
      avg7_holo: toNumeric(pg['avg7-holo']),
      avg30_holo: toNumeric(pg['avg30-holo']),

      snapshot_date: snapshotDate,
      source_created_at: sourceCreatedAt,
      updated_at: new Date().toISOString(),
    });
    singlesCount++;
  }

  // 2. Process Non-Singles (Displays, ETBs, UPCs, Boosters, Starter Decks, etc.)
  for (const prod of nonsinglesJson.products || []) {
    const idProduct = Number(prod.idProduct);
    if (!Number.isFinite(idProduct) || !prod.name) continue;
    const pg = priceByProductId.get(idProduct) || {};
    const cls = classifySealedProduct(prod.name, prod.categoryName);

    mergedById.set(idProduct, {
      id_product: idProduct,
      game_id: game.id,
      tcg: game.tcg,
      name: String(prod.name).trim(),
      name_normalized: normalizeText(prod.name),
      is_sealed: cls.isSealed,
      id_category: prod.idCategory != null ? Number(prod.idCategory) : null,
      category_name: prod.categoryName ? String(prod.categoryName).trim() : null,
      product_type: cls.productType,
      product_group: cls.productGroup,
      id_expansion: prod.idExpansion != null ? Number(prod.idExpansion) : null,
      id_metacard: prod.idMetacard != null ? Number(prod.idMetacard) : null,
      date_added: prod.dateAdded ? String(prod.dateAdded) : null,

      trend: toNumeric(pg.trend),
      low: toNumeric(pg.low),
      avg: toNumeric(pg.avg),
      avg1: toNumeric(pg.avg1),
      avg7: toNumeric(pg.avg7),
      avg30: toNumeric(pg.avg30),

      trend_holo: toNumeric(pg['trend-holo']),
      low_holo: toNumeric(pg['low-holo']),
      avg_holo: toNumeric(pg['avg-holo']),
      avg1_holo: toNumeric(pg['avg1-holo']),
      avg7_holo: toNumeric(pg['avg7-holo']),
      avg30_holo: toNumeric(pg['avg30-holo']),

      snapshot_date: snapshotDate,
      source_created_at: sourceCreatedAt,
      updated_at: new Date().toISOString(),
    });
    if (cls.isSealed) sealedCount++;
  }

  const catalogRows = Array.from(mergedById.values());

  // Build daily history rows only for products with at least one valid price metric
  const historyRows = [];
  if (!opts.skipHistory) {
    for (const row of catalogRows) {
      const hasPrice =
        row.trend !== null ||
        row.low !== null ||
        row.avg !== null ||
        row.trend_holo !== null ||
        row.low_holo !== null;
      if (!hasPrice) continue;
      historyRows.push({
        id_product: row.id_product,
        snapshot_date: snapshotDate,
        trend: row.trend,
        low: row.low,
        avg: row.avg,
        avg7: row.avg7,
        avg30: row.avg30,
        trend_holo: row.trend_holo,
        low_holo: row.low_holo,
      });
    }
  }

  return {
    game,
    snapshotDate,
    singlesCount,
    sealedCount,
    catalogRows,
    historyRows,
  };
}

async function main() {
  const opts = parseArgs(process.argv);
  const supabaseUrl = (process.env.SUPABASE_URL || 'https://api-supabase.rohdedigital.de').replace(/\/$/, '');
  const apiKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';

  const selectedGames = opts.gameIds.map((id) => GAME_REGISTRY[id]).filter(Boolean);
  console.log('Cardmarket S3 Daily Price Guide Sync');
  console.log(`  Games:        ${selectedGames.map((g) => `${g.tcg} (${g.id})`).join(', ')}`);
  console.log(`  Mode:         ${opts.dryRun ? 'DRY RUN (no DB writes)' : 'LIVE UPSERT'}`);
  console.log(`  Scope:        ${opts.sealedOnly ? 'Sealed/Non-Singles only' : 'Singles + Sealed/Non-Singles'}`);
  console.log(`  History:      ${opts.skipHistory ? 'Disabled' : 'Enabled'}`);

  if (!opts.dryRun && !apiKey) {
    console.error('\nERROR: SUPABASE_SERVICE_ROLE_KEY is required for live writes.');
    console.error('Tip: Run with --dry-run to test downloading & parsing without DB credentials.');
    process.exit(1);
  }

  const startedAt = Date.now();
  let totalSingles = 0;
  let totalSealed = 0;
  let totalHistory = 0;
  let runId = null;

  try {
    const results = [];
    for (const game of selectedGames) {
      const res = await processGame(game, opts);
      results.push(res);
      totalSingles += res.singlesCount;
      totalSealed += res.sealedCount;
    }

    const latestSnapshotDate = results[0]?.snapshotDate || new Date().toISOString().slice(0, 10);

    if (opts.dryRun) {
      console.log('\n=== DRY RUN SUMMARY ===');
      for (const res of results) {
        const displaySamples = res.catalogRows
          .filter((r) => r.product_group === 'display' && r.trend !== null)
          .slice(0, 5);
        const singleSamples = res.catalogRows
          .filter((r) => !r.is_sealed && r.product_group === 'singles' && r.trend !== null)
          .slice(0, 5);

        console.log(`\n[${res.game.tcg}] Total catalog rows: ${res.catalogRows.length} | Priced history rows: ${res.historyRows.length}`);
        console.log(`  Singles: ${res.singlesCount} | Sealed: ${res.sealedCount}`);
        console.log('  Sample Displays / Booster Boxes:');
        for (const d of displaySamples) {
          console.log(`    - #${d.id_product} ${d.name} [${d.product_type}] -> Trend: ${d.trend} € | Low: ${d.low ?? '-'} € | Avg30: ${d.avg30 ?? '-'} €`);
        }
        console.log('  Sample Singles:');
        for (const s of singleSamples) {
          console.log(`    - #${s.id_product} ${s.name} -> Trend: ${s.trend} € | Low: ${s.low ?? '-'} € | Holo-Trend: ${s.trend_holo ?? '-'} €`);
        }
      }
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`\nDry run completed cleanly in ${elapsedSec}s.`);
      return;
    }

    runId = await createSyncRunLog(
      supabaseUrl,
      apiKey,
      latestSnapshotDate,
      selectedGames.map((g) => g.tcg)
    );

    for (const res of results) {
      console.log(`\n=== [${res.game.tcg}] Writing to Supabase (${supabaseUrl}) ===`);
      await postgrestUpsert(
        supabaseUrl,
        apiKey,
        'cm_price_guide',
        res.catalogRows,
        'id_product',
        opts.batchSize,
        opts.concurrency
      );

      if (!opts.skipHistory && res.historyRows.length > 0) {
        const writtenHistory = await postgrestUpsert(
          supabaseUrl,
          apiKey,
          'cm_price_guide_history',
          res.historyRows,
          'id_product,snapshot_date',
          opts.batchSize,
          opts.concurrency
        );
        totalHistory += writtenHistory;
      }
    }

    await updateSyncRunLog(supabaseUrl, apiKey, runId, {
      singles_synced: totalSingles,
      sealed_synced: totalSealed,
      history_rows: totalHistory,
      status: 'success',
    });

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
      `\nSync finished successfully in ${elapsedSec}s! Singles: ${totalSingles}, Sealed: ${totalSealed}, History rows: ${totalHistory}`
    );
  } catch (err) {
    console.error('\nSync FAILED:', err.message);
    await updateSyncRunLog(supabaseUrl, apiKey, runId, {
      singles_synced: totalSingles,
      sealed_synced: totalSealed,
      history_rows: totalHistory,
      status: 'error',
      error_message: err.message,
    });
    process.exit(1);
  }
}

main();
