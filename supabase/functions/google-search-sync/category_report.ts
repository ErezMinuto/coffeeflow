// Category phrase report: which searches Google really recorded around one
// category, and whether the category page and its products contain the words.
//
// Read-only by construction: it reads Search Console rows we already store,
// the public site, and (when Google allows it) Keyword Planner volumes. It
// writes nothing to the site or the database, calls no language model, and
// makes no suggestions. The owner decides what, if anything, to do.

import { selectAll } from '../_shared/select_all.ts'
import { decodeEntities, htmlToText, matchTokens, phraseKey, phraseTokens, tokenize, type Match } from './phrase_match.ts'
import { QUERY_PAGE_DAYS } from './rows.ts'
import type { KeywordVolume } from './keyword_planner.ts'

export interface CategoryOption { id: number; name: string; parent: number; count: number }

export interface GscRow { query: string; page: string; clicks: number; impressions: number; position: number }

export interface PageFields { title: string; description: string; h1: string; text: string }
export type Field = keyof PageFields
export const FIELDS: Field[] = ['title', 'description', 'h1', 'text']

export interface ProductPage { id: number; name: string; url: string; fields: PageFields }

export interface CategoryContent {
  id: number
  name: string
  url: string
  fields: PageFields
  products: ProductPage[]
}

export interface PhraseRow {
  phrase: string
  // search_console: Google showed our site for it. google_ideas: Keyword
  // Planner lists it, and our site was not shown for it in this period.
  source: 'search_console' | 'google_ideas'
  // Every word of the category's name is in the phrase.
  has_category_words: boolean
  clicks: number
  impressions: number
  prev_impressions: number | null
  prev_clicks: number | null
  pages: { url: string; clicks: number; impressions: number; position: number }[]
  category_position: number | null
  volume: number | null
  category: Record<Field, Match>
  products_exact: number[]
}

// One page, one key: Search Console and WordPress encode Hebrew URLs differently.
export function urlKey(url: string): string {
  let u = url.split(/[?#]/)[0]
  try { u = decodeURI(u) } catch { /* keep it as it is */ }
  return u.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '').toLowerCase()
}

const attr = (tag: string, name: string) => decodeEntities(tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find((v) => v != null) ?? '')

// What a visitor and Google read on a category page: its SEO title and
// description, H1, intro text and the guide under the products. The product
// list, menus and footer are left out: they are not the category's own text.
export function categoryFields(html: string): PageFields {
  const clean = html.replace(/<!--[\s\S]*?-->/g, ' ')
  const metas = clean.match(/<meta\b[^>]*>/gi) ?? []
  const description = metas.find((m) => attr(m, 'name').toLowerCase() === 'description')
  const intro = clean.match(/<div class="term-description"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? ''
  const guideAt = clean.search(/<div class="jb-category-seo-content-wrapper"/i)
  const guide = guideAt < 0 ? '' : clean.slice(guideAt).split(/<\/main>|<footer\b/i)[0]
  const tag = (re: RegExp) => htmlToText(clean.match(re)?.[1] ?? '').trim()
  return {
    title: tag(/<title\b[^>]*>([\s\S]*?)<\/title>/i),
    description: description ? attr(description, 'content').trim() : '',
    h1: tag(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i),
    text: `${htmlToText(intro)}\n${htmlToText(guide)}`.trim(),
  }
}

const fieldTokens = (f: PageFields) => Object.fromEntries(FIELDS.map((k) => [k, tokenize(f[k])])) as Record<Field, string[]>

interface Totals { phrase: string; clicks: number; impressions: number; pages: Map<string, PhraseRow['pages'][number]> }

function totalsByPhrase(rows: readonly GscRow[]): Map<string, Totals> {
  const out = new Map<string, Totals>()
  for (const r of rows) {
    const key = phraseKey(r.query)
    if (!key) continue
    let t = out.get(key)
    if (!t) out.set(key, t = { phrase: r.query, clicks: 0, impressions: 0, pages: new Map() })
    t.clicks += r.clicks
    t.impressions += r.impressions
    const page = urlKey(r.page)
    const p = t.pages.get(page)
    if (!p) t.pages.set(page, { url: r.page.split('#')[0], clicks: r.clicks, impressions: r.impressions, position: r.position })
    else {
      const sum = p.impressions + r.impressions
      p.position = sum ? (p.position * p.impressions + r.position * r.impressions) / sum : p.position
      p.clicks += r.clicks
      p.impressions = sum
    }
  }
  return out
}

// A search belongs to the category when Google showed the category page or one
// of its products for it, or when it contains every word of the category name.
export function buildRows(
  content: CategoryContent,
  current: readonly GscRow[],
  previous: readonly GscRow[] | null,
  volumes: ReadonlyMap<string, KeywordVolume> = new Map(),
  ideas: readonly KeywordVolume[] = [],
): PhraseRow[] {
  const own = new Set([content.url, ...content.products.map((p) => p.url)].map(urlKey))
  const categoryKey = urlKey(content.url)
  const nameWords = phraseTokens(content.name)
  const now = totalsByPhrase(current)
  const before = previous ? totalsByPhrase(previous) : null
  const page = fieldTokens(content.fields)
  const products = content.products.map((p) => ({ id: p.id, fields: Object.values(fieldTokens(p.fields)) }))

  const coverage = (words: string[]) => ({
    category: Object.fromEntries(FIELDS.map((f) => [f, matchTokens(page[f], words)])) as Record<Field, Match>,
    products_exact: products.filter((p) => p.fields.some((t) => matchTokens(t, words) === 'exact')).map((p) => p.id),
  })
  const hasName = (key: string) => nameWords.length > 0 && matchTokens(key.split(' '), nameWords) !== 'missing'
  const belongs = (key: string, t: Totals) => hasName(key) || [...t.pages.keys()].some((u) => own.has(u))

  const rows: PhraseRow[] = []
  // Phrases of the previous period that disappeared are part of a decline, so they stay in the list.
  for (const key of new Set([...now.keys(), ...(before?.keys() ?? [])])) {
    const t = now.get(key)
    const b = before?.get(key)
    if (!((t && belongs(key, t)) || (b && belongs(key, b)))) continue
    rows.push({
      phrase: (t ?? b)!.phrase,
      source: 'search_console',
      has_category_words: hasName(key),
      clicks: t?.clicks ?? 0,
      impressions: t?.impressions ?? 0,
      prev_impressions: before ? b?.impressions ?? 0 : null,
      prev_clicks: before ? b?.clicks ?? 0 : null,
      pages: t ? [...t.pages.values()].sort((x, y) => y.impressions - x.impressions).slice(0, 5) : [],
      category_position: t?.pages.get(categoryKey)?.position ?? null,
      volume: volumes.get(key)?.volume ?? null,
      ...coverage(key.split(' ')),
    })
  }

  const listed = new Set(rows.map((r) => phraseKey(r.phrase)))
  for (const idea of ideas) {
    const key = phraseKey(idea.keyword)
    if (!key || listed.has(key)) continue
    listed.add(key)
    const t = now.get(key) // the site may appear for it on an unrelated page
    const b = before?.get(key)
    rows.push({
      phrase: idea.keyword,
      source: t || b ? 'search_console' : 'google_ideas',
      has_category_words: hasName(key),
      clicks: t?.clicks ?? 0,
      impressions: t?.impressions ?? 0,
      prev_impressions: before ? b?.impressions ?? 0 : null,
      prev_clicks: before ? b?.clicks ?? 0 : null,
      pages: t ? [...t.pages.values()].sort((x, y) => y.impressions - x.impressions).slice(0, 5) : [],
      category_position: null,
      volume: idea.volume,
      ...coverage(key.split(' ')),
    })
  }
  return rows.sort((a, b) => b.impressions - a.impressions || (b.volume ?? -1) - (a.volume ?? -1) || (b.prev_impressions ?? 0) - (a.prev_impressions ?? 0) || a.phrase.localeCompare(b.phrase, 'he'))
}

// ── Reading ─────────────────────────────────────────────────────────────────

async function get(url: string, fetchFn: typeof fetch): Promise<Response> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(25_000), headers: { 'User-Agent': 'CoffeeFlow-report/1.0' } })
  if (!res.ok) { await res.body?.cancel(); throw new Error(`site answered HTTP ${res.status} for ${url.split('?')[0]}`) }
  return res
}

// deno-lint-ignore no-explicit-any
async function wpAll(base: string, fetchFn: typeof fetch): Promise<any[]> {
  const out = []
  for (let page = 1; page <= 20; page++) {
    const res = await get(`${base}&per_page=100&page=${page}`, fetchFn)
    out.push(...await res.json())
    if (page >= Number(res.headers.get('x-wp-totalpages') ?? 1)) return out
  }
  throw new Error('site returned more than 2,000 items, refusing a partial read')
}

export async function listCategories(site: string, fetchFn: typeof fetch = fetch): Promise<CategoryOption[]> {
  const cats = await wpAll(`${site}/wp-json/wp/v2/product_cat?_fields=id,name,parent,count&hide_empty=true`, fetchFn)
  return cats
    .map((c) => ({ id: c.id, name: decodeEntities(c.name), parent: c.parent, count: c.count }))
    .sort((a, b) => a.name.localeCompare(b.name, 'he'))
}

type SeoTags = Map<string, { title: string | null; meta_description: string | null }>

export async function readCategory(site: string, id: number, seo: SeoTags, fetchFn: typeof fetch = fetch): Promise<CategoryContent> {
  const term = await (await get(`${site}/wp-json/wp/v2/product_cat/${id}?_fields=id,name,link`, fetchFn)).json()
  const [html, products] = await Promise.all([
    get(term.link, fetchFn).then((r) => r.text()),
    // include_children: a parent category lists its sub-categories' products too, as on the site.
    wpAll(`${site}/wp-json/wp/v2/product?product_cat[terms]=${id}&product_cat[include_children]=true&_fields=id,link,title,content,excerpt`, fetchFn),
  ])
  const fields = categoryFields(html)
  // A layout change on the site must not read as "the phrase is missing".
  if (!fields.title || !fields.h1) throw new Error('could not read the category page: no title or H1 found')
  return {
    id, name: decodeEntities(term.name), url: term.link, fields,
    products: products.map((p) => {
      const tags = seo.get(urlKey(p.link))
      const name = htmlToText(p.title.rendered).trim()
      return {
        id: p.id, name, url: p.link,
        fields: {
          title: tags?.title ?? '', description: tags?.meta_description ?? '', h1: name,
          text: `${htmlToText(p.excerpt?.rendered ?? '')}\n${htmlToText(p.content?.rendered ?? '')}`,
        },
      }
    }),
  }
}

// deno-lint-ignore no-explicit-any
type Db = any

export async function readSeoTags(db: Db): Promise<{ tags: SeoTags; crawledAt: string | null }> {
  const { data: crawl, error } = await db.from('site_crawls').select('id, finished_at').eq('status', 'done').order('finished_at', { ascending: false }).limit(1).maybeSingle()
  if (error) throw new Error(`site_crawls read failed: ${error.message}`)
  if (!crawl) return { tags: new Map(), crawledAt: null }
  const rows = await selectAll<{ url: string; title: string | null; meta_description: string | null }>((from, to) =>
    db.from('site_crawl_pages').select('url, title, meta_description').eq('crawl_id', crawl.id).eq('page_type', 'product').order('url').range(from, to), { label: 'site_crawl_pages' })
  return { tags: new Map(rows.map((r) => [urlKey(r.url), r])), crawledAt: crawl.finished_at }
}

export async function readSearchConsole(db: Db): Promise<{ end: string; prevEnd: string | null; current: GscRow[]; previous: GscRow[] | null }> {
  const { data, error } = await db.from('gsc_query_page').select('period_end').eq('period_days', QUERY_PAGE_DAYS).order('period_end', { ascending: false }).limit(1).maybeSingle()
  if (error) throw new Error(`gsc_query_page read failed: ${error.message}`)
  if (!data) throw new Error('no Search Console data stored yet')
  const end: string = data.period_end
  // Exactly one window back, so the two periods never overlap.
  const prevEnd = new Date(Date.parse(`${end}T00:00:00Z`) - QUERY_PAGE_DAYS * 86_400_000).toISOString().slice(0, 10)
  const window = (d: string) => selectAll<GscRow>((from, to) =>
    db.from('gsc_query_page').select('query, page, clicks, impressions, position').eq('period_end', d).eq('period_days', QUERY_PAGE_DAYS).order('query').order('page').range(from, to), { label: 'gsc_query_page' })
  const [current, previous] = await Promise.all([window(end), window(prevEnd)])
  return { end, prevEnd: previous.length ? prevEnd : null, current, previous: previous.length ? previous : null }
}

export type Planner = (phrases: string[], seeds: string[]) => Promise<{ volumes: Map<string, KeywordVolume>; ideas: KeywordVolume[] }>

export async function categoryReport(db: Db, site: string, id: number, planner: Planner, fetchFn: typeof fetch = fetch) {
  const [{ tags, crawledAt }, gsc] = await Promise.all([readSeoTags(db), readSearchConsole(db)])
  const content = await readCategory(site, id, tags, fetchFn)
  let rows = buildRows(content, gsc.current, gsc.previous)
  let volumesError: string | null = null
  try {
    const phrases = rows.map((r) => r.phrase)
    const { volumes, ideas } = await planner(phrases, [content.name, ...phrases.filter((p) => p !== content.name)].slice(0, 20))
    rows = buildRows(content, gsc.current, gsc.previous, volumes, ideas)
  } catch (e) {
    // The report stands on Search Console alone; the page shows why volumes are missing.
    volumesError = e instanceof Error ? e.message : String(e)
  }
  return {
    generated_at: new Date().toISOString(),
    category: { id, name: content.name, url: content.url, has_text: content.fields.text.length > 0 },
    products: content.products.map((p) => ({ id: p.id, name: p.name, url: p.url })),
    period: { days: QUERY_PAGE_DAYS, end: gsc.end, previous_end: gsc.prevEnd },
    product_tags_at: crawledAt,
    volumes_error: volumesError,
    rows,
  }
}
