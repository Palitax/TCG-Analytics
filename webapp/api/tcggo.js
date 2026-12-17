/**
 * Vercel Serverless Proxy for TCGGO Ultra (RapidAPI `cardmarket-api-tcg`)
 *
 * - Reads TCGGO_RAPIDAPI_KEY exclusively from server environment variables.
 * - Requires a valid Supabase user Bearer token so public visitors cannot burn quota.
 * - Enforces strict game/action allowlists and batch caps (max 20 IDs per batch call).
 * - RapidAPI routes use no `/v1/tcgapi` prefix (e.g. `/pokemon-jp/cards`).
 */

const RAPIDAPI_HOST = 'cardmarket-api-tcg.p.rapidapi.com';
const RAPIDAPI_BASE = `https://${RAPIDAPI_HOST}`;

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://api-supabase.rohdedigital.de';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNjQxNzY5MjAwLCJleHAiOjI3OTk1MzU2MDB9.dLVXX_m4DKuyn028uVpXtQOI_Kp08FmTZ8GvTqT0DSk';

const ALLOWED_GAMES = new Set([
  'pokemon',
  'pokemon-jp',
  'one-piece',
  'one-piece-jp',
  'lorcana',
  'magic',
  'yugioh',
]);

const ALLOWED_ACTIONS = new Set(['batch', 'search', 'episode_cards', 'card']);

// In-memory 60s token verification cache to avoid hitting Supabase Auth on every batch page
const verifiedTokenCache = new Map();
const TOKEN_CACHE_TTL_MS = 60 * 1000;
const TOKEN_CACHE_MAX = 200;

async function verifySupabaseBearerToken(authHeader) {
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token || token.length < 20 || token.length > 4096) {
    return null;
  }

  const now = Date.now();
  const cached = verifiedTokenCache.get(token);
  if (cached && cached.expiresAt > now) {
    return cached.userId;
  }
  if (cached) {
    verifiedTokenCache.delete(token);
  }

  try {
    const resp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      return null;
    }
    const user = await resp.json();
    if (!user?.id) {
      return null;
    }

    if (verifiedTokenCache.size >= TOKEN_CACHE_MAX) {
      const oldestKey = verifiedTokenCache.keys().next().value;
      if (oldestKey) verifiedTokenCache.delete(oldestKey);
    }
    verifiedTokenCache.set(token, { userId: user.id, expiresAt: now + TOKEN_CACHE_TTL_MS });
    return user.id;
  } catch {
    return null;
  }
}

function sanitizeIdList(raw, maxItems = 20, numericOnly = true) {
  if (!raw) return [];
  const items = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const filtered = numericOnly
    ? items.filter((s) => /^\d+$/.test(s))
    : items.filter((s) => /^[A-Za-z0-9_-]+$/.test(s));
  return Array.from(new Set(filtered)).slice(0, maxItems);
}

function buildUpstreamUrl(query) {
  const game = String(query.game || '').trim().toLowerCase();
  const action = String(query.action || '').trim().toLowerCase();

  if (!ALLOWED_GAMES.has(game)) {
    return { error: `Unsupported game: ${game}`, status: 400 };
  }
  if (!ALLOWED_ACTIONS.has(action)) {
    return { error: `Unsupported action: ${action}`, status: 400 };
  }

  const includeVariants = query.include_variants === '0' || query.include_variants === 'false' ? '0' : '1';
  const params = new URLSearchParams();
  params.set('include_variants', includeVariants);

  if (query.currency && /^[A-Z]{3}$/.test(String(query.currency).trim().toUpperCase())) {
    params.set('currency', String(query.currency).trim().toUpperCase());
  }

  if (action === 'batch') {
    if (query.cardmarket_ids) {
      const ids = sanitizeIdList(query.cardmarket_ids, 20, true);
      if (ids.length === 0) return { error: 'Invalid cardmarket_ids', status: 400 };
      params.set('cardmarket_ids', ids.join(','));
    } else if (query.tcgids) {
      const ids = sanitizeIdList(query.tcgids, 20, false);
      if (ids.length === 0) return { error: 'Invalid tcgids', status: 400 };
      params.set('tcgids', ids.join(','));
    } else if (query.ids) {
      const ids = sanitizeIdList(query.ids, 20, true);
      if (ids.length === 0) return { error: 'Invalid ids', status: 400 };
      params.set('ids', ids.join(','));
    } else {
      return { error: 'batch action requires cardmarket_ids, tcgids, or ids', status: 400 };
    }
    return { url: `${RAPIDAPI_BASE}/${game}/cards?${params.toString()}` };
  }

  if (action === 'search') {
    const name = query.name ? String(query.name).trim() : '';
    const search = query.search ? String(query.search).trim() : '';
    const cardNumber = query.card_number ? String(query.card_number).trim() : '';
    const episodeId = query.episode_id && /^\d+$/.test(String(query.episode_id)) ? String(query.episode_id) : '';
    const page = query.page && /^\d+$/.test(String(query.page)) ? Math.max(1, parseInt(query.page, 10)) : 1;

    if (!name && !search && !cardNumber && !episodeId) {
      return { error: 'search action requires at least one of name, search, card_number, episode_id', status: 400 };
    }

    if (name) params.set('name', name);
    if (search) params.set('search', search);
    if (cardNumber) params.set('card_number', cardNumber);
    if (episodeId) params.set('episode_id', episodeId);
    params.set('page', String(page));

    return { url: `${RAPIDAPI_BASE}/${game}/cards/search?${params.toString()}` };
  }

  if (action === 'episode_cards') {
    const episodeId = query.episode_id && /^\d+$/.test(String(query.episode_id)) ? String(query.episode_id) : '';
    if (!episodeId) return { error: 'episode_cards action requires numeric episode_id', status: 400 };
    const page = query.page && /^\d+$/.test(String(query.page)) ? Math.max(1, parseInt(query.page, 10)) : 1;
    const perPageRaw = query.per_page && /^\d+$/.test(String(query.per_page)) ? parseInt(query.per_page, 10) : 100;
    const perPage = Math.min(100, Math.max(1, perPageRaw));
    params.set('page', String(page));
    params.set('per_page', String(perPage));
    return { url: `${RAPIDAPI_BASE}/${game}/episodes/${episodeId}/cards?${params.toString()}` };
  }

  // action === 'card'
  const id = query.id && /^\d+$/.test(String(query.id)) ? String(query.id) : '';
  if (!id) return { error: 'card action requires numeric id', status: 400 };
  return { url: `${RAPIDAPI_BASE}/${game}/cards/${id}?${params.toString()}` };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const rapidApiKey = process.env.TCGGO_RAPIDAPI_KEY;
  if (!rapidApiKey) {
    return res.status(503).json({ error: 'TCGGO_RAPIDAPI_KEY not configured on server' });
  }

  const userId = await verifySupabaseBearerToken(req.headers.authorization);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized: valid Supabase session required' });
  }

  const built = buildUpstreamUrl(req.query || {});
  if (built.error) {
    return res.status(built.status || 400).json({ error: built.error });
  }

  try {
    const upstreamResp = await fetch(built.url, {
      method: 'GET',
      headers: {
        'x-rapidapi-key': rapidApiKey,
        'x-rapidapi-host': RAPIDAPI_HOST,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(25000),
    });

    const text = await upstreamResp.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return res.status(502).json({
        error: 'Invalid JSON returned by TCGGO upstream',
        upstreamStatus: upstreamResp.status,
      });
    }

    if (!upstreamResp.ok) {
      return res.status(upstreamResp.status).json({
        error: payload?.message || payload?.error || `TCGGO upstream HTTP ${upstreamResp.status}`,
        upstreamStatus: upstreamResp.status,
      });
    }

    const remaining = upstreamResp.headers.get('x-ratelimit-requests-remaining');
    const limit = upstreamResp.headers.get('x-ratelimit-requests-limit');
    const reset = upstreamResp.headers.get('x-ratelimit-requests-reset');

    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.status(200).json({
      ...payload,
      _meta: {
        rateLimitRemaining: remaining != null ? Number(remaining) : null,
        rateLimitLimit: limit != null ? Number(limit) : null,
        rateLimitReset: reset != null ? Number(reset) : null,
      },
    });
  } catch (err) {
    return res.status(502).json({ error: err?.message || 'TCGGO upstream request failed' });
  }
}
