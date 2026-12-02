// Row mappers for google-sync's conversion blocks (settings mode). Pure, so
// conversion_goals_test.ts can check them without the Google Ads API.
//
// Which conversion actions count in a campaign's "Conversions" column:
//   - campaign uses a custom goal (conversion_goal_campaign_config
//     .goal_config_level = CAMPAIGN with custom_conversion_goal set): exactly
//     the actions listed in that custom goal, primary or not;
//   - otherwise: every ENABLED action with primary_for_goal = true whose goal
//     (category + origin) is biddable for that campaign (campaign_conversion_goal).
// The view google_campaign_counted_conversions applies these rules to the
// tables these rows land in; google_purchase_double_count flags campaigns
// where more than one PURCHASE action counts (double-counted purchases).

/** Last path segment of a resource name: customers/1/conversionActions/42 → "42". */
export function idFromResourceName(rn: unknown): string | null {
  if (typeof rn !== 'string' || rn === '') return null
  const id = rn.split('/').pop() ?? ''
  return /^\d+$/.test(id) ? id : null
}

export function conversionActionRow(r: any, syncedAt: string) {
  const ca = r?.conversionAction ?? {}
  const vs = ca.valueSettings ?? {}
  const ams = ca.attributionModelSettings ?? {}
  const valueType = vs.defaultValue != null && vs.alwaysUseDefaultValue
    ? 'DEFAULT'
    : (vs.defaultValue != null ? 'DIFFERENT_VALUES' : 'NO_VALUE')
  if (ca.id == null) return null
  return {
    action_id:              String(ca.id),
    name:                   ca.name ?? null,
    category:               ca.category ?? null,
    type:                   ca.type ?? null,
    status:                 ca.status ?? null,
    origin:                 ca.origin ?? null,
    primary_for_goal:       ca.primaryForGoal ?? null,
    include_in_conversions: ca.includeInConversionsMetric ?? null,
    counting_type:          ca.countingType ?? null,
    attribution_model:      ams.attributionModel ?? null,
    value_type:             valueType,
    synced_at:              syncedAt,
  }
}

export function customerGoalRow(r: any, syncedAt: string) {
  const g = r?.customerConversionGoal ?? {}
  if (!g.category || !g.origin) return null
  return { category: g.category, origin: g.origin, biddable: g.biddable ?? false, synced_at: syncedAt }
}

export function campaignGoalRow(r: any, syncedAt: string) {
  const g = r?.campaignConversionGoal ?? {}
  const campaignId = r?.campaign?.id != null ? String(r.campaign.id) : idFromResourceName(g.campaign)
  if (!campaignId || !g.category || !g.origin) return null
  return { campaign_id: campaignId, category: g.category, origin: g.origin, biddable: g.biddable ?? false, synced_at: syncedAt }
}

export function campaignGoalConfigRow(r: any, syncedAt: string) {
  const c = r?.conversionGoalCampaignConfig ?? {}
  const campaignId = r?.campaign?.id != null ? String(r.campaign.id) : idFromResourceName(c.campaign)
  if (!campaignId) return null
  return {
    campaign_id:              campaignId,
    goal_config_level:        c.goalConfigLevel ?? null,
    custom_conversion_goal_id: idFromResourceName(c.customConversionGoal),
    synced_at:                syncedAt,
  }
}

export function customGoalRow(r: any, syncedAt: string) {
  const g = r?.customConversionGoal ?? {}
  if (g.id == null) return null
  const ids = (Array.isArray(g.conversionActions) ? g.conversionActions : [])
    .map(idFromResourceName).filter((x: string | null): x is string => x !== null)
  return {
    goal_id:               String(g.id),
    name:                  g.name ?? null,
    status:                g.status ?? null,
    conversion_action_ids: ids,
    synced_at:             syncedAt,
  }
}

/** Drop nulls and keep the last row per key, so one upsert never names a key twice. */
export function dedupeRows<T>(rows: (T | null)[], key: (row: T) => string): T[] {
  const byKey = new Map<string, T>()
  for (const row of rows) if (row !== null) byKey.set(key(row), row)
  return [...byKey.values()]
}
