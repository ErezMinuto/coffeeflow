-- Artisan roast review: the curve checks made at upload, shown by the review
-- button on the Roasting page.
--
-- artisan-import reviews the curve while the whole file is in hand (the curve
-- itself is not stored, so it cannot be done later) and writes the result
-- here: {v, ror_window_s, ror_fc, drying_burner, findings: [{kind, ...}]}
-- (supabase/functions/_shared/roast_review.ts). Suggestions only; nothing
-- reads it to change a roast, weights or stock.
--
-- Additive only: one new nullable column. Profiles uploaded before this have
-- NULL (no curve left to review); the page then shows only the comparison
-- with earlier roasts, from `computed`. Row-level security and grants on the
-- table already cover the new column.

ALTER TABLE public.artisan_profiles
  ADD COLUMN IF NOT EXISTS review jsonb;

COMMENT ON COLUMN public.artisan_profiles.review IS
  'Curve review made at upload by artisan-import (_shared/roast_review.ts): RoR crash/flick/stall, BT spikes, missing marks, late or missed slider alarms. NULL = uploaded before the review existed, or the file had no usable curve.';
