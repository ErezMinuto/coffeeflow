-- Weizmann order form: AI product search over the whole shop.
--
-- The form keeps its curated list (coffee, capsules, Jura items) and adds a
-- search box over every website product (woo_products). When a requester adds
-- a searched product, weizmann-orders resolves it to its MFlow product and
-- caches it here as a non-featured row, so request validation, the MFlow quote
-- and invoicing work exactly as for the curated list.
--
-- Additive only: new columns with defaults, one new table, one ops_profile row.

ALTER TABLE public.weizmann_catalog
  ADD COLUMN IF NOT EXISTS featured  boolean NOT NULL DEFAULT true,  -- shown in the fixed list on the form
  ADD COLUMN IF NOT EXISTS woo_id    integer,                        -- website product it was resolved from
  ADD COLUMN IF NOT EXISTS sku       text,
  ADD COLUMN IF NOT EXISTS image_url text;

CREATE INDEX IF NOT EXISTS weizmann_catalog_woo_id_idx ON public.weizmann_catalog (woo_id);

-- One row per public search / resolve call, for the rate limit. Hashed IP only.
CREATE TABLE IF NOT EXISTS public.weizmann_search_hits (
  id         bigserial PRIMARY KEY,
  ip_hash    text        NOT NULL,
  kind       text        NOT NULL,            -- 'search' | 'resolve'
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS weizmann_search_hits_ip_time_idx ON public.weizmann_search_hits (ip_hash, created_at);
CREATE INDEX IF NOT EXISTS weizmann_search_hits_time_idx    ON public.weizmann_search_hits (created_at);
ALTER TABLE public.weizmann_search_hits ENABLE ROW LEVEL SECURITY;   -- no policies: service role only
REVOKE ALL ON public.weizmann_search_hits FROM anon, authenticated;

-- Off switch: {"enabled": false} hides the search box and refuses search/resolve.
INSERT INTO public.ops_profile (key, value, description)
VALUES ('weizmann_ai_search',
        '{"enabled": true}'::jsonb,
        'Weizmann order form AI product search (weizmann-orders actions search/resolve). enabled:false hides the search box and refuses both actions; the curated list keeps working.')
ON CONFLICT (key) DO NOTHING;
