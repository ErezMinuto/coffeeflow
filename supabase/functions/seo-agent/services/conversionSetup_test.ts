// deno run supabase/functions/seo-agent/services/conversionSetup_test.ts
import { fetchConversionSetup, shapeConversionSetup } from './conversionSetup.ts'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`)
  if (!ok) failures++
}

const NOW = new Date('2026-12-04T09:00:00Z')
const SYNC = '2026-12-04T07:52:17.904Z'
const act = (name: string, category: string, primary: boolean, status = 'ENABLED', synced_at = SYNC) =>
  ({ name, category, status, origin: 'WEBSITE', primary_for_goal: primary, synced_at })

// The account as synced on 2026-12-04.
const actions = [
  act('Purchase (GAds-PyourSite)', 'PURCHASE', false),
  act('minuto - GA4 (web) purchase', 'PURCHASE', true),
  act('Add to cart (www.minuto.co.il/cart)', 'ADD_TO_CART', false),
  act('Add to cart (GAds-PyourSite) 1', 'ADD_TO_CART', false),
  act('old', 'PURCHASE', true, 'REMOVED', '2026-04-23T11:34:01Z'),
]
const counted = [
  { campaign_id: '2', campaign_name: 'noam_coffee_machine_Marzocco', campaign_status: 'ENABLED', action_name: 'minuto - GA4 (web) purchase', category: 'PURCHASE', counted_via: 'custom goal: minuto - GA4 (web) purchase' },
  { campaign_id: '1', campaign_name: 'MM | SRC | Brand', campaign_status: 'ENABLED', action_name: 'Purchase (GAds-PyourSite)', category: 'PURCHASE', counted_via: 'custom goal: Purchase | GAds' },
  { campaign_id: '3', campaign_name: 'Paused', campaign_status: 'PAUSED', action_name: 'x', category: 'PURCHASE', counted_via: 'goal: PURCHASE / WEBSITE' },
]

const s = shapeConversionSetup(actions, [], counted, NOW)
check('synced_at is the newest row', s.synced_at === SYNC, String(s.synced_at))
check('fresh sync is not stale', s.stale === false)
check('no double count', s.purchase_double_count.length === 0)
check('only ENABLED campaigns, sorted', JSON.stringify(s.purchase_actions_by_enabled_campaign.map((c) => c.campaign)) === JSON.stringify(['MM | SRC | Brand', 'noam_coffee_machine_Marzocco']),
  JSON.stringify(s.purchase_actions_by_enabled_campaign))
check('custom goal recorded as the route', s.purchase_actions_by_enabled_campaign[0].actions[0].via === 'custom_goal'
  && s.purchase_actions_by_enabled_campaign[0].actions[0].name === 'Purchase (GAds-PyourSite)')
check('removed actions left out', s.enabled_actions.length === 4 && !s.enabled_actions.some((a) => a.name === 'old'))
check('primary flag kept', s.enabled_actions.find((a) => a.name === 'minuto - GA4 (web) purchase')?.primary === true
  && s.enabled_actions.find((a) => a.name === 'Purchase (GAds-PyourSite)')?.primary === false)
check('categories tracked twice', JSON.stringify(s.categories_tracked_twice) === JSON.stringify(['ADD_TO_CART', 'PURCHASE']), JSON.stringify(s.categories_tracked_twice))
check('note leaves the decision to the owner', s.note.includes("owner's decision"))

const d = shapeConversionSetup(actions, [{ campaign_id: '1', campaign_name: 'MM | SRC | Brand', campaign_status: 'ENABLED', purchase_actions: 2,
  action_names: ['minuto - GA4 (web) purchase', 'Purchase (GAds-PyourSite)'] }], counted, NOW)
check('double count surfaced with sorted action names', d.purchase_double_count.length === 1 && d.purchase_double_count[0].purchase_actions === 2
  && d.purchase_double_count[0].actions[0] === 'Purchase (GAds-PyourSite)', JSON.stringify(d.purchase_double_count))

check('2026-10-10 freeze reads stale', shapeConversionSetup([act('a', 'PURCHASE', true, 'ENABLED', '2026-10-10T20:24:04Z')], [], [], NOW).stale === true)
check('never synced reads stale', shapeConversionSetup([], [], [], NOW).stale === true && shapeConversionSetup([], [], [], NOW).synced_at === null)
check('deterministic (byte-stable snapshot prefix)', JSON.stringify(shapeConversionSetup(actions, [], counted, NOW))
  === JSON.stringify(shapeConversionSetup([...actions].reverse(), [], [...counted].reverse(), NOW)))

// A failed read must throw (snapshot shows { error }), never a false all-clear.
const fake = (failOn: string) => ({ from: (t: string) => {
  const res = t === failOn ? { data: null, error: { message: 'relation does not exist' } } : { data: [], error: null }
  const q: any = { select: () => q, eq: () => q, limit: () => Promise.resolve(res) }
  return q
} })
for (const t of ['google_conversion_actions', 'google_purchase_double_count', 'google_campaign_counted_conversions']) {
  const out = await fetchConversionSetup(fake(t), NOW).then(() => 'no throw', (e) => String(e.message))
  check(`failed read of ${t} throws`, out.includes(t) && out.includes('relation does not exist'), out)
}
check('all reads ok → result', (await fetchConversionSetup(fake('none'), NOW)).stale === true)

if (failures) { console.error(`${failures} check(s) failed`); Deno.exit(1) }
console.log('all checks passed')
