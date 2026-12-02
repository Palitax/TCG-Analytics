-- ============================================================================
-- Cardmarket Official S3 Daily Price Guide Base Layer
-- ============================================================================
-- Stores daily official Cardmarket S3 snapshots (singles + sealed/nonsingles)
-- separately from exact Extension scans (`price_history`), so both layers can
-- work cleanly side-by-side without overwriting or polluting user scans.
--
-- Run once in the Supabase SQL Editor (or via supabase db push).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Latest daily snapshot per Cardmarket product (`idProduct`)
CREATE TABLE IF NOT EXISTS public.cm_price_guide (
  id_product         BIGINT PRIMARY KEY,
  game_id            SMALLINT NOT NULL,
  tcg                TEXT NOT NULL,               -- e.g. 'Pokemon', 'OnePiece', 'Magic', 'YuGiOh', 'Lorcana'
  name               TEXT NOT NULL,
  name_normalized    TEXT NOT NULL,               -- lowercase, accent-stripped for fast search
  is_sealed          BOOLEAN NOT NULL DEFAULT FALSE,
  id_category        INTEGER,
  category_name      TEXT,
  product_type       TEXT NOT NULL DEFAULT 'single',  -- 'single', 'display', 'etb', 'upc', 'promo-box', 'bundle', 'tin', 'blister', 'booster', 'deck', 'sealed'
  product_group      TEXT NOT NULL DEFAULT 'singles', -- 'singles', 'display', 'etb', 'upc-promo', 'tin-blister', 'booster-deck', 'sealed'
  id_expansion       INTEGER,
  id_metacard        INTEGER,
  date_added         TEXT,

  -- Standard Cardmarket Price Guide metrics (EUR)
  trend              NUMERIC(12, 2),
  low                NUMERIC(12, 2),
  avg                NUMERIC(12, 2),
  avg1               NUMERIC(12, 2),
  avg7               NUMERIC(12, 2),
  avg30              NUMERIC(12, 2),

  -- Holo / Foil Cardmarket Price Guide metrics (EUR)
  trend_holo         NUMERIC(12, 2),
  low_holo           NUMERIC(12, 2),
  avg_holo           NUMERIC(12, 2),
  avg1_holo          NUMERIC(12, 2),
  avg7_holo          NUMERIC(12, 2),
  avg30_holo         NUMERIC(12, 2),

  snapshot_date      DATE NOT NULL,
  source_created_at  TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for fast webapp search & filtering across 80k+ products
CREATE INDEX IF NOT EXISTS idx_cm_price_guide_name_trgm
  ON public.cm_price_guide USING gin (name_normalized gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_cm_price_guide_tcg_sealed_group
  ON public.cm_price_guide (tcg, is_sealed, product_group);

CREATE INDEX IF NOT EXISTS idx_cm_price_guide_game_id
  ON public.cm_price_guide (game_id);

CREATE INDEX IF NOT EXISTS idx_cm_price_guide_snapshot_date
  ON public.cm_price_guide (snapshot_date DESC);

-- 2. Daily historical price series (auto-populated by each nightly sync)
CREATE TABLE IF NOT EXISTS public.cm_price_guide_history (
  id_product         BIGINT NOT NULL REFERENCES public.cm_price_guide (id_product) ON DELETE CASCADE,
  snapshot_date      DATE NOT NULL,
  trend              NUMERIC(12, 2),
  low                NUMERIC(12, 2),
  avg                NUMERIC(12, 2),
  avg7               NUMERIC(12, 2),
  avg30              NUMERIC(12, 2),
  trend_holo         NUMERIC(12, 2),
  low_holo           NUMERIC(12, 2),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id_product, snapshot_date)
);

CREATE INDEX IF NOT EXISTS idx_cm_price_guide_history_product_date
  ON public.cm_price_guide_history (id_product, snapshot_date DESC);

-- 3. Sync run audit log (tracks daily cron runs)
CREATE TABLE IF NOT EXISTS public.cm_price_guide_sync_runs (
  id                 BIGSERIAL PRIMARY KEY,
  started_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at        TIMESTAMPTZ,
  snapshot_date      DATE NOT NULL,
  games              TEXT[] NOT NULL DEFAULT '{}',
  singles_synced     INTEGER NOT NULL DEFAULT 0,
  sealed_synced      INTEGER NOT NULL DEFAULT 0,
  history_rows       INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'running', -- 'running', 'success', 'partial', 'error'
  error_message      TEXT
);

-- ============================================================================
-- Row Level Security (RLS)
-- Public read-only access for Webapp / Extension; writes restricted to service_role.
-- ============================================================================

ALTER TABLE public.cm_price_guide ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cm_price_guide_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cm_price_guide_sync_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read cm_price_guide" ON public.cm_price_guide;
CREATE POLICY "Public read cm_price_guide"
  ON public.cm_price_guide
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Public read cm_price_guide_history" ON public.cm_price_guide_history;
CREATE POLICY "Public read cm_price_guide_history"
  ON public.cm_price_guide_history
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Public read cm_price_guide_sync_runs" ON public.cm_price_guide_sync_runs;
CREATE POLICY "Public read cm_price_guide_sync_runs"
  ON public.cm_price_guide_sync_runs
  FOR SELECT
  TO anon, authenticated
  USING (true);

-- Explicit service_role full access (for GitHub Actions / CLI daily sync)
DROP POLICY IF EXISTS "Service role full access cm_price_guide" ON public.cm_price_guide;
CREATE POLICY "Service role full access cm_price_guide"
  ON public.cm_price_guide
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access cm_price_guide_history" ON public.cm_price_guide_history;
CREATE POLICY "Service role full access cm_price_guide_history"
  ON public.cm_price_guide_history
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access cm_price_guide_sync_runs" ON public.cm_price_guide_sync_runs;
CREATE POLICY "Service role full access cm_price_guide_sync_runs"
  ON public.cm_price_guide_sync_runs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
