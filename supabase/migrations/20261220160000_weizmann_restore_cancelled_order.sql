-- One-off data fix (Erez OK'd, 2026-12-20): the order of חן בסוב was cancelled
-- by mistake on the staff page. Cancel only sets status; everything else
-- (items, total, quote 5295, PO 12605763) is intact. Put it back to po_received.
-- Safe to run twice: only a still-cancelled, never-invoiced order with a PO matches.
UPDATE public.weizmann_orders
   SET status = 'po_received', updated_at = now()
 WHERE id = 'a9622a36-0ab6-4e13-b2f1-e84955a2f7cd'
   AND status = 'cancelled'
   AND invoice_doc_no IS NULL
   AND po_id IS NOT NULL;
