// deno run supabase/functions/google-search-sync/category_report_test.ts
import { matchText, phraseKey, htmlToText } from './phrase_match.ts'
import { buildRows, categoryFields, categoryReport, urlKey, type CategoryContent, type GscRow } from './category_report.ts'
import { fetchKeywordVolumes, historicalVolumes, keywordIdeas, plannerKeywords } from './keyword_planner.ts'

let failures = 0
function check(name: string, ok: boolean, detail: unknown = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : ` — ${JSON.stringify(detail)}`}`)
  if (!ok) failures++
}

// ── matching
check('together', matchText('מבחר פולי קפה טריים', 'פולי קפה') === 'exact')
check('prefix letter on the page word', matchText('בחירת הפולים וקפה, לפולי קפה', 'פולי קפה') === 'exact')
check('apart', matchText('קפה טוב מתחיל מאיזה פולי ערביקה', 'פולי קפה') === 'words')
check('missing', matchText('מטחנות קפה', 'פולי קפה') === 'missing')
check('a phrase does not run across sentences', matchText('בחרנו פולי. קפה טוב', 'פולי קפה') === 'words')
check('a phrase does not run across blocks', matchText(htmlToText('<p>פולי</p><p>קפה</p>'), 'פולי קפה') === 'words')
check('inline tags do not split a phrase', matchText(htmlToText('<b>פולי</b> <a href="#">קפה</a>'), 'פולי קפה') === 'exact')
check('dash equals space', matchText('פולי קפה חד-זני', 'חד זני') === 'exact')
check('geresh and quotes ignored', matchText("צ'ילה 1 ק״ג", 'צילה 1 קג') === 'exact')
check('singular is not plural', matchText('פול קפה', 'פולי קפה') === 'missing')
check('a longer word is not the word', matchText('קפהלנד', 'קפה') === 'missing')
check('three letters are not a prefix', matchText('ושהקפה', 'קפה') === 'missing')
check('short words get no prefix rule', matchText('שלב', 'לב') === 'missing')
check('entities', matchText(htmlToText('Coffee&nbsp;Beans &#8211; Minuto'), 'coffee beans minuto') === 'exact')
check('comments and scripts are not text', matchText(htmlToText('<!-- פולי קפה --><script>פולי קפה</script>'), 'פולי קפה') === 'missing')
check('empty phrase', matchText('קפה', ' ? ') === 'missing')
check('phrase key', phraseKey('  Coffee-Beans? ') === 'coffee beans')

// ── reading a category page
const html = `<title>פולי קפה | מינוטו</title><meta content="תיאור &quot;טוב&quot;" name="description"/><nav>מטחנות</nav><h1 class="x">פולי <b>קפה</b></h1>
<div class="term-description"><p>מבוא קצר</p></div><!-- CONTENT: סודי --><div class="products">מוצר ברשימה</div>
<div class="jb-category-seo-content-wrapper" style="a"><div><h2>מדריך</h2> בחירה</div></div></main><footer>תחתית</footer>`
const f = categoryFields(html)
check('title, description, h1', f.title === 'פולי קפה | מינוטו' && f.description === 'תיאור "טוב"' && f.h1 === 'פולי קפה', f)
check('text is the intro and the guide only', /מבוא קצר/.test(f.text) && /בחירה/.test(f.text) && !/סודי|ברשימה|תחתית|מטחנות/.test(f.text), f.text)
check('url key', urlKey('https://www.minuto.co.il/product-category/%D7%A7%D7%A4%D7%94/?x=1#a') === urlKey('https://www.minuto.co.il/product-category/%d7%a7%d7%a4%d7%94'))

// ── rows
const content: CategoryContent = {
  id: 1, name: 'פולי קפה', url: 'https://www.minuto.co.il/product-category/beans/', fields: f,
  products: [{ id: 7, name: 'ברזיל', url: 'https://www.minuto.co.il/product/brazil/', fields: { title: '', description: '', h1: 'ברזיל', text: 'פולי ברזיל לאספרסו' } }],
}
const g = (query: string, page: string, impressions: number, position = 5, clicks = 0): GscRow => ({ query, page: `https://www.minuto.co.il/${page}`, impressions, position, clicks })
const now = [g('פולי קפה', 'product-category/beans/', 10, 40), g('פולי קפה', 'blog/a/', 90, 10, 2), g('פולי ברזיל', 'product/brazil/?v=1', 5), g('מטחנת קפה', 'product-category/grinders/', 500), g('פולי-קפה', 'product-category/beans/', 10, 20)]
const prev = [g('פולי קפה', 'product-category/beans/', 200), g('קפה בפולי ברזיל', 'product/brazil/', 8)]
const rows = buildRows(content, now, prev)
const by = (p: string) => rows.find((r) => r.phrase === p)
check('unrelated search stays out', !by('מטחנת קפה'), rows.map((r) => r.phrase))
check('spellings merge, impressions sum', by('פולי קפה')?.impressions === 110 && by('פולי קפה')?.clicks === 2 && rows.filter((r) => phraseKey(r.phrase) === 'פולי קפה').length === 1)
check('position weighted per page', by('פולי קפה')?.category_position === 30, by('פולי קפה'))
check('leading page first', by('פולי קפה')?.pages[0].url.endsWith('/blog/a/') === true)
check('previous period', by('פולי קפה')?.prev_impressions === 200)
check('a search that disappeared is kept', by('קפה בפולי ברזיל')?.impressions === 0 && by('קפה בפולי ברזיל')?.prev_impressions === 8)
check('found in product', by('פולי ברזיל')?.products_exact.join() === '7' && by('פולי ברזיל')?.category.text === 'missing')
check('category words flag', by('פולי קפה')?.has_category_words === true && by('פולי ברזיל')?.has_category_words === false)
check('no previous window is null, not zero', buildRows(content, now, null).every((r) => r.prev_impressions === null))
check('no volume is null', rows.every((r) => r.volume === null))
const withIdeas = buildRows(content, now, prev, new Map([['פולי קפה', { keyword: 'פולי קפה', volume: 1900 }]]), [{ keyword: 'פולי קפה', volume: 1900 }, { keyword: 'קפה טרי', volume: 70 }, { keyword: 'מטחנת קפה', volume: 800 }])
check('volume attached once', withIdeas.filter((r) => r.phrase === 'פולי קפה').length === 1 && withIdeas.find((r) => r.phrase === 'פולי קפה')?.volume === 1900)
check('new phrase marked as not ours', withIdeas.find((r) => r.phrase === 'קפה טרי')?.source === 'google_ideas')
check('an idea we appear for keeps its real impressions', withIdeas.find((r) => r.phrase === 'מטחנת קפה')?.impressions === 500 && withIdeas.find((r) => r.phrase === 'מטחנת קפה')?.source === 'search_console')

// ── Keyword Planner
check('keywords Google would refuse are dropped or cleaned', JSON.stringify(plannerKeywords(['פולי קפה?', 'פולי-קפה', 'א'.repeat(81), '1 2 3 4 5 6 7 8 9 10 11'])) === '["פולי קפה"]')
const h = historicalVolumes({ results: [{ text: 'פולי קפה', closeVariants: ['פולי  קפה טרי'], keywordMetrics: { avgMonthlySearches: '1900' } }, { text: 'נדיר' }] })
check('volumes parsed, unknown is null', h.get('פולי קפה')?.volume === 1900 && h.get('פולי קפה טרי')?.volume === 1900 && h.get('נדיר')?.volume === null)
check('ideas without a number are not shown', keywordIdeas({ results: [{ text: 'a' }, { text: 'b', keywordIdeaMetrics: { avgMonthlySearches: '10' } }] }).length === 1)
let refused = ''
await fetchKeywordVolumes({ accessToken: 't', developerToken: 'd', customerId: '1-2' }, ['א'], ['א'], (() => Promise.resolve(new Response(JSON.stringify({ error: { message: 'x', details: [{ errors: [{ message: 'not allowed for this access level' }] }] } }), { status: 403 }))) as typeof fetch).catch((e) => { refused = e.message })
check("Google's refusal is passed on", refused === 'Keyword Planner HTTP 403: not allowed for this access level', refused)

// ── whole report: volumes refused, and nothing is ever written
const calls: string[] = []
const tables: Record<string, unknown[]> = {
  site_crawls: [{ id: 'c', finished_at: '2026-12-21T00:00:00Z' }],
  site_crawl_pages: [{ url: 'https://www.minuto.co.il/product/brazil/', title: 'ברזיל | מינוטו', meta_description: 'קפה טרי' }],
  gsc_query_page: [{ period_end: '2026-12-20', ...now[0] }],
}
const db = { from(t: string) {
  // deno-lint-ignore no-explicit-any
  const q: any = new Proxy({}, { get: (_, m: string) => (...a: unknown[]) => {
    calls.push(m)
    if (m === 'maybeSingle') return Promise.resolve({ data: tables[t][0], error: null })
    if (m === 'range') return Promise.resolve({ data: a[0] === 0 ? tables[t] : [], error: null })
    return q
  } })
  return q
} }
const methods: string[] = []
const site = ((url: string, init?: RequestInit) => {
  methods.push(init?.method ?? 'GET')
  const json = (b: unknown) => Promise.resolve(new Response(JSON.stringify(b)))
  if (url.includes('/product_cat/1')) return json({ id: 1, name: 'פולי קפה', link: content.url })
  if (url.includes('/wp/v2/product?')) return json([{ id: 7, link: 'https://www.minuto.co.il/product/brazil/', title: { rendered: 'ברזיל' }, content: { rendered: '<p>x</p>' }, excerpt: { rendered: '' } }])
  return Promise.resolve(new Response(html))
}) as typeof fetch
const rep = await categoryReport(db, 'https://www.minuto.co.il', 1, () => Promise.reject(new Error('refused')), site)
check('report survives without volumes and says why', rep.volumes_error === 'refused' && rep.rows.length === 1, rep)
check('previous window is one period back', rep.period.previous_end === '2026-11-22', rep.period)
check('read-only: only selects and GETs', !calls.some((c) => /insert|update|upsert|delete|rpc/.test(c)) && methods.every((m) => m === 'GET'), calls)
let broken = ''
await categoryReport(db, 'https://www.minuto.co.il', 1, () => Promise.reject(new Error('x')), ((u: string) => u === content.url ? Promise.resolve(new Response('<p>maintenance</p>')) : site(u)) as typeof fetch).catch((e) => { broken = e.message })
check('an unreadable page is an error, not "missing"', /could not read the category page/.test(broken), broken)

if (failures) { console.error(`${failures} failed`); Deno.exit(1) }
console.log('all passed')
