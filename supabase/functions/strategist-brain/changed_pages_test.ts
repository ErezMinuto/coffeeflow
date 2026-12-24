// deno run -A supabase/functions/strategist-brain/changed_pages_test.ts
// No recommendation for a page that was already changed or rejected.
import { editAdviceProblems, isChangedTarget, isChangedUrl, NO_CHANGE_FIX, readChangedPages, withoutChangedPages } from './changed_pages.ts'
import { gate } from './seo_site_tools.ts'

let failures = 0
function check(name: string, ok: boolean) { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failures++ }

const BEANS = 'https://www.minuto.co.il/product-category/פולי-קפה/'
const LOG = [
  { target_type: 'term_description', target_id: 379, target_url: encodeURI(BEANS), status: 'applied' },
  { target_type: 'product_faq', target_id: 64713, target_url: 'https://www.minuto.co.il/product/nano/', status: 'rejected' },
  { target_type: 'post_content', target_id: 50, target_url: 'https://www.minuto.co.il/blog/undone/', status: 'undone' },
  { target_type: 'post_content', target_id: 60, target_url: 'https://www.minuto.co.il/blog/waiting/', status: 'proposed' },
  { target_type: 'post_content', target_id: 70, target_url: 'https://www.minuto.co.il/blog/failed/', status: 'failed' },
]
/** A fake client over LOG that applies eq / in / range like PostgREST. */
function fakeDb(fail = false) {
  return { from(table: string) {
    let rows: any[] = table === 'site_change_log' ? [...LOG] : []
    const q: any = {
      select: () => q, order: () => q, limit: () => q,
      eq: (k: string, v: unknown) => { rows = rows.filter((r) => r[k] === v); return q },
      in: (k: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[k])); return q },
      range: async (a: number, b: number) => (fail ? { data: null, error: { message: 'down' } } : { data: rows.slice(a, b + 1), error: null }),
      maybeSingle: async () => ({ data: { value: { enabled: true, max_per_run: 6 } } }),
      then: (ok: (v: unknown) => void) => ok({ data: rows, count: rows.length }),
    }
    return q
  } }
}
const c = await readChangedPages(fakeDb())
check('applied, rejected and undone lock; proposed and failed do not', isChangedTarget(c, 'term_seo_meta', 379) && isChangedTarget(c, 'seo_meta', 64713) && isChangedTarget(c, 'seo_meta', 50) && !isChangedTarget(c, 'seo_meta', 60) && !isChangedTarget(c, 'seo_meta', 70))
check('a category id does not lock the post with the same id', !isChangedTarget(c, 'post_content', 379))
check('URL matches encoded, decoded and without the slash', isChangedUrl(c, BEANS) && isChangedUrl(c, encodeURI(BEANS).toLowerCase()) && isChangedUrl(c, BEANS.slice(0, -1)))

const ctx = { runId: 'r' }
check('gate: another field on a changed page → refused', (await gate(fakeDb(), ctx, [{ target_type: 'term_seo_meta', target_id: 379 }]))?.includes('already changed') === true)
check('gate: a page never changed → allowed', (await gate(fakeDb(), ctx, [{ target_type: 'seo_meta', target_id: 999 }])) === null)
check('gate: change log unreadable → refused', (await gate(fakeDb(true), ctx, [{ target_type: 'seo_meta', target_id: 999 }]))?.includes('could not check') === true)

const adv = (r: Record<string, unknown>) => editAdviceProblems([{ action_type: 'none', ...r }], c)
check('advice on a changed page → refused', adv({ title: 'Expand category text', page_url: BEANS })[0]?.includes('Remove') === true)
check('changed address inside the text → refused', adv({ title: 'Idea', rationale: `see ${encodeURI(BEANS)}.` }).length === 1)
check('edit advice without an address → asked for it', adv({ title: 'SEO Advice: Refresh the Manual Espresso Machines Guide' })[0]?.includes('page_url') === true && adv({ title: 'לרענן את המדריך למכונות ידניות' }).length === 1)
check('edit advice on a page never changed → fine', adv({ title: 'Refresh the guide', page_url: 'https://www.minuto.co.il/blog/new/' }).length === 0)
check('email and Instagram advice → untouched', adv({ title: 'Manual Winback Email for Lapsed Bulk Buyers' }).length === 0 && editAdviceProblems([{ action_type: 'content_ig', title: 'Post' }], c).length === 0)

const f = (pages: string[], fix = 'do it') => withoutChangedPages([{ pages, fix }], c)[0]
check('finding only on changed pages → no fix, no pages', f([BEANS]).fix === NO_CHANGE_FIX && f([BEANS]).pages.length === 0)
check('mixed finding keeps the open page and its fix', f([BEANS, 'https://www.minuto.co.il/']).pages.length === 1 && f([BEANS, 'https://www.minuto.co.il/']).fix === 'do it')
check('finding without changed pages is unchanged', f(['https://www.minuto.co.il/']).fix === 'do it' && f([]).fix === 'do it')

if (failures) { console.error(`\n${failures} FAILED`); Deno.exit(1) }
console.log('\nall passed')
