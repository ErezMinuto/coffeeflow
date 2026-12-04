-- Weizmann Institute orders: request → MFlow quotation → PO → MFlow tax invoice → packed + shipped.
--
-- The quote and the tax invoice are real MFlow documents, always issued to the
-- one existing MFlow customer "מכון וייצמן למדע" (contact 561367). The
-- requester is identified only by the sale notes. See docs/weizmann-orders.md.
--
-- Every write goes through the weizmann-orders edge function (service role).
-- Staff read these tables from the CoffeeFlow page under RLS; nobody else can.

-- ── What Weizmann can order (MFlow products) ────────────────────────────────
CREATE TABLE IF NOT EXISTS public.weizmann_catalog (
  product_id          bigint PRIMARY KEY,              -- MFlow product id
  name                text    NOT NULL,                -- short Hebrew name shown on the form
  sort                int     NOT NULL DEFAULT 100,
  active              boolean NOT NULL DEFAULT true,
  -- Cached from MFlow by the refresh_catalog action:
  product_type        text,                            -- 'single' | 'variable'
  unit_id             int,
  tax_id              int,
  variations          jsonb   NOT NULL DEFAULT '[]'::jsonb,  -- [{variation_id, name, price_inc_tax}]
  prices_refreshed_at timestamptz
);

-- Seeded from what the institute actually ordered in MFlow (30 recent sales,
-- 2026-11/12). Prices and variations are filled by refresh_catalog.
INSERT INTO public.weizmann_catalog (product_id, name, sort) VALUES
  (952007,  'ונטו דלוקס 1 ק״ג',                 10),
  (952006,  'ונטו פרימיום 1 ק״ג',               11),
  (951915,  'אריסטו 330 גרם',                   20),
  (952128,  'דארק צ׳וקולט 330 גרם',             21),
  (952667,  'טריאסט 330 גרם',                   22),
  (952680,  'פרסטיז׳ 330 גרם',                  23),
  (952646,  'ברזיל פזנדה סרטאו 330 גרם',        30),
  (1183117, 'ג׳ונגל ג׳אווה 330 גרם',            31),
  (952121,  'קולומביה 330 גרם',                 32),
  (951957,  'נטול קפאין 330 גרם',               33),
  (952638,  'גוג׳י 330 גרם',                    34),
  (952165,  'ערכת התנסות מינוטו',               40),
  (952674,  'קפסולות מאורו דה לוקס',            50),
  (952673,  'קפסולות מאורו סנטופרסנטו',         51),
  (952671,  'קפסולות מאורו פרמיום',             52),
  (952221,  'פילטר CLARIS Smart ל־Jura',        60),
  (952222,  'טבליות ניקוי Jura',                61)
ON CONFLICT (product_id) DO NOTHING;

-- ── Orders ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.weizmann_orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  status             text NOT NULL DEFAULT 'pending_confirm' CHECK (status IN (
                       'pending_confirm',  -- form sent, waiting for the requester's email click
                       'creating_quote',   -- claimed; MFlow quotation being created
                       'quote_sent',       -- MFlow quotation exists and was emailed
                       'po_received',      -- a PO is matched; ready to invoice
                       'invoicing',        -- claimed; MFlow conversion in flight
                       'invoiced',         -- MFlow tax invoice exists and was emailed
                       'shipped',          -- packed, tracking number recorded
                       'cancelled',
                       'failed')),         -- see last_error
  requester_name     text NOT NULL,
  requester_phone    text NOT NULL,
  requester_email    text NOT NULL,
  building           text NOT NULL,
  floor              text NOT NULL,
  room               text NOT NULL,
  items              jsonb NOT NULL,       -- [{product_id, variation_id, name, variation_name, qty, unit_price}]
  subtotal           numeric(10,2) NOT NULL,
  shipping           numeric(10,2) NOT NULL,
  total              numeric(10,2) NOT NULL,
  confirm_token_hash text UNIQUE,
  confirm_expires_at timestamptz,
  confirmed_at       timestamptz,
  mflow_sell_id      bigint UNIQUE,
  quote_doc_no       text,
  quote_doc_url      text,
  quote_sent_at      timestamptz,
  po_number          text UNIQUE,
  po_id              uuid,
  po_received_at     timestamptz,
  invoice_doc_no     text,
  invoice_doc_url    text,
  invoiced_at        timestamptz,
  invoiced_by        text,                 -- Clerk user id
  packed_by          text,                 -- employee name as shown in the app
  packed_by_user_id  text,                 -- Clerk user id (from the verified token)
  tracking_number    text,
  shipped_at         timestamptz,
  last_error         text
);
CREATE INDEX IF NOT EXISTS weizmann_orders_status_idx  ON public.weizmann_orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS weizmann_orders_email_idx   ON public.weizmann_orders (lower(requester_email), created_at DESC);

-- ── Purchase orders received (uploaded or from the inbox) ───────────────────
CREATE TABLE IF NOT EXISTS public.weizmann_pos (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  source           text NOT NULL CHECK (source IN ('upload', 'email')),
  email_from       text,
  email_subject    text,
  file_path        text NOT NULL,
  file_sha256      text NOT NULL UNIQUE,
  po_number        text,
  po_total         numeric(10,2),
  requester_name   text,
  extraction       jsonb,
  status           text NOT NULL DEFAULT 'needs_review' CHECK (status IN ('matched', 'needs_review', 'ignored')),
  order_id         uuid REFERENCES public.weizmann_orders(id),
  match_notes      text
);
CREATE INDEX IF NOT EXISTS weizmann_pos_status_idx ON public.weizmann_pos (status, created_at DESC);

-- ── Access: staff read, nobody writes from the browser ──────────────────────
ALTER TABLE public.weizmann_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.weizmann_orders  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.weizmann_pos     ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.weizmann_catalog, public.weizmann_orders, public.weizmann_pos FROM anon;
GRANT SELECT ON public.weizmann_catalog, public.weizmann_orders, public.weizmann_pos TO authenticated;

DROP POLICY IF EXISTS weizmann_catalog_staff_read ON public.weizmann_catalog;
CREATE POLICY weizmann_catalog_staff_read ON public.weizmann_catalog FOR SELECT TO authenticated USING (public.is_staff());
DROP POLICY IF EXISTS weizmann_orders_staff_read ON public.weizmann_orders;
CREATE POLICY weizmann_orders_staff_read  ON public.weizmann_orders  FOR SELECT TO authenticated USING (public.is_staff());
DROP POLICY IF EXISTS weizmann_pos_staff_read ON public.weizmann_pos;
CREATE POLICY weizmann_pos_staff_read     ON public.weizmann_pos     FOR SELECT TO authenticated USING (public.is_staff());

-- PO files: private bucket, read through signed URLs the edge function issues.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('weizmann-po', 'weizmann-po', false, 10485760, ARRAY['application/pdf'])
ON CONFLICT (id) DO NOTHING;
