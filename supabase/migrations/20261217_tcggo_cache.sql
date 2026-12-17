-- ============================================================================
-- TCGGO Ultra API Cache & Card Mapping Table
-- ============================================================================
-- Caches resolved TCGGO card metadata, Cardmarket IDs, variants, and Near-Mint
-- language-specific prices so repeated CSV uploads require zero RapidAPI calls
-- within the 24h TTL and preserve permanent CSV-to-ID mappings.
--
-- Run once in the Supabase SQL Editor (or via supabase db push).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.tcggo_cache (
  lookup_key       TEXT PRIMARY KEY,
  game             TEXT NOT NULL,
  tcggo_id         BIGINT,
  cardmarket_id    BIGINT,
  tcgplayer_id     BIGINT,
  name             TEXT,
  name_en          TEXT,
  card_number      TEXT,
  card_code_number TEXT,
  episode_code     TEXT,
  episode_name     TEXT,
  image_url        TEXT,
  tcggo_url        TEXT,
  prices_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  variants_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  fetched_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tcggo_cache_cardmarket_id
  ON public.tcggo_cache (cardmarket_id);

CREATE INDEX IF NOT EXISTS idx_tcggo_cache_game_code
  ON public.tcggo_cache (game, card_code_number);

CREATE INDEX IF NOT EXISTS idx_tcggo_cache_fetched_at
  ON public.tcggo_cache (fetched_at DESC);

ALTER TABLE public.tcggo_cache ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read tcggo_cache" ON public.tcggo_cache;
CREATE POLICY "Public read tcggo_cache"
  ON public.tcggo_cache
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Authenticated insert tcggo_cache" ON public.tcggo_cache;
CREATE POLICY "Authenticated insert tcggo_cache"
  ON public.tcggo_cache
  FOR INSERT
  TO authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated update tcggo_cache" ON public.tcggo_cache;
CREATE POLICY "Authenticated update tcggo_cache"
  ON public.tcggo_cache
  FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access tcggo_cache" ON public.tcggo_cache;
CREATE POLICY "Service role full access tcggo_cache"
  ON public.tcggo_cache
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
