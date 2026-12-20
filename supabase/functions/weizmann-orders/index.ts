/**
 * weizmann-orders — Weizmann Institute orders, from request to shipment.
 *
 * Every quote and tax invoice is a REAL MFlow document issued to the one
 * existing MFlow customer "מכון וייצמן למדע" (WEIZMANN_CONTACT_ID). No MFlow
 * contact is ever created. The requester lives only in the sale notes.
 *
 * Public (the order form; anyone, so every input is re-checked here):
 *   catalog                         → featured products + prices (from weizmann_catalog),
 *                                     the shop products ordered before (extras), and
 *                                     whether AI search is on
 *   search   {q}                     → AI + keyword search over every website product
 *   resolve  {woo_id}                → website product → its MFlow product, cached in
 *                                     weizmann_catalog (featured=false) and returned
 *                                     in the catalog shape, so it can be ordered
 *   request  {name, phone, email, building, floor, room, items, website}
 *                                   → stores the order, emails a confirm link
 *                                     (only @weizmann.ac.il addresses)
 *   confirm  {token}                → creates the MFlow quotation, emails its PDF
 *                                     and a private PO-upload link for that order
 *   po_upload {token, filename, data(base64 PDF)}
 *                                   → the requester uploads the PO for their order
 *
 * PO intake (staff, or the Gmail Apps Script with x-po-ingest-secret):
 *   po_ingest {filename, data(base64 PDF), email_from?, email_subject?}
 *                                   → stores the PDF, Claude reads it, matches it
 *
 * Staff (Clerk token → public.is_staff()):
 *   assign_po      {po_id, order_id}       → a person settles a PO the matcher could not
 *   ignore_po      {po_id}
 *   adjust_to_po   {order_id, items:[{product_id, variation_id, qty}], dry_run?}
 *                                          → the PO approved fewer units: lower the quantities,
 *                                            update the MFlow quotation to the PO total
 *                                            (real writes only with ops_profile weizmann_po_adjust on)
 *   issue_invoice  {order_id}              → MFlow converts the quote into a tax invoice
 *                                            (refused while the PO total differs from the order)
 *   mark_invoice_sent {order_id}           → staff pressed MFlow's own "send to email"
 *   mark_shipped   {order_id, tracking_number, packed_by}
 *   cancel         {order_id}
 *   po_file_url    {po_id}                 → short-lived signed URL of the PO PDF
 *   refresh_catalog                         → re-reads prices/variations of the featured
 *                                             list from MFlow (searched products refresh
 *                                             themselves on resolve after 3 days)
 *
 * Deploy: in NO_VERIFY_JWT (scripts/deploy-functions.sh); the gates are here.
 * Docs: docs/weizmann-orders.md
 */

import { serve }        from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.116.0";
import { createLogger, type Logger } from "../_shared/logger.ts";
import { isStaff, jwtSub } from "../_shared/role_caller.ts";
import { constantTimeEqual } from "../_shared/constant_time.ts";
import { sendOwnerEmail } from "../_shared/email.ts";
import { claudeBody, claudeHeaders, claudeText } from "../_shared/claude.ts";
import {
  catalogLines, cleanQuery, dedupeShop, isAvailable, keywordMatches, mergeResults, mflowList, orderFrequency, parseIds,
  pickMflowMatch, SEARCH_SYSTEM, type ShopProduct, wooPrice,
} from "./search.ts";
import {
  adjustItems, adjustQuoteBody, type CatalogRow, convertBody, findDoc, matchPo, matchPoForOrder, normalisePoNumber, type OrderItem,
  poTotalMismatch, quoteBody, quoteMatches, sellNotes, validateRequest,
} from "./logic.ts";

const SUPA_URL      = Deno.env.get("SUPABASE_URL") ?? "";
const SUPA_KEY      = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const INGEST_SECRET = Deno.env.get("WEIZMANN_PO_INGEST_SECRET") ?? "";
const FORM_URL      = (Deno.env.get("WEIZMANN_FORM_URL") ?? "https://coffeeflow-thaf.vercel.app/weizmann").replace(/\/+$/, "");
const PO_EMAIL      = Deno.env.get("WEIZMANN_PO_EMAIL") ?? "info@minuto.co.il";
const BUCKET        = "weizmann-po";

const MFLOW_BASE = (Deno.env.get("MFLOW_BASE") ?? "https://my.mflow.co.il").replace(/\/+$/, "");
const MFLOW_PUB  = Deno.env.get("MFLOW_PUBLIC_KEY") ?? "";
const MFLOW_SEC  = Deno.env.get("MFLOW_SECRET_KEY") ?? "";

const CORS = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const PUBLIC_ACTIONS = new Set(["catalog", "request", "confirm", "po_upload", "search", "resolve"]);
const STAFF_ACTIONS  = new Set(["po_ingest", "assign_po", "ignore_po", "adjust_to_po", "issue_invoice", "mark_invoice_sent", "mark_shipped", "cancel", "po_file_url", "refresh_catalog"]);

// ── MFlow: 30 req/min with a penalty cooldown, so keep a 2.2 s gap ──────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;
async function mflow(path: string, opts: { method?: string; body?: unknown } = {}): Promise<{ status: number; ok: boolean; data: any }> {
  if (!MFLOW_PUB || !MFLOW_SEC) return { status: 0, ok: false, data: { message: "MFlow keys are not set" } };
  for (let attempt = 0; attempt < 3; attempt++) {
    const gap = lastCall + 2200 - Date.now();
    if (gap > 0) await sleep(gap);
    lastCall = Date.now();
    const res = await fetch(`${MFLOW_BASE}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        "x-mflow-public-key": MFLOW_PUB, "x-mflow-secret-key": MFLOW_SEC,
        "Content-Type": "application/json", "Accept": "application/json",
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data: any;
    try { data = JSON.parse(text); } catch { data = { _raw: text.slice(0, 600) }; }
    // A 429 on a WRITE is retried only because MFlow rejects it before acting.
    if (res.status === 429 && attempt < 2) { await sleep(8000); continue; }
    return { status: res.status, ok: res.ok && data?.success !== false, data };
  }
  return { status: 429, ok: false, data: { message: "rate limited" } };
}
const mflowError = (r: { status: number; data: any }) =>
  `MFlow ${r.status}: ${String(r.data?.message ?? r.data?._raw ?? "").slice(0, 300)}${r.data?.errors ? " " + JSON.stringify(r.data.errors).slice(0, 300) : ""}`;

// ── small helpers ───────────────────────────────────────────────────────────
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const shekel = (n: number) => `₪${Number(n).toLocaleString("he-IL", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}
const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
function fromBase64(b64: string): Uint8Array | null {
  try { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
  catch { return null; }
}
const emailShell = (inner: string) =>
  `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#1b2328;max-width:560px">${inner}<p style="color:#5d6b73;font-size:13px">מינוטו קפה בית קלייה ספיישלטי · אחד העם 22, רחובות</p></div>`;
const button = (href: string, label: string) =>
  `<p><a href="${esc(href)}" style="display:inline-block;background:#0f6b5c;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px">${esc(label)}</a></p>`;

// deno-lint-ignore no-explicit-any
type Supa = any;

async function loadCatalog(supabase: Supa): Promise<CatalogRow[]> {
  const { data, error } = await supabase.from("weizmann_catalog").select("*").order("sort");
  if (error) throw new Error(`catalog: ${error.message}`);
  return (data ?? []) as CatalogRow[];
}

const orderable = (r: CatalogRow) => r.active && r.variations.some((v) => v.price_inc_tax > 0);
const publicProduct = (r: CatalogRow & { image_url?: string | null; woo_id?: number | null }) => ({
  product_id: r.product_id, name: r.name, variations: r.variations.filter((v) => v.price_inc_tax > 0),
  bulk_group: r.bulk_group ?? null, bulk_min_qty: r.bulk_min_qty ?? null, bulk_price: r.bulk_price != null ? Number(r.bulk_price) : null,
  image_url: r.image_url ?? null, woo_id: r.woo_id ?? null,
});

// ── public: catalog ─────────────────────────────────────────────────────────
async function handleCatalog(supabase: Supa) {
  const all = (await loadCatalog(supabase)) as Array<CatalogRow & { featured?: boolean; image_url?: string | null; woo_id?: number | null }>;
  const rows = all.filter((r) => r.featured !== false && orderable(r));
  // Searched products someone already ordered, most often first: one tap next time.
  const { data: past } = await supabase.from("weizmann_orders").select("items").order("created_at", { ascending: false }).limit(300);
  const freq = orderFrequency(past ?? []);
  // The form adds these through resolve (fresh MFlow price), so they need a
  // woo_id and the search switch on.
  const searchOn = await searchEnabled(supabase);
  // Out of stock or hidden on the site → no quick pick. If the shop can't be
  // read, skip quick picks rather than break the form.
  const inShop = searchOn ? await loadShop(supabase).then((s) => s.ids, () => new Set<number>()) : new Set<number>();
  const extras = !searchOn ? [] : all.filter((r) => r.featured === false && r.woo_id != null && inShop.has(r.woo_id) && orderable(r) && freq.has(r.product_id))
    .sort((a, b) => (freq.get(b.product_id) ?? 0) - (freq.get(a.product_id) ?? 0)).slice(0, 12);
  return json({
    ok: true,
    products: rows.map(publicProduct),
    extras: extras.map(publicProduct),
    search_enabled: searchOn,
  });
}

// ── public: AI search over the whole shop ───────────────────────────────────
// Read at most once a minute per isolate. A missing row means on.
let searchFlag = { at: 0, on: true };
async function searchEnabled(supabase: Supa): Promise<boolean> {
  if (Date.now() - searchFlag.at < 60_000) return searchFlag.on;
  const { data } = await supabase.from("ops_profile").select("value").eq("key", "weizmann_ai_search").maybeSingle();
  searchFlag = { at: Date.now(), on: data?.value?.enabled !== false };
  return searchFlag.on;
}

// Every website product the daily sync saw in the last 3 days (a product
// removed from the site stops being seen, so it drops out on its own).
let shopCache: { at: number; rows: ShopProduct[]; lines: string; ids: Set<number> } | null = null;
async function loadShop(supabase: Supa) {
  if (shopCache && Date.now() - shopCache.at < 10 * 60_000) return shopCache;
  const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const rows: ShopProduct[] = [];
  for (let from = 0; from < 10_000; from += 1000) {
    const { data, error } = await supabase.from("woo_products")
      .select("woo_id,name,categories,sku,price,image_url,permalink,stock_status,catalog_visibility").gte("synced_at", since)
      .order("woo_id").range(from, from + 999);
    if (error) throw new Error(`woo_products: ${error.message}`);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  // In stock and visible only: the requester can't get what the shop can't sell.
  const shop = dedupeShop(rows.filter(isAvailable));
  shopCache = { at: Date.now(), rows: shop, lines: catalogLines(shop), ids: new Set(shop.map((r) => r.woo_id)) };
  return shopCache;
}

function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "unknown";
}

/** Per IP 40 calls / 10 min, all callers 800 / hour. Records the call when allowed. */
async function allowSearchCall(supabase: Supa, ip: string, kind: "search" | "resolve"): Promise<boolean> {
  const ipHash = await sha256Hex(new TextEncoder().encode(`weizmann-search:${ip}`));
  const tenMin = new Date(Date.now() - 10 * 60_000).toISOString();
  const hour   = new Date(Date.now() - 3_600_000).toISOString();
  const [{ count: mine }, { count: all }] = await Promise.all([
    supabase.from("weizmann_search_hits").select("id", { count: "exact", head: true }).eq("ip_hash", ipHash).gte("created_at", tenMin),
    supabase.from("weizmann_search_hits").select("id", { count: "exact", head: true }).gte("created_at", hour),
  ]);
  if ((mine ?? 0) >= 40 || (all ?? 0) >= 800) return false;
  await supabase.from("weizmann_search_hits").insert({ ip_hash: ipHash, kind });
  return true;
}

async function aiPick(lines: string, query: string, known: Set<number>, log: Logger): Promise<number[]> {
  if (!ANTHROPIC_KEY) return [];
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12_000);   // past this, the keyword matches alone are returned
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: claudeHeaders(ANTHROPIC_KEY), signal: ctl.signal,
      body: JSON.stringify(claudeBody({
        system: [
          { type: "text", text: SEARCH_SYSTEM },
          // The catalog block is identical between calls, so it is served from the prompt cache.
          { type: "text", text: `Catalog:\n${lines}`, cache_control: { type: "ephemeral" } },
        ],
        messages: [{ role: "user", content: `Request: ${query}` }],
        effort: "low",
      })),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) { log.warn("search.ai_failed", "Claude call failed", { status: res.status, message: String(data?.error?.message ?? "").slice(0, 200) }); return []; }
    return parseIds(claudeText(data), known);
  } catch (e) {
    log.warn("search.ai_failed", "Claude call failed", { error: e instanceof Error ? e.message : String(e) });
    return [];
  } finally { clearTimeout(timer); }
}

async function handleSearch(supabase: Supa, log: Logger, body: Record<string, unknown>, ip: string) {
  if (!(await searchEnabled(supabase))) return json({ ok: false, error: "search_off" }, 403);
  const q = cleanQuery(body.q);
  if (q.length < 2) return json({ ok: true, results: [] });
  if (!(await allowSearchCall(supabase, ip, "search"))) return json({ ok: false, error: "rate_limited" }, 429);
  const shop = await loadShop(supabase);
  const ids = mergeResults(await aiPick(shop.lines, q, shop.ids, log), keywordMatches(shop.rows, q));
  const byId = new Map(shop.rows.map((r) => [r.woo_id, r]));
  const results = ids.map((id) => byId.get(id)!).map((r) => ({ woo_id: r.woo_id, name: r.name, price: wooPrice(r.price), image_url: r.image_url }));
  log.info("search.done", "searched", { q_len: q.length, results: results.length });
  return json({ ok: true, results });
}

// ── public: resolve a website product to an orderable MFlow product ─────────
let mflowIds: { at: number; bySku: Map<string, number> } | null = null;
async function mflowIdBySku(sku: string): Promise<number | null> {
  if (!mflowIds || Date.now() - mflowIds.at > 15 * 60_000) {
    const r = await mflow("/api/v3/products/ids");
    const list = r.data?.data?.products ?? [];
    if (!r.ok || !Array.isArray(list)) return null;
    const bySku = new Map<string, number>();
    for (const p of list) if (p?.sku) bySku.set(String(p.sku).trim(), Number(p.id));
    mflowIds = { at: Date.now(), bySku };
  }
  return mflowIds.bySku.get(sku.trim()) ?? null;
}

async function findMflowProduct(wp: ShopProduct): Promise<number | null> {
  if (wp.sku) {
    const id = await mflowIdBySku(wp.sku);
    if (id) return id;
  }
  for (const term of [wp.sku, wp.name].filter(Boolean) as string[]) {
    const r = await mflow(`/api/v3/products/search?search=${encodeURIComponent(term)}&per_page=25`);
    const id = r.ok ? pickMflowMatch(mflowList(r.data), wp.sku, wp.name) : null;
    if (id) return id;
  }
  return null;
}

async function readMflowProduct(productId: number) {
  const r = await mflow(`/api/v3/products/view/${productId}`);
  const p = r.data?.data?.product ?? r.data?.data;
  if (!r.ok || !p) return { ok: false as const, error: mflowError(r) };
  const price = (x: any) => Number(x?.sell_price?.price_inc_tax ?? x?.price_inc_tax ?? 0);
  const variations = p.type === "variable"
    ? (p.variations ?? []).filter((v: any) => !v.is_inactive && !v.deleted_at).map((v: any) => ({ variation_id: Number(v.id), name: String(v.name ?? ""), price_inc_tax: price(v) }))
    : [{ variation_id: null, name: "", price_inc_tax: price(p.variations?.[0] ?? p) }];
  return { ok: true as const, type: p.type as string, unit_id: p.unit_id ?? null, variations, sellable: !p.is_inactive && !p.not_for_selling };
}

async function handleResolve(supabase: Supa, log: Logger, body: Record<string, unknown>, ip: string) {
  if (!(await searchEnabled(supabase))) return json({ ok: false, error: "search_off" }, 403);
  const wooId = Number(body.woo_id);
  if (!Number.isInteger(wooId) || wooId <= 0) return json({ ok: false, error: "invalid" }, 400);
  const shop = await loadShop(supabase);
  const wp = shop.rows.find((r) => r.woo_id === wooId);
  if (!wp) return json({ ok: false, error: "not_found" }, 404);

  // Already resolved and fresh: no MFlow call.
  const { data: cached } = await supabase.from("weizmann_catalog").select("*").eq("woo_id", wooId).limit(1).maybeSingle();
  const fresh = cached?.prices_refreshed_at && Date.now() - new Date(cached.prices_refreshed_at).getTime() < 3 * 86_400_000;
  if (cached && fresh) {
    return orderable(cached) ? json({ ok: true, product: publicProduct(cached) }) : json({ ok: false, error: "not_sellable" }, 409);
  }

  if (!(await allowSearchCall(supabase, ip, "resolve"))) return json({ ok: false, error: "rate_limited" }, 429);
  const productId = cached?.product_id ?? await findMflowProduct(wp);
  if (!productId) {
    // Tell the team once a day per product, so the SKU can be fixed in MFlow or on the site.
    // Counted BEFORE this call's own warning is logged: warn() writes at once, so
    // counting after it would find this call's row and never send.
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const { count, error: countErr } = await supabase.from("system_logs").select("id", { count: "exact", head: true })
      .eq("event", "resolve.no_mflow_match").gte("ts", dayAgo).contains("data", { woo_id: wooId });
    log.warn("resolve.no_mflow_match", "website product has no MFlow product", { woo_id: wooId, sku: wp.sku, name: wp.name });
    if (!countErr && (count ?? 0) === 0) {
      await sendOwnerEmail({
        to: PO_EMAIL, fromName: "CoffeeFlow",
        subject: `טופס ויצמן: מוצר מהאתר בלי התאמה ב־MFlow (${wp.name.slice(0, 60)})`,
        html: emailShell(`<p>מישהו/י במכון ויצמן ניסה/תה להוסיף מוצר שלא נמצאה לו התאמה ב־MFlow:</p>` +
          `<p><b>${esc(wp.name)}</b><br>מק״ט באתר: ${esc(wp.sku || "אין")}${wp.permalink ? `<br><a href="${esc(wp.permalink)}">עמוד המוצר</a>` : ""}</p>` +
          `<p>כדי שאפשר יהיה להזמין אותו, המק״ט באתר צריך להיות זהה למק״ט ב־MFlow.</p>`),
      }).catch(() => "failed");
    }
    return json({ ok: false, error: "no_mflow_match" }, 404);
  }
  const m = await readMflowProduct(productId);
  if (!m.ok) { log.warn("resolve.mflow_failed", m.error, { woo_id: wooId, product_id: productId }); return json({ ok: false, error: "mflow_failed" }, 502); }

  const fields = {
    woo_id: wooId, sku: wp.sku, image_url: wp.image_url,
    product_type: m.type, unit_id: m.unit_id, variations: m.variations, prices_refreshed_at: new Date().toISOString(),
  };
  // A product already on the curated list keeps its name, place and featured flag.
  const { data: existing } = await supabase.from("weizmann_catalog").select("product_id,active").eq("product_id", productId).maybeSingle();
  const write = existing
    ? supabase.from("weizmann_catalog").update({ ...fields, active: m.sellable ? existing.active : false }).eq("product_id", productId)
    : supabase.from("weizmann_catalog").insert({ product_id: productId, name: wp.name.slice(0, 160), sort: 500, featured: false, active: m.sellable, ...fields });
  const { error } = await write;
  if (error) throw new Error(`catalog write: ${error.message}`);
  const { data: row } = await supabase.from("weizmann_catalog").select("*").eq("product_id", productId).single();
  log.info("resolve.done", "website product resolved", { woo_id: wooId, product_id: productId, cached: !!existing });
  return orderable(row) ? json({ ok: true, product: publicProduct(row) }) : json({ ok: false, error: "not_sellable" }, 409);
}

// ── public: request ─────────────────────────────────────────────────────────
async function handleRequest(supabase: Supa, log: Logger, body: Record<string, unknown>) {
  if (typeof body.website === "string" && body.website.trim()) {   // honeypot: bots fill every field
    log.warn("request.honeypot", "honeypot filled; dropped");
    return json({ ok: true });
  }
  const v = validateRequest(body, await loadCatalog(supabase));
  if (!v.ok) return json({ ok: false, error: "invalid", fields: v.errors }, 400);
  const o = v.value;

  const dayAgo  = new Date(Date.now() - 86_400_000).toISOString();
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const [{ count: mine }, { count: all }] = await Promise.all([
    supabase.from("weizmann_orders").select("id", { count: "exact", head: true }).ilike("requester_email", o.requester_email).gte("created_at", dayAgo),
    supabase.from("weizmann_orders").select("id", { count: "exact", head: true }).gte("created_at", hourAgo),
  ]);
  if ((mine ?? 0) >= 5 || (all ?? 0) >= 60) {
    log.warn("request.rate_limited", "too many requests", { mine, all });
    return json({ ok: false, error: "rate_limited" }, 429);
  }

  const token = randomToken();
  const { data: row, error } = await supabase.from("weizmann_orders").insert({
    ...o,
    confirm_token_hash: await sha256Hex(new TextEncoder().encode(token)),
    confirm_expires_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
  }).select("id").single();
  if (error) throw new Error(`insert order: ${error.message}`);

  const link = `${FORM_URL}?confirm=${token}`;
  const lines = o.items.map((i) => `<li>${esc(i.name)}${i.variation_name ? ` · ${esc(i.variation_name)}` : ""} × ${i.qty}</li>`).join("");
  const sent = await sendOwnerEmail({
    to: o.requester_email,
    fromName: "מינוטו קפה",
    subject: "אישור הבקשה להצעת מחיר ממינוטו קפה",
    html: emailShell(
      `<p>שלום ${esc(o.requester_name)},</p><p>קיבלנו בקשה להצעת מחיר:</p><ul>${lines}</ul>` +
      `<p>סה״כ ${shekel(o.total)}${o.shipping ? ` (כולל ${shekel(o.shipping)} דמי משלוח)` : ""}.</p>` +
      `<p>כדי שנפיק את הצעת המחיר, יש לאשר את הבקשה:</p>${button(link, "אישור הבקשה")}` +
      `<p style="color:#5d6b73;font-size:13px">הקישור בתוקף ל־48 שעות. אם הבקשה לא נשלחה ממך, אפשר להתעלם מההודעה.</p>`,
    ),
  });
  log.info("request.stored", "order stored, confirm email sent", { order_id: row.id, items: o.items.length, total: o.total, email: sent });
  if (!sent.startsWith("sent")) return json({ ok: false, error: "email_failed" }, 502);
  return json({ ok: true });
}

// ── public: confirm → MFlow quotation ───────────────────────────────────────
async function handleConfirm(supabase: Supa, log: Logger, body: Record<string, unknown>) {
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!/^[0-9a-f]{64}$/.test(token)) return json({ ok: false, error: "bad_token" }, 400);
  const hash = await sha256Hex(new TextEncoder().encode(token));

  const { data: existing } = await supabase.from("weizmann_orders")
    .select("id,status,confirm_expires_at,quote_doc_no").eq("confirm_token_hash", hash).maybeSingle();
  if (!existing) return json({ ok: false, error: "bad_token" }, 404);
  if (existing.status !== "pending_confirm") {
    // A second click (mail scanners pre-open links too) is not an error.
    return json({ ok: true, already: true, status: existing.status, quote_no: existing.quote_doc_no });
  }
  if (new Date(existing.confirm_expires_at).getTime() < Date.now()) return json({ ok: false, error: "expired" }, 410);

  // Claim: only one caller moves pending_confirm → creating_quote.
  const { data: o } = await supabase.from("weizmann_orders")
    .update({ status: "creating_quote", confirmed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", existing.id).eq("status", "pending_confirm").select("*").maybeSingle();
  if (!o) return json({ ok: true, already: true });

  const r = await mflow("/api/v3/sells/create", { method: "POST", body: quoteBody(o, await loadCatalog(supabase), new Date()) });
  const sell = r.data?.data;
  if (!r.ok || !sell?.id) {
    const err = mflowError(r);
    await supabase.from("weizmann_orders").update({ status: "failed", last_error: err, updated_at: new Date().toISOString() }).eq("id", o.id);
    log.error("quote.mflow_failed", "MFlow refused the quotation", { order_id: o.id, status: r.status });
    await sendOwnerEmail({ subject: "Weizmann order: MFlow quotation failed", html: `<p>Order ${esc(o.id)} (${esc(o.requester_name)}, ${shekel(o.total)}).</p><pre>${esc(err)}</pre>` });
    return json({ ok: false, error: "quote_failed" }, 502);
  }
  const doc = findDoc(sell, "quotation");
  const uploadToken = randomToken();
  await supabase.from("weizmann_orders").update({
    status: "quote_sent", mflow_sell_id: sell.id, quote_doc_no: doc?.no ?? null, quote_doc_url: doc?.url ?? null,
    quote_sent_at: new Date().toISOString(), confirm_token_hash: null, updated_at: new Date().toISOString(), last_error: null,
    po_upload_token_hash: await sha256Hex(new TextEncoder().encode(uploadToken)),
  }).eq("id", o.id);

  const sent = await sendOwnerEmail({
    to: o.requester_email,
    fromName: "מינוטו קפה",
    subject: `הצעת מחיר ממינוטו קפה${doc?.no ? ` מספר ${doc.no}` : ""}`,
    html: emailShell(
      `<p>שלום ${esc(o.requester_name)},</p><p>הצעת המחיר מוכנה, על סך ${shekel(o.total)}.</p>` +
      (doc?.url ? button(doc.url, "להצעת המחיר (PDF)") : "") +
      `<p>לאחר הפקת הזמנת רכש, אפשר להעלות אותה כאן:</p>${button(`${FORM_URL}?po=${uploadToken}`, "העלאת הזמנת הרכש")}` +
      `<p style="color:#5d6b73;font-size:13px">או לשלוח אותה לכתובת ${esc(PO_EMAIL)}.</p>` +
      `<p>המשלוח יגיע לבניין ${esc(o.building)}, קומה ${esc(o.floor)}, חדר ${esc(o.room)}.</p>`,
    ),
  });
  log.info("quote.created", "MFlow quotation created", { order_id: o.id, sell_id: sell.id, doc_no: doc?.no, has_url: !!doc?.url, email: sent });
  return json({ ok: true, quote_no: doc?.no ?? null });
}

// ── PO intake ───────────────────────────────────────────────────────────────
const PO_PROMPT = `This is a purchase order (הזמנת רכש) that the Weizmann Institute of Science sent to Minuto Café, a coffee roastery. Answer with ONE JSON object and nothing else:
{
  "po_number":      the purchase-order number (מספר הזמנה / הזמנת רכש / PO No.), digits only, or null,
  "total":          the order's grand total including VAT, a number, or null,
  "requester_name": the person who requested or will receive the goods (מזמין / איש קשר / Requester / Deliver to), or null
}
If a value is not printed or you cannot read it, use null. Never guess.`;

async function readPo(b64: string): Promise<{ po_number: string | null; total: number | null; requester_name: string | null; raw: string }> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: claudeHeaders(ANTHROPIC_KEY),
    body: JSON.stringify(claudeBody({
      messages: [{ role: "user", content: [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } },
        { type: "text", text: PO_PROMPT },
      ] }],
      effort: "low",
    })),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Claude ${res.status}: ${j?.error?.message ?? "no body"}`);
  const raw = claudeText(j);
  let v: Record<string, unknown> = {};
  try { v = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { /* left empty */ }
  const total = typeof v.total === "number" ? v.total : Number(String(v.total ?? "").replace(/[^\d.]/g, "")) || null;
  const name = typeof v.requester_name === "string" && v.requester_name.trim() ? v.requester_name.trim().slice(0, 120) : null;
  return { po_number: normalisePoNumber(v.po_number), total, requester_name: name, raw: raw.slice(0, 2000) };
}

async function handlePoIngest(
  supabase: Supa, log: Logger, body: Record<string, unknown>, source: "upload" | "email" | "customer",
  target?: { id: string; requester_name: string; total: number },
) {
  const bytes = typeof body.data === "string" ? fromBase64(body.data) : null;
  if (!bytes || bytes.length < 5 || bytes.length > 10 * 1024 * 1024) return json({ ok: false, error: "need a PDF up to 10 MB" }, 400);
  if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) return json({ ok: false, error: "not a PDF" }, 400);

  const sha = await sha256Hex(bytes);
  const { data: dup } = await supabase.from("weizmann_pos").select("id,status,order_id,target_order_id").eq("file_sha256", sha).maybeSingle();
  if (dup) return json({ ok: true, duplicate: true, po: dup });

  const path = `${new Date().toISOString().slice(0, 7)}/${sha.slice(0, 16)}.pdf`;
  const up = await supabase.storage.from(BUCKET).upload(path, bytes, { contentType: "application/pdf", upsert: true });
  if (up.error) throw new Error(`storage: ${up.error.message}`);

  let fields = { po_number: null as string | null, total: null as number | null, requester_name: null as string | null, raw: "" };
  let extractError: string | null = null;
  try { fields = await readPo(body.data as string); }
  catch (e) { extractError = e instanceof Error ? e.message : String(e); log.error("po.extract_failed", "Claude could not read the PO", {}, e); }

  let m;
  if (target) m = matchPoForOrder(fields, target);
  else {
    const { data: open } = await supabase.from("weizmann_orders").select("id,requester_name,total").eq("status", "quote_sent");
    m = matchPo(fields, (open ?? []).map((o: any) => ({ id: o.id, requester_name: o.requester_name, total: Number(o.total) })));
  }

  // A PO number already used on another order is never matched again.
  let notes = m.notes;
  let orderId = m.order_id;
  if (orderId && fields.po_number) {
    const { data: used } = await supabase.from("weizmann_orders").select("id").eq("po_number", fields.po_number).maybeSingle();
    if (used) { orderId = null; notes = ["מספר הזמנת הרכש כבר שויך להזמנה אחרת"]; }
  }

  const { data: po, error } = await supabase.from("weizmann_pos").insert({
    source, email_from: typeof body.email_from === "string" ? body.email_from.slice(0, 200) : null,
    email_subject: typeof body.email_subject === "string" ? body.email_subject.slice(0, 300) : null,
    file_path: path, file_sha256: sha, po_number: fields.po_number, po_total: fields.total, requester_name: fields.requester_name,
    extraction: { raw: fields.raw, error: extractError, candidates: m.candidates },
    status: orderId ? "matched" : "needs_review", order_id: orderId, match_notes: notes.join(" · ") || null,
    target_order_id: target?.id ?? null,
  }).select("id,status,order_id,match_notes").single();
  if (error) throw new Error(`insert po: ${error.message}`);

  if (orderId && !(await attachPo(supabase, orderId, po.id, fields.po_number!))) {
    // The order moved on meanwhile (cancelled, or another PO won the race).
    await supabase.from("weizmann_pos").update({ status: "needs_review", order_id: null, match_notes: "ההזמנה כבר לא ממתינה להז״ר" }).eq("id", po.id);
    po.status = "needs_review"; po.order_id = null; po.match_notes = "ההזמנה כבר לא ממתינה להז״ר";
  }
  const notified = await notifyPo(supabase, { source, po_number: fields.po_number, total: fields.total, requester_name: fields.requester_name, status: po.status, order_id: po.order_id, notes: po.match_notes, target_order_id: target?.id ?? null, extract_error: extractError });
  log.info("po.ingested", po.order_id ? "PO matched to an open quote" : "PO needs review", { po_id: po.id, source, matched: !!po.order_id, candidates: m.candidates.length, notified });
  return json({ ok: true, po });
}

// Tell the office a PO arrived: attached and ready to invoice, or waiting for a check.
const SOURCE_LABEL = { customer: "המזמין/ה העלה/תה דרך הקישור", upload: "הועלתה ב־CoffeeFlow", email: "התקבלה במייל" } as const;
async function notifyPo(supabase: Supa, p: {
  source: "upload" | "email" | "customer"; po_number: string | null; total: number | null; requester_name: string | null;
  status: string; order_id: string | null; notes: string | null; target_order_id: string | null; extract_error: string | null;
}): Promise<string> {
  const orderRef = p.order_id ?? p.target_order_id;
  const { data: o } = orderRef
    ? await supabase.from("weizmann_orders").select("requester_name,total,quote_doc_no").eq("id", orderRef).maybeSingle()
    : { data: null };
  const matched = p.status === "matched" && !!p.order_id;
  const staffUrl = FORM_URL.replace(/\/weizmann$/, "/weizmann-orders");
  const row = (k: string, v: unknown) => v == null || v === "" ? "" : `<tr><td style="color:#5d6b73;padding:2px 12px 2px 0">${k}</td><td>${esc(v)}</td></tr>`;
  const html = emailShell(
    `<p><strong>${matched ? "הזמנת רכש שויכה להצעת מחיר. אפשר להפיק חשבונית מס." : "הזמנת רכש ממתינה לבדיקה."}</strong></p>` +
    `<table style="font-size:14px">` +
    row("מספר הזמנת רכש", p.po_number ?? "לא זוהה") +
    row("סכום בהז״ר", p.total != null ? shekel(p.total) : "לא זוהה") +
    row("מזמין/ה בהז״ר", p.requester_name) +
    row("הצעת מחיר", o?.quote_doc_no) +
    row("הזמנה", o ? `${o.requester_name}, ${shekel(Number(o.total))}` : null) +
    row("מקור", SOURCE_LABEL[p.source]) +
    (matched ? "" : row("סיבה", p.extract_error ? "לא הצלחנו לקרוא את הקובץ" : p.notes ?? "לא נמצאה הצעת מחיר תואמת")) +
    `</table>` + button(staffUrl, "למעקב ההזמנות"),
  );
  return await sendOwnerEmail({
    to: PO_EMAIL,
    fromName: "CoffeeFlow",
    subject: matched
      ? `הז״ר ${p.po_number} התקבלה${o?.quote_doc_no ? ` · הצעה ${o.quote_doc_no}` : ""} · מוכן לחשבונית`
      : `הז״ר ממתינה לבדיקה${p.po_number ? ` · ${p.po_number}` : ""}`,
    html,
  });
}

// ── public: the requester uploads their PO through the quote email's link ───
async function handlePoUpload(supabase: Supa, log: Logger, body: Record<string, unknown>) {
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!/^[0-9a-f]{64}$/.test(token)) return json({ ok: false, error: "bad_token" }, 400);
  const { data: o } = await supabase.from("weizmann_orders")
    .select("id,status,requester_name,total,quote_doc_no")
    .eq("po_upload_token_hash", await sha256Hex(new TextEncoder().encode(token))).maybeSingle();
  if (!o) return json({ ok: false, error: "bad_token" }, 404);
  if (["po_received", "invoicing", "invoiced", "shipped"].includes(o.status)) return json({ ok: true, already: true });
  if (o.status !== "quote_sent") return json({ ok: false, error: "closed" }, 409);

  const { count } = await supabase.from("weizmann_pos").select("id", { count: "exact", head: true }).eq("target_order_id", o.id);
  if ((count ?? 0) >= 5) return json({ ok: false, error: "rate_limited" }, 429);

  const res = await handlePoIngest(supabase, log, body, "customer", { id: o.id, requester_name: o.requester_name, total: Number(o.total) });
  const out = await res.json();
  if (!out.ok) return json({ ok: false, error: out.error === "not a PDF" ? "not_pdf" : out.error?.startsWith("need a PDF") ? "bad_file" : "error" }, res.status);
  // Tell the requester only what they need: attached, or received for a check.
  const matched = out.po?.status === "matched" && out.po?.order_id === o.id;
  if (out.duplicate && out.po?.target_order_id !== o.id && out.po?.order_id !== o.id) return json({ ok: false, error: "duplicate_other" }, 409);
  return json({ ok: true, matched, quote_no: o.quote_doc_no });
}

async function attachPo(supabase: Supa, orderId: string, poId: string, poNumber: string): Promise<boolean> {
  const { data } = await supabase.from("weizmann_orders")
    .update({ status: "po_received", po_number: poNumber, po_id: poId, po_received_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", orderId).eq("status", "quote_sent").select("id").maybeSingle();
  return !!data;
}

async function handleAssignPo(supabase: Supa, log: Logger, body: Record<string, unknown>) {
  const poId = String(body.po_id ?? ""); const orderId = String(body.order_id ?? "");
  const poNumber = normalisePoNumber(body.po_number);
  const { data: po } = await supabase.from("weizmann_pos").select("*").eq("id", poId).maybeSingle();
  if (!po || po.status === "matched") return json({ ok: false, error: "PO not found or already matched" }, 409);
  const number = poNumber ?? po.po_number;
  if (!number) return json({ ok: false, error: "need the PO number" }, 400);
  const { data: used } = await supabase.from("weizmann_orders").select("id").eq("po_number", number).maybeSingle();
  if (used) return json({ ok: false, error: "PO number already used on another order" }, 409);
  if (!(await attachPo(supabase, orderId, poId, number))) return json({ ok: false, error: "order is not waiting for a PO" }, 409);
  await supabase.from("weizmann_pos").update({ status: "matched", order_id: orderId, po_number: number }).eq("id", poId);
  log.info("po.assigned", "PO assigned by staff", { po_id: poId, order_id: orderId });
  return json({ ok: true });
}

// ── staff: PO smaller than the quote ────────────────────────────────────────
// A short lock so the quote is never rewritten while an invoice is being issued
// (or twice at once). A lock older than ADJUST_LOCK_MS is from a killed run.
const ADJUST_LOCK_MS = 5 * 60_000;
const unlockedFilter = () => `adjusting_since.is.null,adjusting_since.lt.${new Date(Date.now() - ADJUST_LOCK_MS).toISOString()}`;

async function poTotalOf(supabase: Supa, poId: string | null): Promise<number | null> {
  if (!poId) return null;
  const { data } = await supabase.from("weizmann_pos").select("po_total").eq("id", poId).maybeSingle();
  return data?.po_total == null ? null : Number(data.po_total);
}

// Off until Erez switches it on: until then only dry runs (a preview) are served.
async function adjustEnabled(supabase: Supa): Promise<boolean> {
  const { data } = await supabase.from("ops_profile").select("value").eq("key", "weizmann_po_adjust").maybeSingle();
  return data?.value?.enabled === true;
}

async function handleAdjustToPo(supabase: Supa, log: Logger, body: Record<string, unknown>, userId: string) {
  const id = String(body.order_id ?? "");
  const { data: o } = await supabase.from("weizmann_orders").select("*").eq("id", id).maybeSingle();
  if (!o || o.status !== "po_received") return json({ ok: false, error: "אפשר לעדכן רק הזמנה שהז״ר שלה התקבלה ועוד לא הופקה חשבונית" }, 409);
  const poTotal = await poTotalOf(supabase, o.po_id);
  const original = (o.items ?? []) as OrderItem[];
  const adj = adjustItems(original, body.items, poTotal);
  if (!adj.ok) return json({ ok: false, error: adj.error }, 400);
  const a = adj.value;
  const enabled = await adjustEnabled(supabase);
  const dryRun = body.dry_run === true || !enabled;

  // Read MFlow even on a dry run, so the preview also proves the lines map.
  const view = await mflow(`/api/v3/sells/view/${o.mflow_sell_id}`);
  const sell = view.data?.data?.sell ?? view.data?.data;
  if (!view.ok || !sell?.id) return json({ ok: false, error: mflowError(view) }, 502);
  if (findDoc(sell, "tax_invoice")) return json({ ok: false, error: "כבר יש חשבונית מס על המכירה ב־MFlow" }, 409);
  if (Math.abs(Number(sell.final_total) - Number(o.total)) >= 0.01) return json({ ok: false, error: `הסכום ב־MFlow (${sell.final_total}) שונה מההזמנה (${o.total}); לבדוק את ההצעה ב־MFlow` }, 409);
  const built = adjustQuoteBody(sell, original, a, sellNotes(o, o.po_number), new Date());
  if (!built.ok) return json({ ok: false, error: built.error }, 409);

  const preview = { before: { items: original, total: Number(o.total) }, after: a, po_total: poTotal };
  if (dryRun) {
    log.info("adjust.dry_run", "PO adjustment previewed", { order_id: id, from: Number(o.total), to: a.total, enabled });
    return json({ ok: true, dry_run: true, enabled, ...preview });
  }

  const now = () => new Date().toISOString();
  const { data: claimed } = await supabase.from("weizmann_orders").update({ adjusting_since: now() })
    .eq("id", id).eq("status", "po_received").eq("total", o.total).or(unlockedFilter()).select("id").maybeSingle();
  if (!claimed) return json({ ok: false, error: "ההזמנה השתנתה בינתיים; לרענן ולנסות שוב" }, 409);
  const fail = async (err: string, mflowTouched: boolean) => {
    await supabase.from("weizmann_orders").update({ adjusting_since: null, last_error: err, updated_at: now() }).eq("id", id);
    log.error("adjust.failed", "PO adjustment not applied", { order_id: id, mflow_touched: mflowTouched });
    if (mflowTouched) {
      await sendOwnerEmail({
        subject: "Weizmann order: MFlow quote update needs a look",
        html: `<p>Order ${esc(id)} (${esc(o.requester_name)}): the quotation update was sent to MFlow but the result does not match (${esc(err)}). The order still shows ${shekel(o.total)}, so the invoice button refuses until MFlow and the order agree.</p>`,
      });
    }
    return json({ ok: false, error: err }, 502);
  };

  const put = await mflow(`/api/v3/sells/update/${o.mflow_sell_id}`, { method: "PUT", body: built.body });
  if (!put.ok) return fail(mflowError(put), true);
  const after = await mflow(`/api/v3/sells/view/${o.mflow_sell_id}`);
  const sellAfter = after.data?.data?.sell ?? after.data?.data;
  if (!after.ok || !sellAfter?.id) return fail(`הצעת המחיר נשלחה ל־MFlow אבל לא נקראה אחרי העדכון: ${mflowError(after)}`, true);
  const mismatch = quoteMatches(sellAfter, a);
  if (mismatch) return fail(`הצעת המחיר ב־MFlow לא תואמת אחרי העדכון: ${mismatch}`, true);
  const doc = findDoc(sellAfter, "quotation");

  // Keep every earlier version, so the change can be read back and undone.
  const history = [...(Array.isArray(o.po_adjustments) ? o.po_adjustments : []), {
    at: now(), by: userId, po_total: poTotal,
    before: { items: original, subtotal: Number(o.subtotal), shipping: Number(o.shipping), total: Number(o.total) },
    after: a,
  }];
  const { data: saved } = await supabase.from("weizmann_orders").update({
    items: a.items, subtotal: a.subtotal, shipping: a.shipping, total: a.total, po_adjustments: history,
    quote_doc_no: doc?.no ?? o.quote_doc_no, quote_doc_url: doc?.url ?? o.quote_doc_url,
    adjusting_since: null, last_error: null, updated_at: now(),
  }).eq("id", id).eq("status", "po_received").select("id").maybeSingle();
  if (!saved) return fail(`MFlow עודכן ל־${a.total} אבל ההזמנה כבר לא באותו מצב; לבדוק ידנית`, true);
  log.info("adjust.applied", "order and MFlow quote lowered to the PO", { order_id: id, from: Number(o.total), to: a.total, po_total: poTotal });
  return json({ ok: true, dry_run: false, ...preview });
}

// ── staff: tax invoice ──────────────────────────────────────────────────────
async function handleIssueInvoice(supabase: Supa, log: Logger, body: Record<string, unknown>, userId: string) {
  const id = String(body.order_id ?? "");
  // The invoice must equal the PO. A smaller PO is settled with adjust_to_po first.
  const { data: cur } = await supabase.from("weizmann_orders").select("id,status,total,po_id").eq("id", id).maybeSingle();
  if (!cur || cur.status !== "po_received") return json({ ok: false, error: "order is not ready to invoice" }, 409);
  const poTotal = await poTotalOf(supabase, cur.po_id);
  if (poTotalMismatch(poTotal, Number(cur.total))) {
    log.warn("invoice.po_mismatch", "invoice refused: PO total differs from the order", { order_id: id, po_total: poTotal, total: Number(cur.total) });
    return json({ ok: false, error: `הסכום בהז״ר (${poTotal}) שונה מההזמנה (${cur.total}). קודם "עדכון לפי הז״ר"` }, 409);
  }
  const { data: o } = await supabase.from("weizmann_orders")
    .update({ status: "invoicing", updated_at: new Date().toISOString() })
    .eq("id", id).eq("status", "po_received").eq("total", cur.total).or(unlockedFilter()).select("*").maybeSingle();
  if (!o) return json({ ok: false, error: "order is not ready to invoice" }, 409);
  const back = async (err: string) => {
    // Safe to retry: MFlow refuses a second tax invoice on the same sale.
    await supabase.from("weizmann_orders").update({ status: "po_received", last_error: err, updated_at: new Date().toISOString() }).eq("id", id);
    log.error("invoice.failed", "tax invoice not issued", { order_id: id });
    return json({ ok: false, error: err }, 502);
  };

  const view = await mflow(`/api/v3/sells/view/${o.mflow_sell_id}`);
  const sell = view.data?.data?.sell ?? view.data?.data;
  if (!view.ok || !sell?.id) return back(mflowError(view));
  if (Math.abs(Number(sell.final_total) - Number(o.total)) >= 0.01) return back(`MFlow total ${sell.final_total} ≠ order total ${o.total}; check the quote in MFlow`);

  const conv = await mflow(`/api/v3/sells/update/${o.mflow_sell_id}`, { method: "PUT", body: convertBody(sell, sellNotes(o, o.po_number), new Date()) });
  if (!conv.ok) return back(mflowError(conv));

  const after = await mflow(`/api/v3/sells/view/${o.mflow_sell_id}`);
  const doc = findDoc(after.data?.data?.sell ?? after.data?.data ?? {}, "tax_invoice");
  await supabase.from("weizmann_orders").update({
    status: "invoiced", invoice_doc_no: doc?.no ?? null, invoice_doc_url: doc?.url ?? null,
    invoiced_at: new Date().toISOString(), invoiced_by: userId, last_error: null, updated_at: new Date().toISOString(),
  }).eq("id", id);

  // The invoice is emailed by MFlow's own "send to email" button, to the email on
  // the MFlow customer profile (Erez, 2026-12-05). The API cannot press it, so the
  // staff page asks for it and records it with mark_invoice_sent.
  log.info("invoice.issued", "MFlow tax invoice issued", { order_id: id, doc_no: doc?.no, has_url: !!doc?.url });
  return json({ ok: true, invoice_no: doc?.no ?? null, invoice_url: doc?.url ?? null });
}

async function handleMarkInvoiceSent(supabase: Supa, log: Logger, body: Record<string, unknown>, userId: string) {
  const { data } = await supabase.from("weizmann_orders")
    .update({ invoice_sent_at: new Date().toISOString(), invoice_sent_by: userId, updated_at: new Date().toISOString() })
    .eq("id", String(body.order_id ?? "")).in("status", ["invoiced", "shipped"]).is("invoice_sent_at", null).select("id").maybeSingle();
  if (!data) return json({ ok: false, error: "no issued invoice waiting to be sent on this order" }, 409);
  log.info("invoice.sent_marked", "staff sent the invoice from MFlow", { order_id: data.id });
  return json({ ok: true });
}

async function handleMarkShipped(supabase: Supa, log: Logger, body: Record<string, unknown>, userId: string) {
  const tracking = typeof body.tracking_number === "string" ? body.tracking_number.trim().slice(0, 60) : "";
  const packedBy = typeof body.packed_by === "string" ? body.packed_by.trim().slice(0, 80) : "";
  if (!tracking) return json({ ok: false, error: "need a tracking number" }, 400);
  if (!packedBy) return json({ ok: false, error: "need the packer's name" }, 400);
  const { data } = await supabase.from("weizmann_orders").update({
    status: "shipped", tracking_number: tracking, packed_by: packedBy, packed_by_user_id: userId,
    shipped_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).eq("id", String(body.order_id ?? "")).eq("status", "invoiced").select("id").maybeSingle();
  if (!data) return json({ ok: false, error: "order is not invoiced yet" }, 409);
  log.info("order.shipped", "packed and shipped", { order_id: data.id });
  return json({ ok: true });
}

async function handleCancel(supabase: Supa, log: Logger, body: Record<string, unknown>) {
  const { data } = await supabase.from("weizmann_orders").update({ status: "cancelled", confirm_token_hash: null, updated_at: new Date().toISOString() })
    .eq("id", String(body.order_id ?? "")).in("status", ["pending_confirm", "quote_sent", "po_received", "failed"]).select("id,mflow_sell_id").maybeSingle();
  if (!data) return json({ ok: false, error: "this order can no longer be cancelled here" }, 409);
  log.info("order.cancelled", "order cancelled", { order_id: data.id, had_quote: !!data.mflow_sell_id });
  // The MFlow quotation, if any, stays in MFlow; close it there if needed.
  return json({ ok: true, mflow_quote_left_open: !!data.mflow_sell_id });
}

async function handlePoFileUrl(supabase: Supa, body: Record<string, unknown>) {
  const { data: po } = await supabase.from("weizmann_pos").select("file_path").eq("id", String(body.po_id ?? "")).maybeSingle();
  if (!po) return json({ ok: false, error: "not found" }, 404);
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(po.file_path, 300);
  if (error) throw new Error(error.message);
  return json({ ok: true, url: data.signedUrl });
}

async function handleRefreshCatalog(supabase: Supa, log: Logger) {
  const rows = (await loadCatalog(supabase)) as Array<CatalogRow & { featured?: boolean }>;
  const results: Record<string, string> = {};
  // The featured list only: searched products refresh themselves on resolve,
  // and MFlow's 30 req/min would make a whole-shop pass outlive the function.
  for (const row of rows.filter((r) => r.active && r.featured !== false)) {
    const m = await readMflowProduct(row.product_id);
    if (!m.ok) { results[row.product_id] = m.error; continue; }
    await supabase.from("weizmann_catalog").update({
      product_type: m.type, unit_id: m.unit_id, variations: m.variations,
      active: m.sellable ? row.active : false, prices_refreshed_at: new Date().toISOString(),
    }).eq("product_id", row.product_id);
    results[row.product_id] = `${m.variations.length} variations`;
  }
  log.info("catalog.refreshed", "prices re-read from MFlow", { products: Object.keys(results).length });
  return json({ ok: true, results });
}

// ── router ──────────────────────────────────────────────────────────────────
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: CORS });
  if (req.method !== "POST")    return json({ ok: false, error: "POST only" }, 405);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ ok: false, error: "Invalid JSON body" }, 400); }
  const action = String(body.action ?? "");
  if (!PUBLIC_ACTIONS.has(action) && !STAFF_ACTIONS.has(action)) return json({ ok: false, error: `Unknown action "${action}"` }, 400);

  // Who is calling. Public actions need nobody; the Apps Script proves itself
  // with the shared secret; everything else needs a staff token.
  let userId: string | null = null;
  let viaScript = false;
  if (!PUBLIC_ACTIONS.has(action)) {
    const secret = req.headers.get("x-po-ingest-secret") ?? "";
    viaScript = action === "po_ingest" && !!INGEST_SECRET && !!secret && constantTimeEqual(secret, INGEST_SECRET);
    if (!viaScript) {
      if (!(await isStaff(req))) return json({ ok: false, error: "unauthorised" }, 401);
      const token = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? "";
      userId = jwtSub(token);
      if (!userId && action !== "refresh_catalog") return json({ ok: false, error: "sign in as a person to do this" }, 403);
    }
  }

  const log = createLogger("weizmann-orders");
  const supabase = createClient(SUPA_URL, SUPA_KEY);
  try {
    let res: Response;
    switch (action) {
      case "catalog":         res = await handleCatalog(supabase); break;
      case "search":          res = await handleSearch(supabase, log, body, clientIp(req)); break;
      case "resolve":         res = await handleResolve(supabase, log, body, clientIp(req)); break;
      case "request":         res = await handleRequest(supabase, log, body); break;
      case "confirm":         res = await handleConfirm(supabase, log, body); break;
      case "po_upload":       res = await handlePoUpload(supabase, log, body); break;
      case "po_ingest":       res = await handlePoIngest(supabase, log, body, viaScript ? "email" : "upload"); break;
      case "assign_po":       res = await handleAssignPo(supabase, log, body); break;
      case "ignore_po":       await supabase.from("weizmann_pos").update({ status: "ignored" }).eq("id", String(body.po_id ?? "")).neq("status", "matched");
                              res = json({ ok: true }); break;
      case "adjust_to_po":    res = await handleAdjustToPo(supabase, log, body, userId!); break;
      case "issue_invoice":   res = await handleIssueInvoice(supabase, log, body, userId!); break;
      case "mark_invoice_sent": res = await handleMarkInvoiceSent(supabase, log, body, userId!); break;
      case "mark_shipped":    res = await handleMarkShipped(supabase, log, body, userId!); break;
      case "cancel":          res = await handleCancel(supabase, log, body); break;
      case "po_file_url":     res = await handlePoFileUrl(supabase, body); break;
      default:                res = await handleRefreshCatalog(supabase, log);
    }
    await log.finish(res.status < 400 ? "success" : "error", { action, status: res.status });
    return res;
  } catch (e) {
    log.error("unhandled", "weizmann-orders failed", { action }, e);
    await log.finish("error", { action });
    return json({ ok: false, error: e instanceof Error ? e.message : String(e), run_id: log.runId }, 500);
  }
});
