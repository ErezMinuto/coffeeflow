-- =============================================================================
-- Supplier invoices: one package per invoice month, late invoices as additions
--
-- The bookkeeper asked (2026-12) to receive a month's invoices in ONE file, so
-- they can close a month, and anything that arrives later for that month in a
-- SEPARATE additional file. Until now a package held every unsent confirmed
-- invoice of every month (create_invoice_delivery, 20261025).
--
-- Additive only:
--   * invoice_deliveries.period_month: the invoice month a package covers
--     (first day of the month). NULL = an older package that mixed months.
--   * invoice_deliveries.addition_no: 0 = the month's main package, 1, 2, … =
--     additions. A month counts as already sent when any of its invoices went
--     out before, in any package (the older mixed ones included), so its next
--     package is an addition.
--   * create_invoice_month_delivery(month, ids, name): like
--     create_invoice_delivery, but marks only invoices dated in that month and
--     numbers the package. create_invoice_delivery stays as it is.
--
-- Safe to run twice.
-- =============================================================================

ALTER TABLE public.invoice_deliveries ADD COLUMN IF NOT EXISTS period_month date;
ALTER TABLE public.invoice_deliveries ADD COLUMN IF NOT EXISTS addition_no integer;

-- Backstop against two packages getting the same number (the function also
-- takes a per-month lock).
CREATE UNIQUE INDEX IF NOT EXISTS invoice_deliveries_month_addition_uq
  ON public.invoice_deliveries (period_month, addition_no)
  WHERE period_month IS NOT NULL;

CREATE OR REPLACE FUNCTION public.create_invoice_month_delivery(
  p_month date, p_invoice_ids uuid[], p_created_by_name text DEFAULT NULL)
RETURNS public.invoice_deliveries
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  d       public.invoice_deliveries;
  v_month date := date_trunc('month', p_month)::date;
  v_next  date;
  v_add   integer;
BEGIN
  IF NOT (public.is_admin() OR public.is_bookkeeper()) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_month IS NULL THEN
    RAISE EXCEPTION 'month is required' USING ERRCODE = '22004';
  END IF;
  v_next := (v_month + interval '1 month')::date;

  -- One package per month at a time, so two clicks cannot get the same number.
  PERFORM pg_advisory_xact_lock(hashtext('invoice_month_delivery'), hashtext(v_month::text));

  IF EXISTS (SELECT 1 FROM public.supplier_invoices
              WHERE delivery_id IS NOT NULL
                AND invoice_date >= v_month AND invoice_date < v_next) THEN
    SELECT COALESCE(max(addition_no), 0) + 1 INTO v_add
      FROM public.invoice_deliveries WHERE period_month = v_month;
  ELSE
    v_add := 0;
  END IF;

  INSERT INTO public.invoice_deliveries (invoice_count, created_by, created_by_name, period_month, addition_no)
  VALUES (0, auth.jwt() ->> 'sub', p_created_by_name, v_month, v_add)
  RETURNING * INTO d;

  UPDATE public.supplier_invoices
     SET delivery_id = d.id
   WHERE id = ANY (p_invoice_ids)
     AND status = 'confirmed'
     AND delivery_id IS NULL
     AND invoice_date >= v_month AND invoice_date < v_next;

  UPDATE public.invoice_deliveries v
     SET invoice_count    = s.n,
         total_before_vat = s.before,
         total_incl_vat   = s.total,
         oldest_invoice   = s.oldest,
         newest_invoice   = s.newest
    FROM (SELECT count(*) n, sum(amount_before_vat) before, sum(total_incl_vat) total,
                 min(invoice_date) oldest, max(invoice_date) newest
            FROM public.supplier_invoices WHERE delivery_id = d.id) s
   WHERE v.id = d.id
  RETURNING v.* INTO d;

  IF d.invoice_count = 0 THEN
    DELETE FROM public.invoice_deliveries WHERE id = d.id;
    RAISE EXCEPTION 'no invoices to send for this month (already sent or not confirmed)' USING ERRCODE = 'P0002';
  END IF;
  RETURN d;
END $$;
REVOKE ALL ON FUNCTION public.create_invoice_month_delivery(date, uuid[], text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_month_delivery(date, uuid[], text) TO authenticated;
