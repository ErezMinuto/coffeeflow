// deno run -A supabase/functions/google-sync/pmax_terms_test.ts
import {
  dedupeRows, insightQuery, insightRow, parsePmaxConfig, syncPmaxSearch, termViewQuery, termViewRow,
  PMAX_CAMPAIGNS_QUERY, type PmaxRow,
} from './pmax_terms.ts'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`)
  if (!ok) failures++
}
function throws(fn: () => unknown): boolean { try { fn(); return false } catch { return true } }

// ── config ──────────────────────────────────────────────────────────────────
const off = parsePmaxConfig(undefined)
check('missing config → disabled', off.enabled === false)
check('missing config → dry-run', off.dryRun === true)
check('enabled without dry_run → still dry-run', parsePmaxConfig({ enabled: true }).dryRun === true)
check('dry_run:false writes', parsePmaxConfig({ enabled: true, dry_run: false }).dryRun === false)
check('enabled must be literally true', parsePmaxConfig({ enabled: 'yes' }).enabled === false)
check('days clamped to 90', parsePmaxConfig({ days: 500 }).days === 90)
check('days clamped to 1', parsePmaxConfig({ days: -3 }).days === 1)
check('bad days → 30', parsePmaxConfig({ days: 'x' }).days === 30)
const ids = parsePmaxConfig({ campaign_ids: ['227-0338-5065', 22703385065, "1 OR 1=1", ''] }).campaignIds
check('campaign ids normalised, deduped, junk dropped', JSON.stringify(ids) === '["22703385065"]', JSON.stringify(ids))

// ── queries ─────────────────────────────────────────────────────────────────
const tq = termViewQuery(['22703385065'], '2026-11-02', '2026-12-02')
check('term query reads campaign_search_term_view', tq.includes('FROM campaign_search_term_view'))
check('term query selects cost', tq.includes('metrics.cost_micros'))
check('term query has no keyword segment (would drop PMax rows)', !/segments\.keyword|search_term_match/.test(tq))
check('term query filters campaigns', tq.includes('campaign.id IN (22703385065)'))
const iq = insightQuery('22703385065', '2026-11-02', '2026-12-02')
check('insight query filters one campaign', iq.includes('campaign_search_term_insight.campaign_id = 22703385065'))
check('insight query has no cost metric (not supported)', !iq.includes('cost_micros'))
check('PMax campaign list filters channel type', PMAX_CAMPAIGNS_QUERY.includes("'PERFORMANCE_MAX'"))
check('injection in id refused', throws(() => insightQuery('1 OR 1=1', '2026-11-02', '2026-12-02')))
check('bad date refused', throws(() => termViewQuery(['1'], "2026-11-02' OR '", '2026-12-02')))
check('empty campaign list refused', throws(() => termViewQuery([], '2026-11-02', '2026-12-02')))

// ── row mapping (metrics arrive as strings) ─────────────────────────────────
const t = termViewRow({
  campaign: { id: '22703385065' },
  campaignSearchTermView: { searchTerm: ' מינוטו ' },
  segments: { date: '2026-11-30' },
  metrics: { impressions: '40', clicks: '7', costMicros: '12500000', conversions: 2.5, conversionsValue: '900' },
})!
check('term row source', t.source === 'search_term')
check('term trimmed', t.search_term === 'מינוטו')
check('term row is one day', t.period_start === '2026-11-30' && t.period_end === '2026-11-30')
check('string metrics parsed', t.impressions === 40 && t.clicks === 7 && t.cost_micros === 12_500_000 && t.conversion_value === 900)
check('row without term skipped', termViewRow({ campaign: { id: '1' }, segments: { date: '2026-11-30' } }) === null)

const c = insightRow({ campaignSearchTermInsight: { id: '123', categoryLabel: 'minuto coffee' }, metrics: { impressions: '100', conversions: '5.57' } },
  '22703385065', '2026-11-02', '2026-12-02')!
check('category row source', c.source === 'category')
check('category has no cost', c.cost_micros === null)
check('category conversions parsed', c.conversions === 5.57)
check('category window kept', c.period_start === '2026-11-02' && c.period_end === '2026-12-02')
const catchAll = insightRow({ campaignSearchTermInsight: { id: '0' }, metrics: {} }, '1', '2026-11-02', '2026-12-02')!
check('catch-all category kept with empty label', catchAll.category_label === '' && catchAll.category_id === '0')

// ── dedupe ──────────────────────────────────────────────────────────────────
const d = dedupeRows([t, { ...t }, c])
check('duplicate keys merged', d.length === 2)
check('merged metrics summed', d[0].clicks === 14 && d[0].cost_micros === 25_000_000)
check('category cost stays null after merge', dedupeRows([c, { ...c }])[0].cost_micros === null)

// ── orchestration ───────────────────────────────────────────────────────────
function fakeDeps(opts: { failTerms?: boolean; failInsight?: boolean } = {}) {
  const queries: string[] = []
  const written: PmaxRow[] = []
  const warnings: string[] = []
  return {
    queries, written, warnings,
    deps: {
      gaql: async (q: string, label: string) => {
        queries.push(label)
        if (label === 'pmax_campaigns') return [{ campaign: { id: '22703385065' } }]
        if (label === 'pmax_search_terms') {
          if (opts.failTerms) throw new Error('boom')
          return [
            { campaign: { id: '22703385065' }, campaignSearchTermView: { searchTerm: 'מינוטו' }, segments: { date: '2026-11-30' }, metrics: { costMicros: '1000000', conversions: 1 } },
            { campaign: { id: '22703385065' }, campaignSearchTermView: { searchTerm: 'מינוטו קפה' }, segments: { date: '2026-11-30' }, metrics: { costMicros: '3000000' } },
          ]
        }
        if (opts.failInsight) throw new Error('insight boom')
        return [{ campaignSearchTermInsight: { id: '9', categoryLabel: 'minuto' }, metrics: { conversions: '8.52' } }]
      },
      upsert: async (rows: PmaxRow[]) => { written.push(...rows) },
      warn: (event: string) => { warnings.push(event) },
    },
  }
}

const disabled = fakeDeps()
const r0 = await syncPmaxSearch(parsePmaxConfig(undefined), '2026-11-02', '2026-12-02', disabled.deps)
check('disabled makes no API call', r0.status === 'disabled' && disabled.queries.length === 0)

const dry = fakeDeps()
const r1 = await syncPmaxSearch(parsePmaxConfig({ enabled: true }), '2026-11-02', '2026-12-02', dry.deps)
check('dry-run writes nothing', r1.status === 'dry_run' && dry.written.length === 0 && r1.written === 0)
check('dry-run still counts', r1.term_rows === 2 && r1.category_rows === 1)
check('dry-run sample sorted by cost', r1.sample?.[0].search_term === 'מינוטו קפה' && r1.sample?.[0].cost === 3)
check('campaigns discovered', JSON.stringify(r1.campaigns) === '["22703385065"]')

const live = fakeDeps()
const r2 = await syncPmaxSearch(parsePmaxConfig({ enabled: true, dry_run: false }), '2026-11-02', '2026-12-02', live.deps)
check('live writes terms + categories', r2.status === 'ok' && live.written.length === 3 && r2.written === 3)

const pinned = fakeDeps()
await syncPmaxSearch(parsePmaxConfig({ enabled: true, campaign_ids: ['22703385065'] }), '2026-11-02', '2026-12-02', pinned.deps)
check('pinned campaign ids skip discovery', !pinned.queries.includes('pmax_campaigns'))

const partial = fakeDeps({ failTerms: true })
const r3 = await syncPmaxSearch(parsePmaxConfig({ enabled: true, dry_run: false }), '2026-11-02', '2026-12-02', partial.deps)
check('term failure keeps categories', r3.category_rows === 1 && partial.written.length === 1)
check('term failure reported', r3.errors.length === 1 && partial.warnings.includes('block.pmax_terms.fail'))

const partial2 = fakeDeps({ failInsight: true })
const r4 = await syncPmaxSearch(parsePmaxConfig({ enabled: true, dry_run: false }), '2026-11-02', '2026-12-02', partial2.deps)
check('insight failure keeps terms', r4.term_rows === 2 && partial2.written.length === 2)
check('insight failure reported', r4.errors[0]?.startsWith('pmax_categories 22703385065') && partial2.warnings.includes('block.pmax_categories.fail'))

const none = fakeDeps()
none.deps.gaql = async () => []
const r5 = await syncPmaxSearch(parsePmaxConfig({ enabled: true }), '2026-11-02', '2026-12-02', none.deps)
check('no PMax campaigns → no_campaigns', r5.status === 'no_campaigns')

if (failures) { console.error(`\n${failures} failure(s)`); Deno.exit(1) }
console.log('\nall pmax_terms checks passed')
