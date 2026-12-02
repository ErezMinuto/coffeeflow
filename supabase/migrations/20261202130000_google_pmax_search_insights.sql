-- Performance Max search-term data for the marketing agents.
--
-- google-sync's search_terms block reads search_term_view, which covers Search
-- campaigns only, so google_search_terms has no rows for PMax (campaign
-- 22703385065 noam_coffee_machine_Marzocco). An outside check on 2026-12-02
-- found 8.52 of its 8.57 conversions came from brand queries ("מינוטו",
-- "מינוטו קפה") that the Brand Search campaign already covers.
--
--   google_pmax_search_insights   source = 'search_term': one row per PMax
--                                 search term per day (campaign_search_term_view),
--                                 with cost. period_start = period_end = day.
--                                 source = 'category': Google's search
--                                 categories per campaign over a window
--                                 (campaign_search_term_insight). No cost
--                                 (cost_micros NULL). category_label '' is
--                                 Google's catch-all category.
--
-- Separate from google_search_terms on purpose: the readers of that table sum
-- it, and PMax rows there would double-count or skew them.
--
-- Written by google-sync (service role) behind ops_profile
-- 'google_pmax_search_sync', which starts enabled in dry-run (fetches and
-- reports in sync_log.stats.pmax, writes nothing). Set dry_run:false to write;
-- enabled:false turns it off. Additive only.

CREATE TABLE IF NOT EXISTS public.google_pmax_search_insights (
  source            text    NOT NULL CHECK (source IN ('search_term', 'category')),
  campaign_id       text    NOT NULL,
  period_start      date    NOT NULL,
  period_end        date    NOT NULL,
  category_id       text    NOT NULL DEFAULT '',
  category_label    text    NOT NULL DEFAULT '',
  search_term       text    NOT NULL DEFAULT '',
  impressions       bigint  NOT NULL DEFAULT 0,
  clicks            bigint  NOT NULL DEFAULT 0,
  cost_micros       bigint,                       -- NULL for source = 'category'
  conversions       numeric NOT NULL DEFAULT 0,
  conversion_value  numeric NOT NULL DEFAULT 0,
  synced_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, campaign_id, period_start, period_end, category_id, search_term),
  CHECK (period_end >= period_start)
);
CREATE INDEX IF NOT EXISTS google_pmax_search_insights_campaign_idx
  ON public.google_pmax_search_insights (campaign_id, source, period_end DESC);

-- Same access as the other google_* performance tables that admins read:
-- service role writes, signed-in admins read. No anon access.
ALTER TABLE public.google_pmax_search_insights ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS google_pmax_search_insights_admin_read ON public.google_pmax_search_insights;
CREATE POLICY google_pmax_search_insights_admin_read ON public.google_pmax_search_insights
  FOR SELECT TO authenticated USING (public.is_admin());
GRANT SELECT ON TABLE public.google_pmax_search_insights TO authenticated;
GRANT ALL ON TABLE public.google_pmax_search_insights TO service_role;

INSERT INTO public.ops_profile (key, value, description)
VALUES ('google_pmax_search_sync',
        '{"enabled": true, "dry_run": true, "days": 30, "campaign_ids": []}'::jsonb,
        'google-sync PMax search terms + categories into google_pmax_search_insights. enabled:false = off. dry_run:true = fetch and report counts and a top-10 sample in sync_log.stats.pmax, write nothing. days = window (1-90). campaign_ids [] = every non-removed PMax campaign, or list ids (e.g. ["22703385065"]) to limit it.')
ON CONFLICT (key) DO NOTHING;
