-- Weizmann order form: add the Eco Klear descaler (MFlow product 1752511,
-- "מסיר אבנית אקולוגי למכונות קפה Eco Klear", barcode 7290019907459).
-- Additive only. Price and variations are filled by refresh_catalog
-- ("רענון מחירים מ־MFlow" on the staff page); until then the public form hides it.
INSERT INTO public.weizmann_catalog (product_id, name, sort) VALUES
  (1752511, 'מסיר אבנית אקולוגי Eco Klear', 62)
ON CONFLICT (product_id) DO NOTHING;
