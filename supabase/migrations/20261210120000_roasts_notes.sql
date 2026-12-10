-- Free-text remarks on a roast (Erez, 2026-12-10).
-- Additive only: a nullable column, existing rows stay NULL.
ALTER TABLE public.roasts
  ADD COLUMN IF NOT EXISTS notes text;
