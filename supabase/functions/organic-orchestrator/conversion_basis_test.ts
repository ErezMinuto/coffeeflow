// deno run supabase/functions/organic-orchestrator/conversion_basis_test.ts
import { formatConversionBasis } from './conversion_basis.ts'
import type { ConversionSetup } from '../seo-agent/services/conversionSetup.ts'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`)
  if (!ok) failures++
}

// The account as synced on 2026-12-04.
const base: ConversionSetup = {
  synced_at: '2026-12-04T07:52:17.904+00:00', stale: false, purchase_double_count: [],
  purchase_actions_by_enabled_campaign: [
    { campaign: 'MM | SRC | Brand', actions: [{ name: 'Purchase (GAds-PyourSite)', via: 'custom_goal' }] },
    { campaign: 'noam_coffee_machine_Marzocco', actions: [{ name: 'minuto - GA4 (web) purchase', via: 'custom_goal' }] },
  ],
  enabled_actions: [], categories_tracked_twice: [], note: '',
}

const today = formatConversionBasis(base)
check('names the sync date', today.includes('synced 2026-12-04') && !today.includes('OUT OF DATE'), today)
check('lists each campaign and its purchase action', today.includes('"MM | SRC | Brand" counts purchases as: Purchase (GAds-PyourSite)')
  && today.includes('"noam_coffee_machine_Marzocco" counts purchases as: minuto - GA4 (web) purchase'), today)
check('different tags → only roughly comparable', today.includes('different purchase tags'), today)
check('no double-count warning when there is none', !today.includes('DOUBLE COUNTED'), today)

const dbl = formatConversionBasis({ ...base, purchase_double_count: [{ campaign: 'MM | SRC | Brand', status: 'ENABLED', purchase_actions: 2, actions: ['a', 'b'] }] })
check('double counting warned with the campaign', dbl.includes('DOUBLE COUNTED in: "MM | SRC | Brand"') && dbl.includes('inflated'), dbl)

const one = formatConversionBasis({ ...base, purchase_actions_by_enabled_campaign: [base.purchase_actions_by_enabled_campaign[1]] })
check('single purchase tag → no comparability caveat', !one.includes('different purchase tags'), one)

check('stale flagged', formatConversionBasis({ ...base, stale: true }).includes('OUT OF DATE'))
check('no campaigns stated', formatConversionBasis({ ...base, purchase_actions_by_enabled_campaign: [] }).includes('no enabled campaign counts a purchase action'))

const err = formatConversionBasis({ error: 'google_purchase_double_count: relation does not exist' })
check('error → unknown, counts unverified (never an all-clear)', err.includes('unknown') && err.includes('unverified') && !err.includes('DOUBLE'), err)

if (failures) { console.error(`${failures} check(s) failed`); Deno.exit(1) }
console.log('all checks passed')
