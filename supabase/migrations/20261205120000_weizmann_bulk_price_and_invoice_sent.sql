-- Weizmann orders, follow-up (Erez, 2026-12-05).
--
-- 1. Bulk price: Nespresso-compatible capsules are ₪18 a pack, ₪16 a pack once
--    the order has 10 or more capsule packs across all capsule types together.
--    Products sharing a bulk_group are counted together.
-- 2. The tax invoice is emailed by MFlow's own "send to email" button (it goes
--    to the email on the MFlow customer profile). MFlow's API cannot press it,
--    so staff press it and the page records that it was done.

ALTER TABLE public.weizmann_catalog
  ADD COLUMN IF NOT EXISTS bulk_group   text,
  ADD COLUMN IF NOT EXISTS bulk_min_qty int,
  ADD COLUMN IF NOT EXISTS bulk_price   numeric(10,2);

UPDATE public.weizmann_catalog
   SET bulk_group = 'capsules', bulk_min_qty = 10, bulk_price = 16
 WHERE product_id IN (952674, 952673, 952671);

ALTER TABLE public.weizmann_orders
  ADD COLUMN IF NOT EXISTS invoice_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS invoice_sent_by text;   -- Clerk user id
