-- Checks the views google_campaign_counted_conversions and
-- google_purchase_double_count (migration 20261202120000_google_conversion_goals).
-- Always ends in RAISE EXCEPTION, so every write is rolled back.
--
-- Dry-run before applying the migration (nothing persists):
--   BEGIN; <migration file>; <this file>; ROLLBACK;
-- After applying, run this file on its own.
--
-- Fixtures use ids starting 'ci-' and the made-up origin 'CI_TEST', so they
-- never join with real synced rows; checks only look at 'ci-' ids.
DO $t$
DECLARE
  r jsonb := '{}'::jsonb;
  n int;
  names text[];
BEGIN
  -- Actions: two PURCHASE (GA4 primary, PixelYourSite secondary), one
  -- secondary ADD_TO_CART, one paused primary PURCHASE (must never count).
  INSERT INTO google_conversion_actions (action_id, name, category, status, origin, primary_for_goal) VALUES
    ('ci-ga4',    'ci GA4 purchase',     'PURCHASE',    'ENABLED', 'CI_TEST', true),
    ('ci-pys',    'ci PYS purchase',     'PURCHASE',    'ENABLED', 'CI_TEST', false),
    ('ci-atc',    'ci add to cart',      'ADD_TO_CART', 'ENABLED', 'CI_TEST', false),
    ('ci-paused', 'ci paused purchase',  'PURCHASE',    'PAUSED',  'CI_TEST', true);

  -- ci-std: account goals, PURCHASE biddable → only the primary GA4 counts.
  INSERT INTO google_campaign_conversion_goals (campaign_id, category, origin, biddable) VALUES
    ('ci-std', 'PURCHASE', 'CI_TEST', true), ('ci-std', 'ADD_TO_CART', 'CI_TEST', true);
  INSERT INTO google_campaign_goal_config (campaign_id, goal_config_level) VALUES ('ci-std', 'CUSTOMER');

  -- ci-off: PURCHASE goal not biddable → nothing counts.
  INSERT INTO google_campaign_conversion_goals (campaign_id, category, origin, biddable) VALUES
    ('ci-off', 'PURCHASE', 'CI_TEST', false);

  -- ci-custom: custom goal with BOTH purchases → double count, secondary
  -- PYS included because custom goals ignore primary_for_goal.
  INSERT INTO google_custom_conversion_goals (goal_id, name, status, conversion_action_ids) VALUES
    ('ci-g1', 'ci both purchases', 'ENABLED', ARRAY['ci-ga4', 'ci-pys', 'ci-paused']),
    ('ci-g2', 'ci removed goal',   'REMOVED', ARRAY['ci-ga4', 'ci-pys']);
  INSERT INTO google_campaign_conversion_goals (campaign_id, category, origin, biddable) VALUES
    ('ci-custom', 'ADD_TO_CART', 'CI_TEST', true);   -- ignored: the custom goal wins
  INSERT INTO google_campaign_goal_config (campaign_id, goal_config_level, custom_conversion_goal_id) VALUES
    ('ci-custom', 'CAMPAIGN', 'ci-g1');

  -- ci-removed-goal: points at a REMOVED custom goal → falls back to goals.
  INSERT INTO google_campaign_conversion_goals (campaign_id, category, origin, biddable) VALUES
    ('ci-removed-goal', 'PURCHASE', 'CI_TEST', true);
  INSERT INTO google_campaign_goal_config (campaign_id, goal_config_level, custom_conversion_goal_id) VALUES
    ('ci-removed-goal', 'CAMPAIGN', 'ci-g2');

  -- ci-fallback: no campaign goals synced → uses account goals.
  INSERT INTO google_customer_conversion_goals (category, origin, biddable) VALUES ('PURCHASE', 'CI_TEST', true);
  INSERT INTO google_campaign_goal_config (campaign_id, goal_config_level) VALUES ('ci-fallback', 'CUSTOMER');

  SELECT array_agg(action_id ORDER BY action_id) INTO names FROM google_campaign_counted_conversions WHERE campaign_id = 'ci-std';
  r := r || jsonb_build_object('standard_counts_primary_only', CASE WHEN names = ARRAY['ci-ga4'] THEN 'pass' ELSE 'FAIL ' || coalesce(names::text, 'none') END);

  SELECT count(*) INTO n FROM google_campaign_counted_conversions WHERE campaign_id = 'ci-off';
  r := r || jsonb_build_object('non_biddable_counts_nothing', CASE WHEN n = 0 THEN 'pass' ELSE 'FAIL ' || n END);

  SELECT array_agg(action_id ORDER BY action_id) INTO names FROM google_campaign_counted_conversions WHERE campaign_id = 'ci-custom';
  r := r || jsonb_build_object('custom_goal_counts_its_enabled_actions', CASE WHEN names = ARRAY['ci-ga4', 'ci-pys'] THEN 'pass' ELSE 'FAIL ' || coalesce(names::text, 'none') END);

  SELECT array_agg(action_id ORDER BY action_id) INTO names FROM google_campaign_counted_conversions WHERE campaign_id = 'ci-removed-goal';
  r := r || jsonb_build_object('removed_custom_goal_falls_back', CASE WHEN names = ARRAY['ci-ga4'] THEN 'pass' ELSE 'FAIL ' || coalesce(names::text, 'none') END);

  SELECT array_agg(action_id ORDER BY action_id) INTO names FROM google_campaign_counted_conversions
    WHERE campaign_id = 'ci-fallback' AND action_id LIKE 'ci-%';
  r := r || jsonb_build_object('no_campaign_goals_uses_account_goals', CASE WHEN names = ARRAY['ci-ga4'] THEN 'pass' ELSE 'FAIL ' || coalesce(names::text, 'none') END);

  SELECT array_agg(campaign_id ORDER BY campaign_id) INTO names FROM google_purchase_double_count WHERE campaign_id LIKE 'ci-%';
  r := r || jsonb_build_object('double_count_flags_only_custom', CASE WHEN names = ARRAY['ci-custom'] THEN 'pass' ELSE 'FAIL ' || coalesce(names::text, 'none') END);

  SELECT purchase_actions INTO n FROM google_purchase_double_count WHERE campaign_id = 'ci-custom';
  r := r || jsonb_build_object('double_count_counts_two', CASE WHEN n = 2 THEN 'pass' ELSE 'FAIL ' || coalesce(n::text, 'none') END);

  RAISE EXCEPTION 'google_conversion_goals_check (rolled back): %', r;
END
$t$;
