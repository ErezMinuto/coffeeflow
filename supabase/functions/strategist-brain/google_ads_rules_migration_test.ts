// Applies the google_ads_rules migration (twice) on a real Postgres (PGlite):
// the row is added with the owner's facts, existing rows are untouched, and a
// re-run keeps whatever the row holds by then.
//   deno run -A --node-modules-dir=none supabase/functions/strategist-brain/google_ads_rules_migration_test.ts
import { PGlite } from 'npm:@electric-sql/pglite@0.2.17'

let failures = 0
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail && !ok ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}
const mig = Deno.readTextFileSync(new URL('../../migrations/20261202120000_ops_profile_google_ads_rules.sql', import.meta.url))
const db = new PGlite()
await db.exec(`create table public.ops_profile (key text primary key, value jsonb not null, description text, updated_at timestamptz default now() not null);
  insert into public.ops_profile (key, value) values ('retail_bag_grams', '330'::jsonb);`)

let ok1 = true, ok2 = true
try { await db.exec(mig) } catch (e) { ok1 = false; console.error(e) }
check('migration applies', ok1)
// deno-lint-ignore no-explicit-any
const row = (await db.query<{ value: any; description: string }>(`select value, description from public.ops_profile where key = 'google_ads_rules'`)).rows[0]
const v = row?.value
check('row added', !!v)
const brands: string[] = v?.never_negative?.equipment_brands?.examples ?? []
for (const b of ['ECM', 'Rocket', 'Eureka', 'Wendougee', 'Profitec', 'פרופיטק', 'Comandante', 'קומנדנטה', 'Bialetti', 'ביאלטי', 'moka', 'מקינטה']) check(`equipment brand listed: ${b}`, brands.includes(b))
const ex = (v?.deliberate_exclusions ?? []).map((e: { term: string; campaign_id: string }) => `${e.term}@${e.campaign_id}`)
check('ascaso + moccamaster are the deliberate exclusions on 1647620635', JSON.stringify(ex) === JSON.stringify(['ascaso@1647620635', 'moccamaster@1647620635']), JSON.stringify(ex))
check('city searches kept', (v?.never_negative?.city_and_local?.examples ?? []).includes('אשקלון'))
check('own brand never negative', ['minuto', 'מינוטו', 'בית קפה מינוטו'].every(b => (v?.never_negative?.own_brand?.examples ?? []).includes(b)))
check('roasted beans only', /roasted beans only/.test(v?.beans ?? ''))
check('description present', (row?.description ?? '').length > 20)
check('existing row untouched', (await db.query<{ value: number }>(`select value from public.ops_profile where key = 'retail_bag_grams'`)).rows[0]?.value === 330)

await db.exec(`update public.ops_profile set value = '{"edited": true}'::jsonb where key = 'google_ads_rules'`)
try { await db.exec(mig) } catch (e) { ok2 = false; console.error(e) }
check('migration re-runs cleanly', ok2)
check('a re-run keeps the current value', (await db.query<{ value: { edited?: boolean } }>(`select value from public.ops_profile where key = 'google_ads_rules'`)).rows[0]?.value?.edited === true)

if (failures) { console.error(`${failures} failure(s)`); Deno.exit(1) }
console.log('all ok')
