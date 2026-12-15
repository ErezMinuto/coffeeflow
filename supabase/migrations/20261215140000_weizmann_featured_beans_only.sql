-- Weizmann order form: the fixed list at the top is coffee beans only
-- (Minuto 330g bags, Veneto 1kg, the tasting kit). Erez, 2026-12-15.
--
-- These eight leave the fixed list but stay orderable: each was checked live
-- to come up in the form's search and resolve to this same MFlow product, and
-- the capsules keep their bulk_group price (10+ packs).
-- Data only, reversible by setting featured back to true.
UPDATE public.weizmann_catalog
SET featured = false
WHERE product_id IN (
  952674,   -- קפסולות מאורו דה לוקס
  952673,   -- קפסולות מאורו סנטופרסנטו
  952671,   -- קפסולות מאורו פרמיום
  951863,   -- דריפר Hario Switch 200 מ״ל
  1865910,  -- דריפר Hario Switch 300 מ״ל
  952221,   -- פילטר CLARIS Smart ל־Jura
  952222,   -- טבליות ניקוי Jura
  1752511   -- מסיר אבנית אקולוגי Eco Klear
);
