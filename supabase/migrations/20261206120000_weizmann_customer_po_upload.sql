-- Weizmann orders: the requester uploads the purchase order (Erez, 2026-12-06).
--
-- The quote email carries a private link (one token per order). Whoever has the
-- link can upload a PO PDF for that order only, while it waits for a PO.

ALTER TABLE public.weizmann_orders
  ADD COLUMN IF NOT EXISTS po_upload_token_hash text UNIQUE;

-- Which order a customer upload was for (set even when it still needs review).
ALTER TABLE public.weizmann_pos
  ADD COLUMN IF NOT EXISTS target_order_id uuid REFERENCES public.weizmann_orders(id);
CREATE INDEX IF NOT EXISTS weizmann_pos_target_idx ON public.weizmann_pos (target_order_id);

ALTER TABLE public.weizmann_pos DROP CONSTRAINT IF EXISTS weizmann_pos_source_check;
ALTER TABLE public.weizmann_pos
  ADD CONSTRAINT weizmann_pos_source_check CHECK (source IN ('upload', 'email', 'customer'));
