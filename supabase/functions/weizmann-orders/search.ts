// Pure helpers for the Weizmann form's AI product search. No I/O here.
//
// The searchable shop is every website product (woo_products) the daily sync
// saw recently. Claude picks matches from a compact list of that catalog; a
// plain keyword match runs next to it, so a barcode or an exact name always
// finds its product even when the model call fails.

export interface ShopProduct {
  woo_id: number
  name: string
  categories: string[] | null
  sku: string | null
  price: string | null
  image_url: string | null
  permalink: string | null
  stock_status?: string | null
  catalog_visibility?: string | null
}

export const MAX_RESULTS = 12
export const MAX_QUERY = 120

/** Collapse whitespace, cap the length. Empty when there is nothing to search. */
export function cleanQuery(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY) : ''
}

/** Orderable on the website right now: in stock and not hidden from the shop. */
export function isAvailable(r: Pick<ShopProduct, 'stock_status' | 'catalog_visibility'>): boolean {
  return r?.stock_status === 'instock' && r?.catalog_visibility !== 'hidden'
}

/** One woo_id per product (woo_products can hold a row per user), sorted so the prompt is stable and cacheable. */
export function dedupeShop(rows: ShopProduct[]): ShopProduct[] {
  const byId = new Map<number, ShopProduct>()
  for (const r of rows) if (r && Number.isFinite(r.woo_id) && r.name && !byId.has(r.woo_id)) byId.set(r.woo_id, r)
  return [...byId.values()].sort((a, b) => a.woo_id - b.woo_id)
}

/** "123|name|cat1, cat2" per line: the catalog block of the prompt. */
export function catalogLines(rows: ShopProduct[]): string {
  return rows.map((r) => `${r.woo_id}|${oneLine(r.name)}|${(r.categories ?? []).map(oneLine).join(', ')}`).join('\n')
}
const oneLine = (s: string) => String(s ?? '').replace(/[|\n\r]+/g, ' ').replace(/\s+/g, ' ').trim()

export const SEARCH_SYSTEM = [
  'You match a shopping request to products of Minuto, an Israeli specialty coffee shop.',
  'The requester works at the Weizmann Institute and orders for an office kitchen or lab.',
  'The request may be Hebrew or English, informal, misspelled, or describe a need instead of a product',
  '(e.g. "something to descale the Jura", "filters for our Nivona", "decaf beans").',
  'Pick the products from the catalog that best answer the request, best match first, at most 12.',
  'Only use ids that appear in the catalog. If nothing fits, return an empty list.',
  'Reply with JSON only, no prose: {"ids":[123,456]}',
  'Catalog lines are: id|product name|categories',
].join('\n')

/** The woo_ids Claude returned, in order, kept only if they exist in the catalog. */
export function parseIds(text: string, known: Set<number>): number[] {
  const m = String(text ?? '').match(/\{[\s\S]*\}/)
  if (!m) return []
  try {
    const ids = JSON.parse(m[0])?.ids
    if (!Array.isArray(ids)) return []
    const out: number[] = []
    for (const v of ids) {
      const n = Number(v)
      if (Number.isInteger(n) && known.has(n) && !out.includes(n)) out.push(n)
      if (out.length >= MAX_RESULTS) break
    }
    return out
  } catch { return [] }
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[׳'"״\-_.]/g, ' ').replace(/\s+/g, ' ').trim()

/** Exact barcode first, then products whose name holds every word of the query. */
export function keywordMatches(rows: ShopProduct[], query: string): number[] {
  const q = norm(query)
  if (!q) return []
  const bySku = rows.filter((r) => r.sku && norm(r.sku) === q).map((r) => r.woo_id)
  const words = q.split(' ').filter((w) => w.length >= 2)
  const byName = words.length
    ? rows.filter((r) => { const n = norm(r.name); return words.every((w) => n.includes(w)) }).map((r) => r.woo_id)
    : []
  return [...new Set([...bySku, ...byName])].slice(0, MAX_RESULTS)
}

/** AI picks first, then keyword matches it missed, capped. */
export function mergeResults(ai: number[], keyword: number[]): number[] {
  return [...new Set([...ai, ...keyword])].slice(0, MAX_RESULTS)
}

/** Woo stores the price as text; null when it is not a positive number. */
export function wooPrice(v: string | null | undefined): number | null {
  const n = Number(String(v ?? '').replace(/[^\d.]/g, ''))
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Products ordered most often first, by product_id, from stored order items. */
export function orderFrequency(orders: Array<{ items?: unknown }>): Map<number, number> {
  const m = new Map<number, number>()
  for (const o of orders) {
    if (!Array.isArray(o?.items)) continue
    for (const it of o.items as Array<{ product_id?: unknown; qty?: unknown }>) {
      const id = Number(it?.product_id)
      if (Number.isInteger(id)) m.set(id, (m.get(id) ?? 0) + 1)
    }
  }
  return m
}

/** First list of objects with an id anywhere in an MFlow search response. */
// deno-lint-ignore no-explicit-any
export function mflowList(data: any): any[] {
  const c = data?.data ?? data
  for (const x of [c, c?.list, c?.products, c?.data, c?.data?.list]) {
    if (Array.isArray(x) && x.every((p) => p && typeof p === 'object' && 'id' in p)) return x
  }
  return []
}

/** Pick the MFlow product for a website product: same SKU, else the only exact-name match. */
// deno-lint-ignore no-explicit-any
export function pickMflowMatch(list: any[], sku: string | null, name: string): number | null {
  const s = norm(sku)
  if (s) {
    const bySku = list.filter((p) => norm(p?.sku) === s)
    if (bySku.length === 1) return Number(bySku[0].id)
  }
  const n = norm(name)
  const byName = list.filter((p) => norm(p?.name) === n)
  return byName.length === 1 ? Number(byName[0].id) : null
}
