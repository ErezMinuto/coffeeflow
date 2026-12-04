/**
 * Performance Max search-term data for google-sync.
 *
 * search_term_view (the existing search_terms block) only covers Search
 * campaigns, so PMax spend on queries was invisible: google_search_terms has
 * no rows for a PMax campaign. Two GAQL resources fill the gap:
 *
 *   campaign_search_term_view     one row per search term (text) per day, with
 *                                 cost. Includes PMax as long as no
 *                                 keyword-related segment is selected (Google:
 *                                 "If keyword-related segments are used,
 *                                 Performance Max data will be excluded").
 *   campaign_search_term_insight  search categories (Google's grouping of
 *                                 similar queries) over a date range. No cost
 *                                 metric. Queried one campaign at a time.
 *
 * Both land in public.google_pmax_search_insights (source = 'search_term' or
 * 'category'), never in google_search_terms, so readers of that table do not
 * double-count.
 *
 * Switch: ops_profile 'google_pmax_search_sync'
 *   { enabled, dry_run, days, campaign_ids }
 * A missing row means disabled. dry_run:true fetches and reports counts and a
 * sample in sync_log.stats without writing.
 */

import { metric } from './keyword_agg.ts'

export const PMAX_TABLE = 'google_pmax_search_insights'
export const PMAX_CONFIG_KEY = 'google_pmax_search_sync'

export interface PmaxConfig {
  enabled: boolean
  dryRun: boolean
  days: number
  campaignIds: string[] // empty = every non-removed PMax campaign
}

export interface PmaxRow {
  source: 'search_term' | 'category'
  campaign_id: string
  period_start: string
  period_end: string
  category_id: string
  category_label: string
  search_term: string
  impressions: number
  clicks: number
  cost_micros: number | null
  conversions: number
  conversion_value: number
}

const ID_RE = /^\d{1,20}$/

/** Read the ops_profile value. Anything unreadable falls back to safe values:
 *  disabled, or dry-run when enabled without an explicit dry_run:false. */
export function parsePmaxConfig(value: unknown): PmaxConfig {
  const v = (value && typeof value === 'object') ? value as Record<string, unknown> : {}
  const days = Math.min(90, Math.max(1, Math.floor(Number(v.days ?? 30)) || 30))
  const campaignIds = Array.isArray(v.campaign_ids)
    ? v.campaign_ids.map((x) => String(x).replace(/-/g, '').trim()).filter((x) => ID_RE.test(x))
    : []
  return {
    enabled: v.enabled === true,
    dryRun: v.dry_run !== false,
    days,
    campaignIds: [...new Set(campaignIds)],
  }
}

function assertIds(ids: string[]) {
  for (const id of ids) if (!ID_RE.test(id)) throw new Error(`invalid campaign id '${id}'`)
}

function assertDate(d: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`invalid date '${d}'`)
}

export const PMAX_CAMPAIGNS_QUERY = `
  SELECT campaign.id
  FROM campaign
  WHERE campaign.advertising_channel_type = 'PERFORMANCE_MAX'
    AND campaign.status != 'REMOVED'
`

/** Search-term rows (text + cost) for the given PMax campaigns, per day.
 *  No keyword segments: selecting one would drop the PMax rows. */
export function termViewQuery(campaignIds: string[], start: string, end: string): string {
  assertIds(campaignIds); assertDate(start); assertDate(end)
  if (!campaignIds.length) throw new Error('no campaign ids')
  return `
    SELECT
      campaign.id,
      campaign_search_term_view.search_term,
      metrics.impressions, metrics.clicks, metrics.cost_micros,
      metrics.conversions, metrics.conversions_value,
      segments.date
    FROM campaign_search_term_view
    WHERE campaign.id IN (${campaignIds.join(', ')})
      AND segments.date BETWEEN '${start}' AND '${end}'
      AND metrics.impressions > 0
    ORDER BY metrics.cost_micros DESC
    LIMIT 5000
  `
}

/** Search categories for ONE campaign over the window (no cost metric). */
export function insightQuery(campaignId: string, start: string, end: string): string {
  assertIds([campaignId]); assertDate(start); assertDate(end)
  return `
    SELECT
      campaign_search_term_insight.id,
      campaign_search_term_insight.category_label,
      metrics.impressions, metrics.clicks,
      metrics.conversions, metrics.conversions_value
    FROM campaign_search_term_insight
    WHERE campaign_search_term_insight.campaign_id = ${campaignId}
      AND segments.date BETWEEN '${start}' AND '${end}'
  `
}

export function termViewRow(r: any): PmaxRow | null {
  const term = String(r?.campaignSearchTermView?.searchTerm ?? '').trim()
  const campaignId = String(r?.campaign?.id ?? '')
  const date = String(r?.segments?.date ?? '')
  if (!term || !campaignId || !date) return null
  const m = r.metrics ?? {}
  return {
    source: 'search_term',
    campaign_id: campaignId,
    period_start: date,
    period_end: date,
    category_id: '',
    category_label: '',
    search_term: term,
    impressions: metric(m.impressions),
    clicks: metric(m.clicks),
    cost_micros: Math.round(metric(m.costMicros)),
    conversions: metric(m.conversions),
    conversion_value: metric(m.conversionsValue),
  }
}

export function insightRow(r: any, campaignId: string, start: string, end: string): PmaxRow | null {
  const ins = r?.campaignSearchTermInsight
  if (!ins) return null
  const m = r.metrics ?? {}
  return {
    source: 'category',
    campaign_id: campaignId,
    period_start: start,
    period_end: end,
    category_id: ins.id != null ? String(ins.id) : '',
    // '' is Google's catch-all category; keep it so the totals add up.
    category_label: String(ins.categoryLabel ?? ''),
    search_term: '',
    impressions: metric(m.impressions),
    clicks: metric(m.clicks),
    cost_micros: null,
    conversions: metric(m.conversions),
    conversion_value: metric(m.conversionsValue),
  }
}

/** Collapse rows sharing the primary key (the API can return the same term
 *  twice, e.g. differing only in case/whitespace after trim). A batched
 *  upsert with duplicate keys fails outright in Postgres. */
export function dedupeRows(rows: PmaxRow[]): PmaxRow[] {
  const map = new Map<string, PmaxRow>()
  for (const r of rows) {
    const k = [r.source, r.campaign_id, r.period_start, r.period_end, r.category_id, r.search_term].join('\u0001')
    const prev = map.get(k)
    if (!prev) { map.set(k, { ...r }); continue }
    prev.impressions += r.impressions
    prev.clicks += r.clicks
    prev.cost_micros = prev.cost_micros == null && r.cost_micros == null ? null : (prev.cost_micros ?? 0) + (r.cost_micros ?? 0)
    prev.conversions += r.conversions
    prev.conversion_value += r.conversion_value
  }
  return [...map.values()]
}

export interface PmaxDeps {
  gaql: (query: string, label: string) => Promise<any[]>
  upsert: (rows: (PmaxRow & { synced_at: string })[]) => Promise<void>
  warn: (event: string, message: string, data: Record<string, unknown>, err?: unknown) => void
}

export interface PmaxResult {
  status: 'disabled' | 'dry_run' | 'ok' | 'no_campaigns'
  campaigns: string[]
  term_rows: number
  category_rows: number
  written: number
  errors: string[]
  sample?: { campaign_id: string; search_term: string; cost: number; conversions: number }[]
}

/** Fetch PMax term + category rows; write them unless dry-run. Each part fails
 *  on its own: a broken insight query never loses the term rows. */
export async function syncPmaxSearch(
  cfg: PmaxConfig, start: string, end: string, deps: PmaxDeps,
): Promise<PmaxResult> {
  const res: PmaxResult = { status: 'disabled', campaigns: [], term_rows: 0, category_rows: 0, written: 0, errors: [] }
  if (!cfg.enabled) return res

  let campaigns = cfg.campaignIds
  if (!campaigns.length) {
    const rows = await deps.gaql(PMAX_CAMPAIGNS_QUERY, 'pmax_campaigns')
    campaigns = [...new Set(rows.map((r) => String(r?.campaign?.id ?? '')).filter((x) => ID_RE.test(x)))]
  }
  res.campaigns = campaigns
  if (!campaigns.length) { res.status = 'no_campaigns'; return res }

  let terms: PmaxRow[] = []
  try {
    const rows = await deps.gaql(termViewQuery(campaigns, start, end), 'pmax_search_terms')
    terms = dedupeRows(rows.map(termViewRow).filter((r): r is PmaxRow => r !== null))
  } catch (e: any) {
    deps.warn('block.pmax_terms.fail', 'PMax search-term view failed', { block: 'pmax_terms' }, e)
    res.errors.push(`pmax_terms: ${e?.message ?? e}`)
  }

  const categories: PmaxRow[] = []
  for (const id of campaigns) {
    try {
      const rows = await deps.gaql(insightQuery(id, start, end), `pmax_insight_${id}`)
      categories.push(...rows.map((r) => insightRow(r, id, start, end)).filter((r): r is PmaxRow => r !== null))
    } catch (e: any) {
      deps.warn('block.pmax_categories.fail', `PMax search-term insight failed for ${id}`, { block: 'pmax_categories', campaign_id: id }, e)
      res.errors.push(`pmax_categories ${id}: ${e?.message ?? e}`)
    }
  }
  const cats = dedupeRows(categories)

  res.term_rows = terms.length
  res.category_rows = cats.length
  res.sample = [...terms].sort((a, b) => (b.cost_micros ?? 0) - (a.cost_micros ?? 0)).slice(0, 10)
    .map((t) => ({ campaign_id: t.campaign_id, search_term: t.search_term, cost: (t.cost_micros ?? 0) / 1_000_000, conversions: t.conversions }))

  if (cfg.dryRun) { res.status = 'dry_run'; return res }

  const now = new Date().toISOString()
  const all = [...terms, ...cats].map((r) => ({ ...r, synced_at: now }))
  for (let i = 0; i < all.length; i += 500) {
    await deps.upsert(all.slice(i, i + 500))
    res.written += Math.min(500, all.length - i)
  }
  res.status = 'ok'
  return res
}
