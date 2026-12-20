-- Weizmann orders: a PO that approves fewer units than the quote.
--
-- Staff lower the quantities to the PO ("עדכון לפי הז״ר"), weizmann-orders
-- rewrites the MFlow quotation to match, and only then may the tax invoice be
-- issued (issue_invoice refuses while the PO total differs from the order).
--
-- Additive only: two new columns with defaults, one ops_profile row (off).

ALTER TABLE public.weizmann_orders
  -- Every adjustment: {at, by, po_total, before:{items,subtotal,shipping,total}, after:{…}}.
  -- The order row holds the current version; this keeps each earlier one.
  ADD COLUMN IF NOT EXISTS po_adjustments jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Short lock while the MFlow quotation is being rewritten (stale after 5 minutes).
  ADD COLUMN IF NOT EXISTS adjusting_since timestamptz;

-- Starts off: until enabled:true, adjust_to_po only previews (dry run).
INSERT INTO public.ops_profile (key, value, description)
VALUES ('weizmann_po_adjust',
        '{"enabled": false}'::jsonb,
        'Weizmann orders: "עדכון לפי הז״ר" (weizmann-orders action adjust_to_po) lowers quantities to a smaller PO and rewrites the MFlow quotation. enabled:false = preview only, nothing written.')
ON CONFLICT (key) DO NOTHING;
