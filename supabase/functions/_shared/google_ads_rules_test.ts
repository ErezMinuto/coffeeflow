// formatGoogleAdsRules / loadGoogleAdsRules: renders the row the migration
// actually inserts (applied on PGlite), and falls back safely on a missing,
// malformed or unreadable row.
//   deno test -A --node-modules-dir=none supabase/functions/_shared/google_ads_rules_test.ts
import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { PGlite } from 'npm:@electric-sql/pglite@0.2.17'
import { formatGoogleAdsRules, loadGoogleAdsRules } from './google_ads_rules.ts'

async function migratedValue(): Promise<unknown> {
  const db = new PGlite()
  await db.exec(`create table public.ops_profile (key text primary key, value jsonb not null, description text, updated_at timestamptz default now() not null);`)
  await db.exec(Deno.readTextFileSync(new URL('../../migrations/20261202120000_ops_profile_google_ads_rules.sql', import.meta.url)))
  const r = await db.query<{ value: unknown }>(`select value from public.ops_profile where key = 'google_ads_rules'`)
  return r.rows[0].value
}

Deno.test('renders every owner fact from the migrated row', async () => {
  const out = formatGoogleAdsRules(await migratedValue())
  for (const t of ['ECM', 'Rocket', 'Eureka', 'Wendougee', 'Profitec', 'פרופיטק', 'Comandante', 'קומנדנטה', 'Bialetti', 'ביאלטי', 'moka', 'מקינטה',
    'אשקלון', 'ראשון לציון', 'near me', 'minuto', 'מינוטו', 'בית קפה מינוטו', 'ascaso', 'moccamaster', '1647620635', 'MM | SRC | Brand', 'roasted beans only']) {
    assertStringIncludes(out, t)
  }
  assertStringIncludes(out, 'NEVER add these as negative keywords')
  assert(!out.includes('missing or unreadable'))
})

Deno.test('missing or malformed value gives the cautious fallback', () => {
  for (const v of [null, undefined, 'x', 42, [], {}, { never_negative: 'nope' }, { deliberate_exclusions: [{}] }]) {
    assertStringIncludes(formatGoogleAdsRules(v), 'missing or unreadable')
  }
})

Deno.test('partial row renders what it has, skips junk entries', () => {
  const out = formatGoogleAdsRules({ never_negative: { brands: { examples: ['ECM', 7, ''] }, junk: 5 }, deliberate_exclusions: ['x', { term: 'ascaso' }] })
  assertStringIncludes(out, '- brands: Examples: ECM.')
  assertStringIncludes(out, '- ascaso')
  assert(!out.includes('junk'))
})

Deno.test('loadGoogleAdsRules never throws', async () => {
  const chain = (result: unknown, throws = false) => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => throws ? Promise.reject(new Error('boom')) : Promise.resolve(result) }) }) }),
  })
  assertStringIncludes(await loadGoogleAdsRules(chain({ data: null, error: null })), 'missing or unreadable')
  assertStringIncludes(await loadGoogleAdsRules(chain({ data: null, error: { message: 'denied' } })), 'missing or unreadable')
  assertStringIncludes(await loadGoogleAdsRules(chain(null, true)), 'missing or unreadable')
  const ok = await loadGoogleAdsRules(chain({ data: { value: await migratedValue() }, error: null }))
  assertStringIncludes(ok, 'ascaso')
  assertEquals(ok.includes('missing'), false)
})

// ── forbiddenNegatives ───────────────────────────────────────────────────────
import { forbiddenNegatives } from './google_ads_rules.ts'

Deno.test('forbiddenNegatives: catches listed brands, cities and own brand; keeps the rest', async () => {
  const v = await migratedValue()
  const negs = [
    'ECM', 'rocket espresso', '"Profitec Pro 600"', '[bialetti]', 'מקינטה', 'במינוטו', 'בית קפה מינוטו רחובות',
    'קפה ירוק', 'free', 'מתכון', 'jobs', 'ascaso', 'Moccamaster', 'near me', 'קפה אשקלון',
    'rocketship', 'ecmo', 'פולי קפה ירוקים', 'מינוטור',
  ]
  const hits = forbiddenNegatives(negs, v).map(h => h.negative)
  assertEquals(hits, ['ECM', 'rocket espresso', '"Profitec Pro 600"', '[bialetti]', 'מקינטה', 'במינוטו', 'בית קפה מינוטו רחובות', 'near me', 'קפה אשקלון'])
})

Deno.test('forbiddenNegatives: reports the example and group it hit', async () => {
  assertEquals(forbiddenNegatives(['near me coffee'], await migratedValue()), [{ negative: 'near me coffee', matches: 'near me', group: 'city_and_local' }])
})

Deno.test('forbiddenNegatives: deliberate exclusions are allowed, missing/malformed rules check nothing', async () => {
  assertEquals(forbiddenNegatives(['ascaso', 'moccamaster'], await migratedValue()), [])
  for (const v of [null, {}, [], 'x', { never_negative: [] }]) assertEquals(forbiddenNegatives(['ECM', 'מינוטו'], v), [])
  assertEquals(forbiddenNegatives('ECM', await migratedValue()), [])
  assertEquals(forbiddenNegatives([7, null, ''], await migratedValue()), [])
})

Deno.test('forbiddenNegatives: a BROAD negative that would block a protected search is caught', async () => {
  const v = await migratedValue()
  const negs = ['בית קפה', 'קפה בית', 'קפה', 'ראשון', 'לציון', 'near', 'קפה ירוק', 'פולי קפה', 'בית', 'מכונת קפה', 'coffee near']
  const hits = forbiddenNegatives(negs, v)
  assertEquals(hits.map(h => h.negative), ['בית קפה', 'קפה בית', 'קפה', 'ראשון', 'לציון', 'near', 'בית'])
  assertEquals(hits[0], { negative: 'בית קפה', matches: 'בית קפה מינוטו', group: 'own_brand' })
  assertEquals(hits.find(h => h.negative === 'לציון')?.matches, 'ראשון לציון')
})
