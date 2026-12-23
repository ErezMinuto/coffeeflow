-- Target roast color per item, for the Roasting page's review.
--
-- The review compares a roast's color_reading with its item's target (the roast
-- profile, or the origin for a simple roast) and suggests a drop-temperature
-- change (src/components/roasting/roastReview.js). It is set in the review
-- drawer and saved on the item; nothing else reads it.
--
-- Additive only: one nullable column on each table, no data changed. NULL = no
-- target set (the review then asks for one). Row-level security and grants on
-- both tables already cover the new columns.

ALTER TABLE public.origins
  ADD COLUMN IF NOT EXISTS target_color numeric
  CONSTRAINT origins_target_color_range CHECK (target_color IS NULL OR (target_color > 0 AND target_color < 200));

ALTER TABLE public.roast_profiles
  ADD COLUMN IF NOT EXISTS target_color numeric
  CONSTRAINT roast_profiles_target_color_range CHECK (target_color IS NULL OR (target_color > 0 AND target_color < 200));

COMMENT ON COLUMN public.origins.target_color IS
  'Target roast color (same meter and scale as roasts.color_reading; lower = darker) for roasts of this origin. Set in the Roasting review drawer.';
COMMENT ON COLUMN public.roast_profiles.target_color IS
  'Target roast color (same meter and scale as roasts.color_reading; lower = darker) for roasts of this profile. Set in the Roasting review drawer.';
