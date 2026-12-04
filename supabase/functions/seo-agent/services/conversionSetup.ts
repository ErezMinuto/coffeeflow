// Google Ads conversion setup, for the strategist's business snapshot: which
// purchase action each live campaign counts, where purchases are double
// counted, and how fresh the data is.
//
// Read-only, from the tables/views google-sync fills in mode=settings
// (migration 20261202130000_google_conversion_goals). On 2026-12-04 the two
// enabled campaigns counted DIFFERENT purchase actions (Brand: PixelYourSite,
// PMax: GA4), each through a custom goal. Google "purchases" in
// active_paid_campaigns are whatever action that campaign counts, so a campaign
// counting two purchase actions reports every sale twice. Which action stays
// primary is the owner's decision in Google Ads: the strategist may recommend
// it, never claim it.

// deno-lint-ignore no-explicit-any
type Db = { from(table: string): any }

export interface ConversionSetup {
  synced_at:     string | null
  stale:         boolean          // older than STALE_AFTER_HOURS, or never synced
  purchase_double_count: Array<{ campaign: string; status: string | null; purchase_actions: number; actions: string[] }>
  purchase_actions_by_enabled_campaign: Array<{ campaign: string; actions: Array<{ name: string; via: 'custom_goal' | 'goal' }> }>
  enabled_actions: Array<{ name: string; category: string | null; primary: boolean; origin: string | null }>
  categories_tracked_twice: string[]
  note: string
}

export const STALE_AFTER_HOURS = 48

interface ActionRow { name: string | null; category: string | null; status: string | null; origin: string | null; primary_for_goal: boolean | null; synced_at: string | null }
interface DoubleRow { campaign_id: string; campaign_name: string | null; campaign_status: string | null; purchase_actions: number; action_names: string[] | null }
interface CountedRow { campaign_id: string; campaign_name: string | null; campaign_status: string | null; action_name: string | null; category: string | null; counted_via: string | null }

const NOTE =
  'Which conversion actions Google counts. purchase_double_count non-empty = those campaigns report each sale more ' +
  'than once: their Google purchases/value/ROAS in active_paid_campaigns are inflated, so judge them on sales data ' +
  'instead and say so. Campaigns counting different purchase actions (PixelYourSite vs GA4) are not comparable on ' +
  'Google-reported purchases. Choosing the primary purchase action is the owner\'s decision in Google Ads: you may ' +
  'recommend it (as an emit_signal / brief note), never claim it was changed. stale = do not rely on it without saying so.'

/** Pure: shape the three reads into the snapshot sense. Deterministically ordered. */
export function shapeConversionSetup(actions: ActionRow[], doubles: DoubleRow[], counted: CountedRow[], now: Date): ConversionSetup {
  const syncedAt = actions.map((a) => a.synced_at).filter((s): s is string => !!s).sort().pop() ?? null
  const stale = !syncedAt || (now.getTime() - new Date(syncedAt).getTime()) / 3_600_000 > STALE_AFTER_HOURS
  const label = (name: string | null, id: string) => name ?? `campaign ${id}`

  const enabled = actions.filter((a) => a.status === 'ENABLED')
    .map((a) => ({ name: a.name ?? '?', category: a.category, primary: a.primary_for_goal === true, origin: a.origin }))
    .sort((a, b) => `${a.category}|${a.name}`.localeCompare(`${b.category}|${b.name}`))

  const perCategory = new Map<string, number>()
  for (const a of enabled) perCategory.set(a.category ?? '?', (perCategory.get(a.category ?? '?') ?? 0) + 1)

  const byCampaign = new Map<string, { campaign: string; actions: Map<string, 'custom_goal' | 'goal'> }>()
  for (const c of counted) {
    if (c.category !== 'PURCHASE' || c.campaign_status !== 'ENABLED') continue
    const e = byCampaign.get(c.campaign_id) ?? { campaign: label(c.campaign_name, c.campaign_id), actions: new Map() }
    e.actions.set(c.action_name ?? '?', c.counted_via?.startsWith('custom goal') ? 'custom_goal' : 'goal')
    byCampaign.set(c.campaign_id, e)
  }

  return {
    synced_at: syncedAt,
    stale,
    purchase_double_count: doubles
      .map((d) => ({ campaign: label(d.campaign_name, d.campaign_id), status: d.campaign_status, purchase_actions: Number(d.purchase_actions) || 0, actions: [...(d.action_names ?? [])].sort() }))
      .sort((a, b) => a.campaign.localeCompare(b.campaign)),
    purchase_actions_by_enabled_campaign: [...byCampaign.values()]
      .map((e) => ({ campaign: e.campaign, actions: [...e.actions.entries()].map(([name, via]) => ({ name, via })).sort((a, b) => a.name.localeCompare(b.name)) }))
      .sort((a, b) => a.campaign.localeCompare(b.campaign)),
    enabled_actions: enabled,
    categories_tracked_twice: [...perCategory.entries()].filter(([, n]) => n > 1).map(([c]) => c).sort(),
    note: NOTE,
  }
}

/** Throws on any failed read, so the snapshot shows this sense as `{ error }`
 *  instead of a misleading "no double counting". */
export async function fetchConversionSetup(supabase: Db, now = new Date()): Promise<ConversionSetup> {
  const [a, d, c] = await Promise.all([
    supabase.from('google_conversion_actions').select('name, category, status, origin, primary_for_goal, synced_at').limit(500),
    supabase.from('google_purchase_double_count').select('campaign_id, campaign_name, campaign_status, purchase_actions, action_names').limit(100),
    supabase.from('google_campaign_counted_conversions').select('campaign_id, campaign_name, campaign_status, action_name, category, counted_via').eq('category', 'PURCHASE').limit(1000),
  ])
  for (const [label, res] of [['google_conversion_actions', a], ['google_purchase_double_count', d], ['google_campaign_counted_conversions', c]] as const) {
    if (res.error) throw new Error(`${label}: ${res.error.message}`)
  }
  return shapeConversionSetup(a.data ?? [], d.data ?? [], c.data ?? [], now)
}
