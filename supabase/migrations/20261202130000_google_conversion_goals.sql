-- Google Ads conversion goals: which conversion actions count in each campaign.
--
-- WHY: on 2026-12-02 account 378-229-9936 had two PURCHASE actions in use
-- ("Purchase (GAds-PyourSite)", counted in some campaigns through a custom
-- goal, and "minuto - GA4 (web) purchase", the account default). A campaign
-- that counts both double counts purchases and inflates reported ROAS.
-- google_conversion_actions alone cannot show this: primary_for_goal is
-- account-wide, while custom goals and campaign-specific goals decide what a
-- given campaign counts. These tables hold that per-campaign picture.
--
-- Written by google-sync (mode=settings, service role) from the Google Ads
-- API, read-only on the Google side. Each sync replaces the rows (older rows
-- are pruned). Additive only: new column, new tables, new views.
--
-- RLS on, no policies: service role only, like google_conversion_actions.

ALTER TABLE public.google_conversion_actions ADD COLUMN IF NOT EXISTS origin text;

-- Account-default goals (category + origin) and whether they are biddable.
CREATE TABLE IF NOT EXISTS public.google_customer_conversion_goals (
  category  text NOT NULL,
  origin    text NOT NULL,
  biddable  boolean NOT NULL DEFAULT false,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (category, origin)
);

-- The goals each campaign actually uses (inherited or campaign-specific).
CREATE TABLE IF NOT EXISTS public.google_campaign_conversion_goals (
  campaign_id text NOT NULL,
  category    text NOT NULL,
  origin      text NOT NULL,
  biddable    boolean NOT NULL DEFAULT false,
  synced_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, category, origin)
);

-- CUSTOMER = account goals, CAMPAIGN = campaign-specific; with a custom goal
-- the campaign counts exactly that goal's actions.
CREATE TABLE IF NOT EXISTS public.google_campaign_goal_config (
  campaign_id               text PRIMARY KEY,
  goal_config_level         text,
  custom_conversion_goal_id text,
  synced_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.google_custom_conversion_goals (
  goal_id               text PRIMARY KEY,
  name                  text,
  status                text,
  conversion_action_ids text[] NOT NULL DEFAULT '{}',
  synced_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.google_customer_conversion_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_campaign_conversion_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_campaign_goal_config      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_custom_conversion_goals   ENABLE ROW LEVEL SECURITY;

-- One row per (campaign, conversion action) that counts in the campaign's
-- "Conversions" column:
--   custom goal  — the campaign's config is CAMPAIGN-level with a custom goal:
--                  exactly that goal's ENABLED actions, primary or not;
--   goal         — otherwise: ENABLED, primary_for_goal actions whose
--                  category + origin is biddable for the campaign (its own
--                  campaign goals, or the account goals if it has none synced).
-- security_invoker: callers see only what the base tables' RLS lets them see.
CREATE OR REPLACE VIEW public.google_campaign_counted_conversions
WITH (security_invoker = true) AS
WITH campaigns AS (
  SELECT campaign_id FROM public.google_campaign_conversion_goals
  UNION
  SELECT campaign_id FROM public.google_campaign_goal_config
),
custom AS (
  SELECT cfg.campaign_id, g.goal_id, g.name AS goal_name, unnest(g.conversion_action_ids) AS action_id
  FROM public.google_campaign_goal_config cfg
  JOIN public.google_custom_conversion_goals g ON g.goal_id = cfg.custom_conversion_goal_id
  WHERE cfg.goal_config_level = 'CAMPAIGN'
    AND g.status = 'ENABLED'
),
standard_goals AS (
  SELECT c.campaign_id, cg.category, cg.origin
  FROM campaigns c
  JOIN public.google_campaign_conversion_goals cg ON cg.campaign_id = c.campaign_id
  WHERE cg.biddable
  UNION ALL
  SELECT c.campaign_id, ag.category, ag.origin
  FROM campaigns c
  JOIN public.google_customer_conversion_goals ag ON ag.biddable
  WHERE NOT EXISTS (SELECT 1 FROM public.google_campaign_conversion_goals x WHERE x.campaign_id = c.campaign_id)
)
SELECT cu.campaign_id, s.name AS campaign_name, s.status AS campaign_status,
       a.action_id, a.name AS action_name, a.category, a.origin,
       'custom goal: ' || coalesce(cu.goal_name, cu.goal_id) AS counted_via
FROM custom cu
JOIN public.google_conversion_actions a ON a.action_id = cu.action_id AND a.status = 'ENABLED'
LEFT JOIN public.google_campaign_settings s ON s.campaign_id = cu.campaign_id
UNION ALL
SELECT sg.campaign_id, s.name, s.status,
       a.action_id, a.name, a.category, a.origin,
       'goal: ' || sg.category || ' / ' || sg.origin
FROM standard_goals sg
JOIN public.google_conversion_actions a
  ON a.category = sg.category AND a.origin = sg.origin
 AND a.status = 'ENABLED' AND a.primary_for_goal
LEFT JOIN public.google_campaign_settings s ON s.campaign_id = sg.campaign_id
WHERE NOT EXISTS (SELECT 1 FROM custom cu2 WHERE cu2.campaign_id = sg.campaign_id);

-- Campaigns where more than one PURCHASE action counts: purchases are double
-- counted there and reported ROAS is inflated. Which action stays primary is
-- the owner's decision in Google Ads; this only makes the overlap visible.
CREATE OR REPLACE VIEW public.google_purchase_double_count
WITH (security_invoker = true) AS
SELECT campaign_id, campaign_name, campaign_status,
       count(DISTINCT action_id)                         AS purchase_actions,
       array_agg(DISTINCT action_name ORDER BY action_name) AS action_names
FROM public.google_campaign_counted_conversions
WHERE category = 'PURCHASE'
GROUP BY campaign_id, campaign_name, campaign_status
HAVING count(DISTINCT action_id) > 1;

COMMENT ON VIEW public.google_purchase_double_count IS
  'Campaigns counting more than one PURCHASE conversion action (double-counted purchases). Synced by google-sync mode=settings.';
