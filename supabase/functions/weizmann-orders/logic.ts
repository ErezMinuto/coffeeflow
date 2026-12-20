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

// ── PO smaller than the quote (Erez, 2026-12-20) ────────────────────────────
// Weizmann sometimes approves fewer units than were quoted. The tax invoice must
// equal the PO, so staff lower the quantities to what the PO says, the MFlow
// quotation is updated to match, and only then is the invoice issued.
// Prices stay as quoted (capsules keep ₪16 even below 10 packs); shipping is
// re-applied by the normal rule (₪30 below ₪300).

/** Rounding on POs (784.02 vs 784) is fine; anything ₪1 or more is a different order. */
export const PO_TOTAL_TOLERANCE = 1

export function poTotalMismatch(poTotal: unknown, orderTotal: number): boolean {
  if (poTotal == null || poTotal === '') return false
  const n = Number(poTotal)
  return Number.isFinite(n) && Math.abs(n - orderTotal) >= PO_TOTAL_TOLERANCE
}

const itemKey = (product_id: unknown, variation_id: unknown) =>
  `${Number(product_id)}:${variation_id == null || variation_id === '' ? 'null' : Number(variation_id)}`

export interface Adjusted { items: OrderItem[]; subtotal: number; shipping: number; total: number }

/**
 * Lower quantities to match the PO. `changes` is [{product_id, variation_id, qty}];
 * items not listed keep their quantity. Only decreases (qty 0 removes the line),
 * at least one line must stay, prices are never touched, and the new total must
 * equal the PO total (within PO_TOTAL_TOLERANCE).
 */
export function adjustItems(items: OrderItem[], changes: unknown, poTotal: unknown): { ok: true; value: Adjusted } | { ok: false; error: string } {
  if (poTotal == null || poTotal === '' || !Number.isFinite(Number(poTotal))) return { ok: false, error: 'סכום הז״ר לא זוהה, אי אפשר להשוות' }
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > 50) return { ok: false, error: 'לא נשלחו כמויות' }
  const qty = new Map(items.map(i => [itemKey(i.product_id, i.variation_id), i.qty]))
  const next = new Map(qty)
  for (const c of changes) {
    const r = c as Record<string, unknown>
    const k = itemKey(r?.product_id, r?.variation_id)
    const q = Number(r?.qty)
    if (!qty.has(k)) return { ok: false, error: 'מוצר שלא בהזמנה' }
    if (!Number.isInteger(q) || q < 0) return { ok: false, error: 'כמות לא תקינה' }
    if (q > qty.get(k)!) return { ok: false, error: 'אפשר רק להקטין כמויות' }
    next.set(k, q)
  }
  const out = items
    .map(i => ({ ...i, qty: next.get(itemKey(i.product_id, i.variation_id))! }))
    .filter(i => i.qty > 0)
  if (out.length === 0) return { ok: false, error: 'חייב להישאר לפחות מוצר אחד (לביטול יש כפתור ביטול)' }
  if (!items.some(i => next.get(itemKey(i.product_id, i.variation_id))! < i.qty)) return { ok: false, error: 'לא שונתה אף כמות' }
  const t = totals(out)
  if (poTotalMismatch(poTotal, t.total)) return { ok: false, error: `הסכום החדש (${t.total}) לא שווה לסכום בהז״ר (${Number(poTotal)})` }
  return { ok: true, value: { items: out, ...t } }
}

/**
 * PUT /api/v3/sells/update/{id} body that rewrites the quotation (no conversion)
 * to the adjusted items. Lines are matched to the order by product+variation;
 * a removed line is left out, a newly needed shipping line has no id. Refuses
 * when MFlow's lines or prices are not what the order says.
 */
export function adjustQuoteBody(sell: Record<string, any>, original: OrderItem[], a: Adjusted, notes: string, now: Date): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const lines = Array.isArray(sell?.sell_items) ? sell.sell_items : []
  const want = new Map(a.items.map(i => [itemKey(i.product_id, i.variation_id), i]))
  const before = new Map(original.map(i => [itemKey(i.product_id, i.variation_id), i]))
  const seen = new Set<string>()
  const out: Record<string, unknown>[] = []
  let hasShipping = false
  for (const l of lines as Record<string, any>[]) {
    const base = {
      id: l.id, product_id: l.product_id,
      ...(l.variation_id != null ? { variation_id: l.variation_id } : {}),
      type: l.type ?? (l.variation_id != null ? 'variable' : 'single'),
      unit_id: l.unit_id ?? DEFAULT_UNIT_ID, is_tax_inclusive: true, tax_id: l.tax_id ?? DEFAULT_TAX_ID,
    }
    if (Number(l.product_id) === SHIPPING_PRODUCT_ID) {
      if (hasShipping) return { ok: false, error: 'שתי שורות משלוח בהצעה ב־MFlow' }
      hasShipping = true
      if (a.shipping > 0) out.push({ ...base, quantity: 1, unit_price: a.shipping })
      continue
    }
    const k = itemKey(l.product_id, l.variation_id)
    if (seen.has(k)) return { ok: false, error: 'מוצר מופיע פעמיים בהצעה ב־MFlow' }
    seen.add(k)
    const was = before.get(k)
    if (!was) return { ok: false, error: 'בהצעה ב־MFlow יש מוצר שלא בהזמנה' }
    if (Number(l.quantity) !== was.qty) return { ok: false, error: `ההצעה ב־MFlow שונתה ידנית (${was.name})` }
    const item = want.get(k)
    if (!item) continue   // removed to match the PO
    const price = Number(l.unit_price_inc_tax)
    if (!(Math.abs(price - item.unit_price) < 0.01)) return { ok: false, error: `המחיר ב־MFlow (${price}) שונה מההזמנה (${item.unit_price}) עבור ${item.name}` }
    out.push({ ...base, quantity: item.qty, unit_price: item.unit_price })
  }
  for (const k of before.keys()) if (!seen.has(k)) return { ok: false, error: 'מוצר מההזמנה חסר בהצעה ב־MFlow' }
  if (a.shipping > 0 && !hasShipping) {
    out.push({
      product_id: SHIPPING_PRODUCT_ID, type: 'single', quantity: 1, unit_id: DEFAULT_UNIT_ID,
      unit_price: a.shipping, is_tax_inclusive: true, tax_id: DEFAULT_TAX_ID,
    })
  }
  return {
    ok: true,
    body: {
      doc_type: 'quotation',
      contact_id: WEIZMANN_CONTACT_ID,
      transaction_date: mflowDate(now),
      is_draft_request: false,
      skip_inventory_update: true,
      final_total: a.total,
      sell_notes: notes,
      sell_items: out,
    },
  }
}

/** After the update: MFlow's quotation must carry exactly the adjusted lines and total. */
export function quoteMatches(sell: Record<string, any>, a: Adjusted): string | null {
  if (!(Math.abs(Number(sell?.final_total) - a.total) < 0.01)) return `הסכום ב־MFlow (${sell?.final_total}) ≠ ${a.total}`
  const lines = (Array.isArray(sell?.sell_items) ? sell.sell_items : []) as Record<string, any>[]
  const goods = lines.filter(l => Number(l.product_id) !== SHIPPING_PRODUCT_ID && Number(l.quantity) > 0)
  if (goods.length !== a.items.length) return `ב־MFlow ${goods.length} שורות מוצר, בהזמנה ${a.items.length}`
  for (const i of a.items) {
    const l = goods.find(g => itemKey(g.product_id, g.variation_id) === itemKey(i.product_id, i.variation_id))
    if (!l || Number(l.quantity) !== i.qty) return `הכמות של ${i.name} ב־MFlow לא עודכנה`
  }
  const ship = lines.filter(l => Number(l.product_id) === SHIPPING_PRODUCT_ID && Number(l.quantity) > 0)
  if ((a.shipping > 0) !== (ship.length === 1)) return 'שורת המשלוח ב־MFlow לא תואמת'
  return null
}
