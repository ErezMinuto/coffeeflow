// Pure rules for Weizmann orders: validation, totals, MFlow request bodies,
// sale-notes format and PO matching. No I/O here, so all of it is unit-tested.

// The one existing MFlow customer every Weizmann document is issued to.
// Never create a contact per requester (Erez, 2026-12-04).
export const WEIZMANN_CONTACT_ID = 561367
export const LOCATION_ID = 707           // MFlow branch "מינוטו קפה בעמ"
export const SHIPPING_PRODUCT_ID = 972225 // MFlow product "משלוח"
export const SHIPPING_FEE = 30
export const FREE_SHIPPING_FROM = 300     // orders below this pay SHIPPING_FEE
export const DEFAULT_UNIT_ID = 370        // "יחידות"
export const DEFAULT_TAX_ID = 328         // מע"מ
export const ALLOWED_EMAIL_DOMAIN = 'weizmann.ac.il'
export const MAX_QTY = 100

export interface CatalogVariation { variation_id: number | null; name: string; price_inc_tax: number }
export interface CatalogRow {
  product_id: number
  name: string
  active: boolean
  product_type: string | null
  unit_id: number | null
  tax_id: number | null
  variations: CatalogVariation[]
  // Bulk price: every product in bulk_group costs bulk_price once the order
  // holds bulk_min_qty or more units of that group (all its products together).
  bulk_group?: string | null
  bulk_min_qty?: number | null
  bulk_price?: number | null
}
export interface OrderItem {
  product_id: number
  variation_id: number | null
  name: string
  variation_name: string | null
  qty: number
  unit_price: number
}
export interface RequestInput {
  name?: unknown; phone?: unknown; email?: unknown
  building?: unknown; floor?: unknown; room?: unknown
  items?: unknown
}
export interface ValidRequest {
  requester_name: string; requester_phone: string; requester_email: string
  building: string; floor: string; room: string
  items: OrderItem[]; subtotal: number; shipping: number; total: number
}

const round2 = (n: number) => Math.round(n * 100) / 100
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

/** 05X-XXXXXXX, +9725X…, spaces and dashes allowed. Returns 05XXXXXXXX or null. */
export function normalisePhone(v: unknown): string | null {
  const digits = (typeof v === 'string' ? v : '').replace(/[^\d+]/g, '')
  const local = digits.startsWith('+972') ? '0' + digits.slice(4) : digits.startsWith('972') ? '0' + digits.slice(3) : digits
  return /^05\d{8}$/.test(local) ? local : null
}

export function isWeizmannEmail(v: string): boolean {
  const m = v.toLowerCase().match(/^[^\s@]+@([^\s@]+)$/)
  if (!m) return false
  return m[1] === ALLOWED_EMAIL_DOMAIN || m[1].endsWith('.' + ALLOWED_EMAIL_DOMAIN)
}

export function totals(items: Pick<OrderItem, 'qty' | 'unit_price'>[]): { subtotal: number; shipping: number; total: number } {
  const subtotal = round2(items.reduce((s, i) => s + i.qty * i.unit_price, 0))
  const shipping = subtotal > 0 && subtotal < FREE_SHIPPING_FROM ? SHIPPING_FEE : 0
  return { subtotal, shipping, total: round2(subtotal + shipping) }
}

/** Checks the public form. Prices always come from the catalog, never the browser. */
export function validateRequest(input: RequestInput, catalog: CatalogRow[]): { ok: true; value: ValidRequest } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const requester_name = text(input.name, 120)
  const requester_email = text(input.email, 200).toLowerCase()
  const building = text(input.building, 120)
  const floor = text(input.floor, 20)
  const room = text(input.room, 30)
  const phone = normalisePhone(input.phone)
  if (requester_name.length < 2) errors.push('name')
  if (!phone) errors.push('phone')
  if (!isWeizmannEmail(requester_email)) errors.push('email')
  if (!building) errors.push('building')
  if (!floor) errors.push('floor')
  if (!room) errors.push('room')

  const byId = new Map(catalog.filter(c => c.active).map(c => [c.product_id, c]))
  const items: OrderItem[] = []
  const seen = new Set<string>()
  const raw = Array.isArray(input.items) ? input.items.slice(0, 50) : []
  for (const it of raw) {
    const r = it as Record<string, unknown>
    const product = byId.get(Number(r?.product_id))
    const qty = Number(r?.qty)
    if (!product || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) { errors.push('items'); continue }
    const vid = r?.variation_id == null || r.variation_id === '' ? null : Number(r.variation_id)
    const variation = product.variations.find(v => v.variation_id === vid)
    if (!variation || !(variation.price_inc_tax > 0)) { errors.push('items'); continue }
    const key = `${product.product_id}:${vid}`
    if (seen.has(key)) { errors.push('items'); continue }
    seen.add(key)
    items.push({
      product_id: product.product_id, variation_id: vid, name: product.name,
      variation_name: vid == null ? null : variation.name, qty, unit_price: variation.price_inc_tax,
    })
  }
  if (items.length === 0) errors.push('items')
  if (errors.length) return { ok: false, errors: [...new Set(errors)] }
  const priced = applyBulkPricing(items, catalog)
  return {
    ok: true,
    value: { requester_name, requester_phone: phone!, requester_email, building, floor, room, items: priced, ...totals(priced) },
  }
}

/** Capsules: ₪16 instead of ₪18 from 10 packs across all capsule types (bulk_group). Never raises a price. */
export function applyBulkPricing(items: OrderItem[], catalog: CatalogRow[]): OrderItem[] {
  const byId = new Map(catalog.map(c => [c.product_id, c]))
  const groupQty = new Map<string, number>()
  for (const i of items) {
    const g = byId.get(i.product_id)?.bulk_group
    if (g) groupQty.set(g, (groupQty.get(g) ?? 0) + i.qty)
  }
  return items.map(i => {
    const c = byId.get(i.product_id)
    const price = Number(c?.bulk_price)
    if (!c?.bulk_group || !(price > 0) || !c.bulk_min_qty) return i
    if ((groupQty.get(c.bulk_group) ?? 0) < c.bulk_min_qty || price >= i.unit_price) return i
    return { ...i, unit_price: price }
  })
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const prettyPhone = (p: string) => `${p.slice(0, 3)}-${p.slice(3)}`

/** The sale-notes block, in the layout Minuto already uses on Weizmann documents. */
export function sellNotes(o: Pick<ValidRequest, 'requester_name' | 'requester_phone' | 'building' | 'floor' | 'room'>, poNumber?: string | null): string {
  const parts = [
    `<p>${esc(o.requester_name)}</p>`,
    `<p>${esc(prettyPhone(o.requester_phone))}</p>`,
    `<p>מכון ויצמן, הרצל 234 רחובות<br />בניין ${esc(o.building)} קומה ${esc(o.floor)} חדר ${esc(o.room)}</p>`,
  ]
  if (poNumber) parts.push(`<p>הזמנת רכש ${esc(poNumber)}</p>`)
  return parts.join('\n')
}

/** MFlow wants d/m/Y H:i in Israel time. */
export function mflowDate(d: Date): string {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d)
  const g = (t: string) => p.find(x => x.type === t)?.value ?? ''
  return `${g('day')}/${g('month')}/${g('year')} ${g('hour') === '24' ? '00' : g('hour')}:${g('minute')}`
}

type OrderForQuote = Pick<ValidRequest, 'requester_name' | 'requester_phone' | 'building' | 'floor' | 'room' | 'items' | 'shipping' | 'total'>

/** POST /api/v3/sells/create body for the quotation. */
export function quoteBody(o: OrderForQuote, catalog: CatalogRow[], now: Date): Record<string, unknown> {
  const byId = new Map(catalog.map(c => [c.product_id, c]))
  const lines: Record<string, unknown>[] = o.items.map(i => {
    const c = byId.get(i.product_id)
    return {
      product_id: i.product_id,
      ...(i.variation_id != null ? { variation_id: i.variation_id } : {}),
      type: i.variation_id != null ? 'variable' : 'single',
      quantity: i.qty,
      unit_id: c?.unit_id ?? DEFAULT_UNIT_ID,
      unit_price: i.unit_price,
      is_tax_inclusive: true,
      tax_id: c?.tax_id ?? DEFAULT_TAX_ID,
    }
  })
  if (o.shipping > 0) {
    lines.push({
      product_id: SHIPPING_PRODUCT_ID, type: 'single', quantity: 1, unit_id: DEFAULT_UNIT_ID,
      unit_price: o.shipping, is_tax_inclusive: true, tax_id: DEFAULT_TAX_ID,
    })
  }
  return {
    sell_source: 'back_office',
    doc_type: 'quotation',
    location_id: LOCATION_ID,
    contact_id: WEIZMANN_CONTACT_ID,
    transaction_date: mflowDate(now),
    is_draft_request: false,
    skip_inventory_update: true,   // same as the manual Weizmann documents
    final_total: o.total,
    currency: 'ILS',
    sell_notes: sellNotes(o),
    sell_items: lines,
  }
}

/** PUT /api/v3/sells/update/{id} body converting the quotation into a tax invoice. */
export function convertBody(sell: Record<string, any>, notes: string, now: Date): Record<string, unknown> {
  const items = (Array.isArray(sell?.sell_items) ? sell.sell_items : []).map((l: Record<string, any>) => ({
    id: l.id,
    product_id: l.product_id,
    ...(l.variation_id != null ? { variation_id: l.variation_id } : {}),
    type: l.type ?? (l.variation_id != null ? 'variable' : 'single'),
    quantity: Number(l.quantity),
    unit_id: l.unit_id ?? DEFAULT_UNIT_ID,
    unit_price: Number(l.unit_price_inc_tax),
    is_tax_inclusive: true,
    tax_id: l.tax_id ?? DEFAULT_TAX_ID,
  }))
  return {
    converting_doc: true,
    doc_type: 'tax_invoice',
    contact_id: WEIZMANN_CONTACT_ID,
    transaction_date: mflowDate(now),
    is_draft_request: false,
    skip_inventory_update: true,
    final_total: Number(sell?.final_total),
    sell_notes: notes,
    sell_items: items,
  }
}

/** The newest document of a slug on a sale (MFlow labels: Quotation, Tax Invoice). */
export function findDoc(sell: Record<string, any>, kind: 'quotation' | 'tax_invoice'): { id: number; no: string | null; url: string | null } | null {
  // Codes seen live on Weizmann documents: 5 Quotation, 2 Tax Invoice, 3 Receipt.
  const label = kind === 'quotation' ? /^quotation$/i : /^tax invoice$/i
  const code = kind === 'quotation' ? 5 : 2
  const docs = (Array.isArray(sell?.documents) ? sell.documents : [])
    .filter((d: any) => d && d.status !== 'cancelled' && (d.doc_type === code || label.test(String(d.doc_type_label ?? ''))))
  const d = docs[docs.length - 1]
  return d ? { id: Number(d.id), no: d.document_no ?? d.doc_no ?? null, url: d.doc_url ?? null } : null
}

// ── PO matching ─────────────────────────────────────────────────────────────

export interface PoFields { po_number: string | null; total: number | null; requester_name: string | null }
export interface OpenOrder { id: string; requester_name: string; total: number }
export interface PoMatch { order_id: string | null; candidates: string[]; notes: string[] }

/**
 * A PO the requester uploaded through their order's private link. The link
 * already says which order it is, so it attaches when the PO number is readable
 * and the total matches the quote; otherwise a person checks it.
 */
export function matchPoForOrder(po: PoFields, order: OpenOrder): PoMatch {
  const notes: string[] = []
  if (!po.po_number) notes.push('לא נמצא מספר הזמנת רכש במסמך')
  if (po.total == null) notes.push('לא נמצא סכום במסמך')
  else if (Math.abs(po.total - order.total) >= 0.01) notes.push(`הסכום במסמך (${po.total}) שונה מההצעה (${order.total})`)
  const ok = notes.length === 0
  return { order_id: ok ? order.id : null, candidates: [order.id], notes }
}

export function normalisePoNumber(v: unknown): string | null {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\D/g, '') : ''
  return s.length >= 5 && s.length <= 15 ? s : null
}

const tokens = (s: string) => new Set(s.toLowerCase().replace(/["'׳״().,-]/g, ' ').split(/\s+/).filter(t => t.length >= 2 && !['דר', 'פרופ', 'dr', 'prof'].includes(t)))
export function namesOverlap(a: string | null, b: string | null): boolean {
  if (!a || !b) return false
  const ta = tokens(a)
  for (const t of tokens(b)) if (ta.has(t)) return true
  return false
}

/**
 * Auto-match only when the PO has a number, exactly one open quote carries the
 * same total, and the requester's name appears on the PO. Anything less goes
 * to a person: a wrong tax invoice is far worse than a click.
 */
export function matchPo(po: PoFields, open: OpenOrder[]): PoMatch {
  const notes: string[] = []
  if (!po.po_number) notes.push('לא נמצא מספר הזמנת רכש במסמך')
  if (po.total == null) notes.push('לא נמצא סכום במסמך')
  const sameTotal = po.total == null ? [] : open.filter(o => Math.abs(o.total - po.total!) < 0.01)
  const named = sameTotal.filter(o => namesOverlap(o.requester_name, po.requester_name))
  if (po.total != null && sameTotal.length === 0) notes.push('אין הצעת מחיר פתוחה באותו סכום')
  if (sameTotal.length > 1 && named.length !== 1) notes.push('כמה הצעות פתוחות באותו סכום')
  if (sameTotal.length >= 1 && named.length === 0) notes.push('שם המזמין לא תואם להצעה')
  const pick = named.length === 1 ? named[0] : null
  const ok = !!pick && !!po.po_number
  return { order_id: ok ? pick!.id : null, candidates: (named.length ? named : sameTotal).map(o => o.id), notes: ok ? [] : notes }
}

// ── stock ──────────────────────────────────────────────────────────────────
// MFlow refuses a quotation whose quantity is above stock for a product that
// manages stock, even with skip_inventory_update. These read its answers.

/** true / false when MFlow's product view says; null when the field is absent. */
export function stockManaged(p: Record<string, any> | null | undefined): boolean | null {
  for (const k of ['enable_stock', 'manage_stock']) {
    const v = p?.[k]
    if (v === true || v === 1 || v === '1') return true
    if (v === false || v === 0 || v === '0') return false
  }
  return null
}

/** Quantity at a location from GET /products/{id}/stock/list; null when not reported. */
export function stockAt(body: Record<string, any> | null | undefined, locationId: number, variationId: number | null): number | null {
  const d = body?.data?.data ?? body?.data ?? {}
  const stocks = variationId != null
    ? (Array.isArray(d.variations) ? d.variations : []).find((v: any) => Number(v?.variation_id ?? v?.id) === variationId)?.stocks
    : d.stocks
  if (!Array.isArray(stocks)) return null
  const s = stocks.find((x: any) => Number(x?.location_id) === locationId)
  const q = Number(s?.quantity)
  return s && Number.isFinite(q) ? Math.max(0, Math.floor(q)) : null
}

export interface Shortfall { product_id: number; variation_id: number | null; available: number }
/** Lines asking for more than is available. Unknown stock (null) never blocks. */
export function shortfalls(items: Pick<OrderItem, 'product_id' | 'variation_id' | 'qty'>[], available: Map<string, number | null>): Shortfall[] {
  const out: Shortfall[] = []
  for (const i of items) {
    const a = available.get(stockKey(i.product_id, i.variation_id))
    if (a != null && i.qty > a) out.push({ product_id: i.product_id, variation_id: i.variation_id, available: a })
  }
  return out
}
export const stockKey = (productId: number, variationId: number | null) => `${productId}:${variationId ?? ''}`
