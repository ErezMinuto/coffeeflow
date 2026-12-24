// The strategist's "hands" (Phase 2): read a page's editable fields and FILE
// PROPOSALS for changes. Nothing here writes to the live site — a proposal
// waits in the owner's approvals inbox; approving it runs handle-seo-chat's
// read → back up → write → log path, and it can be undone from there.
//
// Off switch and cap: ops_profile key 'seo_site_proposals' =
//   { "enabled": true, "max_per_run": 6 }   (missing or enabled:false → no proposals)

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.116.0'
import { proposeChange } from '../_shared/site_change_log.ts'
import {
  cleanFaq, readPost, readProduct, readProductStatus, readRedirect, readSeoMeta, readTermDescription, siteEnv, type SeoMeta, type SiteEnv,
} from '../_shared/site_io.ts'
import { pageKey } from './seo_audit_analysis.ts'
import { CHANGED_PAGE_RULE, isChangedTarget, readChangedPages } from './changed_pages.ts'
import {
  CATEGORY_TEXT_WORDS, classifyUrl, cleanCategoryText, insertLink, proposalReason, seoProblems, visibleWords, hasWideDash, WIDE_DASH_RULE, PRODUCT_TEXT_WORDS, SHORT_TEXT_WORDS, faqProblems, numbersNotInCatalog, PRICE_IN_TEXT, PRICE_RULE,
  appendSection, carryOverSection, mergeEvidence, categoryTextShapeProblems, guidePageTextProblems, pageGuideWords, GUIDE_MIN_WORDS, CATEGORY_INTRO_WORDS } from './seo_site_logic.ts'

interface Ctx { runId: string }

type Resolved =
  | { kind: 'category'; id: number; name: string; url: string }
  | { kind: 'product'; id: number; name: string; url: string }
  | { kind: 'post'; id: number; name: string; url: string }

/** A minuto.co.il address → the WordPress / WooCommerce object behind it. */
async function resolve(url: string): Promise<Resolved | { error: string }> {
  const t = classifyUrl(url)
  if (!t) return { error: 'use the address of a product category, a product or a blog post on minuto.co.il' }
  const env = siteEnv()
  const json = async (u: string) => { const r = await env.fetchFn(u, { headers: { 'User-Agent': 'MinutoStrategist/1.0' } }); return r.ok ? await r.json() : null }
  if (t.kind === 'category') {
    const rows = await json(`${env.wpUrl}/wp-json/wp/v2/product_cat?slug=${encodeURIComponent(t.slug)}&_fields=id,name,link`) as Array<{ id: number; name: string; link: string }> | null
    const path = (l: string) => { try { return decodeURIComponent(new URL(l).pathname).replace(/\/?$/, '/') } catch { return '' } }
    const hit = (rows ?? []).find((r) => path(r.link) === t.path) ?? (rows?.length === 1 ? rows[0] : undefined)
    return hit ? { kind: 'category', id: hit.id, name: hit.name, url: hit.link } : { error: `no product category at ${t.path}` }
  }
  if (t.kind === 'post') {
    const rows = await json(`${env.wpUrl}/wp-json/wp/v2/posts?slug=${encodeURIComponent(t.slug)}&_fields=id,link,title`) as Array<{ id: number; link: string; title: { rendered: string } }> | null
    return rows?.[0] ? { kind: 'post', id: rows[0].id, name: rows[0].title?.rendered ?? '', url: rows[0].link } : { error: `no published blog post with slug ${t.slug}` }
  }
  const rows = await json(`${env.wpUrl}/wp-json/wp/v2/product?slug=${encodeURIComponent(t.slug)}&_fields=id,link,title`) as Array<{ id: number; link: string; title: { rendered: string } }> | null
  return rows?.[0] ? { kind: 'product', id: rows[0].id, name: rows[0].title?.rendered ?? '', url: rows[0].link } : { error: `no published product with slug ${t.slug}` }
}

export async function settings(supabase: Db): Promise<{ enabled: boolean; max: number }> {
  const { data } = await supabase.from('ops_profile').select('value').eq('key', 'seo_site_proposals').maybeSingle()
  const v = (data?.value ?? {}) as { enabled?: unknown; max_per_run?: unknown }
  const max = Number(v.max_per_run)
  return { enabled: v.enabled === true, max: Number.isFinite(max) && max > 0 ? Math.min(max, 20) : 6 }
}

const requester = (ctx: Ctx) => `strategist run ${ctx.runId}`

// deno-lint-ignore no-explicit-any
type Db = { from(table: string): any }

/**
 * Refuses when switched off, when the batch would take this run over its cap,
 * when a proposal for any of the targets is already waiting, or when any of
 * the pages was already changed (changed_pages.ts). The whole
 * batch is checked at once, so several proposals filed by one call count
 * together against the cap.
 */
export async function gate(supabase: Db, ctx: Ctx, targets: Array<{ target_type: string; target_id: number }>): Promise<string | null> {
  const s = await settings(supabase)
  if (!s.enabled) return 'site proposals are switched off (ops_profile seo_site_proposals.enabled is not true): report the change in the brief instead'
  const { count } = await supabase.from('site_change_log').select('id', { count: 'exact', head: true }).eq('requested_by', requester(ctx))
  if ((count ?? 0) + targets.length > s.max) return `this run may file at most ${s.max} proposals (already ${count ?? 0}, this call adds ${targets.length}): keep the most valuable ones`
  for (const t of targets) {
    const { data: open } = await supabase.from('site_change_log').select('id').eq('target_type', t.target_type).eq('target_id', t.target_id).in('status', ['proposed', 'queued']).limit(1)
    if (open?.length) return `a change for this ${t.target_type} is already waiting (for approval or for the weekly release: ${open[0].id}); do not file another`
  }
  try {
    const changed = await readChangedPages(supabase)
    const hit = targets.find((t) => isChangedTarget(changed, t.target_type, t.target_id))
    if (hit) return `${hit.target_type} ${hit.target_id}: ${CHANGED_PAGE_RULE}`
  } catch (e) {
    return `could not check which pages were already changed (${e instanceof Error ? e.message : String(e)}), so nothing is filed`
  }
  return null
}

const today = () => new Date().toISOString().slice(0, 10)

/** What the catalog says about a product: the only source of facts for its description and FAQ. */
async function productFacts(env: SiteEnv, id: number): Promise<{ name: string; short_description: string; description: string; attributes: Array<{ name: string; options: string[] }>; categories: string[]; faq: Array<{ q: string; a: string }> }> {
  const base = await readProduct(env, id)
  const r = await env.fetchFn(`${env.wpUrl}/wp-json/wc/v3/products/${id}?_fields=short_description,attributes,categories`, { headers: { Authorization: 'Basic ' + btoa(`${env.wooKey}:${env.wooSecret}`) }, redirect: 'manual' })
  const j = r.ok ? await r.json() as { short_description?: string; attributes?: Array<{ name?: string; options?: string[] }>; categories?: Array<{ name?: string }> } : {}
  if (!r.ok) await r.body?.cancel()
  return {
    name: base.name, description: base.description, faq: base.faq, short_description: String(j.short_description ?? ''),
    attributes: (j.attributes ?? []).map((a) => ({ name: String(a.name ?? ''), options: (a.options ?? []).map(String) })),
    categories: (j.categories ?? []).map((c) => String(c.name ?? '')),
  }
}

const catalogText = (f: Awaited<ReturnType<typeof productFacts>>) =>
  [f.name, f.short_description, f.description, ...f.attributes.flatMap((a) => [a.name, ...a.options]), ...f.categories, ...f.faq.flatMap((p) => [p.q, p.a])].join(' \n ')

// ── read_site_fields ────────────────────────────────────────────────────────
async function readSiteFields(input: { url?: string }) {
  const r = await resolve(String(input?.url ?? ''))
  if ('error' in r) return r
  const env = siteEnv()
  if (r.kind === 'category') {
    const [seo, term, guide] = await Promise.all([readSeoMeta(env, 'product_cat', r.id), readTermDescription(env, r.id), categoryGuideWords(env, r.url)])
    return { type: 'category', id: r.id, name: r.name, url: r.url, seo: seo.meta, category_text_html: term.description, category_text_words: visibleWords(term.description),
      guide_words: guide,
      note: "seo fields '' = no custom value (Rank Math template). category_text is the text shown on the category page: its first paragraph above the products, the rest under them." +
        (guide >= GUIDE_MIN_WORDS ? ` This page also has a ${guide}-word guide at the bottom, so category_text may only be one short intro paragraph (${CATEGORY_INTRO_WORDS.min}-${CATEGORY_INTRO_WORDS.max} words).` : '') }
  }
  if (r.kind === 'product') {
    const [seo, st, facts] = await Promise.all([readSeoMeta(env, 'post', r.id), readProductStatus(env, r.id), productFacts(env, r.id)])
    return { type: 'product', id: r.id, name: r.name, url: r.url, seo: seo.meta, status: st.status,
      description_html: facts.description, description_words: visibleWords(facts.description), faq: facts.faq,
      catalog: { short_description: facts.short_description, attributes: facts.attributes, categories: facts.categories },
      note: 'description_html and faq are what the product page shows now. A new description or FAQ may state only facts found here (name, short_description, description, attributes, categories, faq): every number in the new text must appear in this data.' }
  }
  const [seo, p] = await Promise.all([readSeoMeta(env, 'post', r.id), readPost(env, r.id)])
  return { type: 'post', id: r.id, name: p.title, url: r.url, seo: seo.meta, words: visibleWords(p.content),
    links_out: [...p.content.matchAll(/<a\s[^>]*href\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 60) }
}

/** Words of the guide the theme shows at the bottom of a category page (0 when none or unreadable). */
async function categoryGuideWords(env: SiteEnv, url: string): Promise<number> {
  try {
    const res = await env.fetchFn(url, { headers: { 'User-Agent': 'MinutoStrategist/1.0' } })
    if (!res.ok) { await res.body?.cancel(); return 0 }
    return pageGuideWords(await res.text())
  } catch { return 0 }
}

// ── propose_site_change ─────────────────────────────────────────────────────
async function proposeSiteChange(supabase: SupabaseClient, ctx: Ctx, input: Record<string, unknown>) {
  const r = await resolve(String(input?.url ?? ''))
  if ('error' in r) return r
  const why = String(input.reason ?? '').trim(), expected = String(input.expected_result ?? '').trim()
  if (why.length < 20 || expected.length < 10) return { error: 'reason (the evidence, with numbers) and expected_result (what should move, by how much) are required' }
  const reason = proposalReason({ reason: why, expected_result: expected, check_after_days: Number(input.check_after_days ?? 28), today: today() })
  const env = siteEnv()
  const planned: Array<{ target_type: 'seo_meta' | 'term_seo_meta' | 'term_description' | 'product_status' | 'product_description' | 'product_faq' | 'product_short_description'; after: unknown; before: unknown }> = []

  if (input.seo !== undefined) {
    const seo = (input.seo ?? {}) as Record<string, unknown>
    const problems = seoProblems(seo)
    if (problems.length) return { error: `seo: ${problems.join('; ')}` }
    const fields: SeoMeta = {}
    for (const k of ['title', 'description', 'focus_keyword'] as const) if (typeof seo[k] === 'string') fields[k] = (seo[k] as string).trim()
    const cur = (await readSeoMeta(env, r.kind === 'category' ? 'product_cat' : 'post', r.id)).meta
    const changed = Object.fromEntries(Object.entries(fields).filter(([k, v]) => cur[k as keyof typeof cur] !== v))
    if (!Object.keys(changed).length) return { error: 'seo: the proposed values are what the page already has' }
    planned.push({ target_type: r.kind === 'category' ? 'term_seo_meta' : 'seo_meta', after: changed, before: Object.fromEntries(Object.keys(changed).map((k) => [k, cur[k as keyof typeof cur]])) })
  }
  if (input.category_text !== undefined) {
    if (r.kind !== 'category') return { error: 'category_text is only for product category addresses' }
    if (hasWideDash(String(input.category_text ?? ''))) return { error: `category_text: ${WIDE_DASH_RULE}` }
    if (PRICE_IN_TEXT.test(String(input.category_text ?? ''))) return { error: `category_text: ${PRICE_RULE}` }
    const c = cleanCategoryText(String(input.category_text ?? ''))
    // A page with a guide at the bottom takes only a short intro (checked first:
    // the usual 120-word minimum does not apply there).
    const guide = await categoryGuideWords(env, r.url)
    const guideProblems = guidePageTextProblems(c.html, guide)
    if (guideProblems.length) return { error: `category_text: ${guideProblems.join('; ')}` }
    if (guide < GUIDE_MIN_WORDS && (c.words < CATEGORY_TEXT_WORDS.min || c.words > CATEGORY_TEXT_WORDS.max)) return { error: `category_text has ${c.words} words; write between ${CATEGORY_TEXT_WORDS.min} and ${CATEGORY_TEXT_WORDS.max}` }
    const cur = (await readTermDescription(env, r.id)).description
    if (cur.trim() === c.html) return { error: 'category_text is what the page already has' }
    const shape = guide >= GUIDE_MIN_WORDS ? [] : categoryTextShapeProblems(c.html, visibleWords(cur))
    if (shape.length) return { error: `category_text: ${shape.join('; ')}` }
    planned.push({ target_type: 'term_description', after: c.html, before: cur })
  }
  if (input.product_status !== undefined) {
    if (r.kind !== 'product') return { error: 'product_status is only for product addresses' }
    const st = String(input.product_status)
    if (!['publish', 'draft'].includes(st)) return { error: 'product_status must be publish or draft' }
    const cur = (await readProductStatus(env, r.id)).status
    if (cur === st) return { error: `the product is already ${st}` }
    planned.push({ target_type: 'product_status', after: st, before: cur })
  }
  if (input.product_description !== undefined || input.product_faq !== undefined || input.product_short_description !== undefined) {
    if (r.kind !== 'product') return { error: 'product_description, product_short_description and product_faq are only for product addresses' }
    const facts = await productFacts(env, r.id)
    const catalog = catalogText(facts)
    if (input.product_description !== undefined) {
      const raw = String(input.product_description ?? '')
      if (hasWideDash(raw)) return { error: `product_description: ${WIDE_DASH_RULE}` }
      if (PRICE_IN_TEXT.test(raw)) return { error: `product_description: ${PRICE_RULE}` }
      const c = cleanCategoryText(raw)
      if (c.words < PRODUCT_TEXT_WORDS.min || c.words > PRODUCT_TEXT_WORDS.max) return { error: `product_description has ${c.words} words; write between ${PRODUCT_TEXT_WORDS.min} and ${PRODUCT_TEXT_WORDS.max}` }
      const extra = numbersNotInCatalog(c.html, catalog)
      if (extra.length) return { error: `product_description states numbers the catalog does not have (${extra.join(', ')}): use only facts from read_site_fields, or leave the figure out` }
      if (facts.description.trim() === c.html) return { error: 'product_description is what the page already has' }
      planned.push({ target_type: 'product_description', after: c.html, before: facts.description })
    }
    if (input.product_short_description !== undefined) {
      const raw = String(input.product_short_description ?? '')
      if (hasWideDash(raw)) return { error: `product_short_description: ${WIDE_DASH_RULE}` }
      if (PRICE_IN_TEXT.test(raw)) return { error: `product_short_description: ${PRICE_RULE}` }
      const c = cleanCategoryText(raw)
      if (c.words < SHORT_TEXT_WORDS.min || c.words > SHORT_TEXT_WORDS.max) return { error: `product_short_description has ${c.words} words; write between ${SHORT_TEXT_WORDS.min} and ${SHORT_TEXT_WORDS.max}` }
      const extra = numbersNotInCatalog(c.html, catalog)
      if (extra.length) return { error: `product_short_description states numbers the catalog does not have (${extra.join(', ')}): use only facts from read_site_fields, or leave the figure out` }
      if (facts.short_description.trim() === c.html) return { error: 'product_short_description is what the page already has' }
      planned.push({ target_type: 'product_short_description', after: c.html, before: facts.short_description })
    }
    if (input.product_faq !== undefined) {
      const problems = faqProblems(input.product_faq)
      if (problems.length) return { error: `product_faq: ${problems.join('; ')}` }
      const faq = cleanFaq(input.product_faq)
      const extra = numbersNotInCatalog(faq.map((p) => `${p.q} ${p.a}`).join(' '), catalog)
      if (extra.length) return { error: `product_faq states numbers the catalog does not have (${extra.join(', ')}): use only facts from read_site_fields, or leave the figure out` }
      if (JSON.stringify(faq) === JSON.stringify(facts.faq)) return { error: 'product_faq is what the page already has' }
      planned.push({ target_type: 'product_faq', after: faq, before: facts.faq })
    }
  }
  if (!planned.length) return { error: 'nothing to propose: give seo, category_text, product_status, product_description, product_short_description and/or product_faq' }

  const blocked = await gate(supabase, ctx, planned.map((p) => ({ target_type: p.target_type, target_id: r.id })))
  if (blocked) return { error: blocked, filed: [] }
  const filed: Array<{ id: string; target_type: string }> = []
  for (const p of planned) {
    const row = await proposeChange({ target_type: p.target_type, target_id: r.id, target_url: r.url, target_title: r.name, after: p.after, source_fn: 'strategist-brain', requested_by: requester(ctx), reason })
    filed.push({ id: row.id, target_type: p.target_type })
  }
  return { ok: true, filed, note: 'Filed as proposals in the owner\'s approvals inbox. Nothing changes on the site until the owner approves; every approved change can be undone.', current_values: planned.map((p) => ({ target_type: p.target_type, before: p.before })) }
}

// ── propose_internal_link ───────────────────────────────────────────────────
async function proposeInternalLink(supabase: SupabaseClient, ctx: Ctx, input: Record<string, unknown>) {
  const post = await resolve(String(input?.post_url ?? ''))
  if ('error' in post) return post
  if (post.kind !== 'post') return { error: 'post_url must be a blog post' }
  const target = classifyUrl(String(input?.target_url ?? ''))
  if (!target) return { error: 'target_url must be a product category, product or blog post on minuto.co.il' }
  const why = String(input.reason ?? '').trim(), expected = String(input.expected_result ?? '').trim()
  if (why.length < 20 || expected.length < 10) return { error: 'reason and expected_result are required' }
  const env = siteEnv()
  const targetRes = await env.fetchFn(String(input.target_url), { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'MinutoStrategist/1.0' } })
  await targetRes.body?.cancel()
  if (targetRes.status !== 200) return { error: `target_url answers ${targetRes.status}, not 200: link only to live pages` }
  const p = await readPost(env, post.id)
  const res = insertLink(p.content, String(input.anchor_text ?? ''), String(input.target_url))
  if ('error' in res) return res
  const blocked = await gate(supabase, ctx, [{ target_type: 'post_content', target_id: post.id }])
  if (blocked) return { error: blocked }
  const row = await proposeChange({
    target_type: 'post_content', target_id: post.id, target_url: post.url, target_title: p.title, after: { content: res.html },
    source_fn: 'strategist-brain', requested_by: requester(ctx),
    reason: proposalReason({ reason: `Internal link "${String(input.anchor_text).trim()}" → ${decodeURI(String(input.target_url))}. ${why}`, expected_result: expected, check_after_days: Number(input.check_after_days ?? 28), today: today() }),
  })
  return { ok: true, filed: [{ id: row.id, target_type: 'post_content' }], note: 'Filed in the owner\'s approvals inbox; only the link is added, the rest of the post is unchanged.' }
}

// ── propose_merge (cannibalization) ─────────────────────────────────────────
/** An ILIKE pattern that matches exactly this text, case-insensitive (Search Console upper-cases %XX in URLs, WordPress lower-cases them). */
const likeExact = (t: string) => t.replace(/[%_\\]/g, (c) => '\\' + c)

async function mergeEnabled(supabase: Db): Promise<boolean> {
  const { data } = await supabase.from('ops_profile').select('value').eq('key', 'seo_merge_proposals').maybeSingle()
  return (data?.value as { enabled?: unknown } | null)?.enabled === true
}

/**
 * Files ONE merge as a bundle of proposals the owner approves, rejects and
 * undoes together: (1) optional section carried over into the page that stays
 * (a blog post), (2) a 301 from the retired post to it, (3) the retired post
 * taken offline. Proof is required from Search Console: both pages split the
 * search in the latest 28-day window, and the retired post is not the stronger.
 */
async function proposeMerge(supabase: SupabaseClient, ctx: Ctx, input: Record<string, unknown>) {
  if (!(await mergeEnabled(supabase))) return { error: 'merges are switched off (ops_profile seo_merge_proposals.enabled is not true): use propose_site_change (retitle the weaker page) and propose_internal_link instead, or report the merge in the brief' }
  const query = String(input.query ?? '').trim()
  if (!query) return { error: 'query (the search the two pages split) is required' }
  const why = String(input.reason ?? '').trim(), expected = String(input.expected_result ?? '').trim()
  if (why.length < 20 || expected.length < 10) return { error: 'reason (the evidence, with numbers) and expected_result (what should move, by how much) are required' }
  const [loser, winner] = await Promise.all([resolve(String(input.retire_url ?? '')), resolve(String(input.keep_url ?? ''))])
  if ('error' in loser) return { error: `retire_url: ${loser.error}` }
  if ('error' in winner) return { error: `keep_url: ${winner.error}` }
  if (loser.kind !== 'post') return { error: 'retire_url must be a blog post: products and categories are never merged away (variants of a product are real products)' }
  if (loser.id === winner.id && loser.kind === winner.kind) return { error: 'retire_url and keep_url are the same page' }
  // A merge is a recommendation about both pages, even when only one is edited.
  const changed = await readChangedPages(supabase)
  for (const [name, p] of [['retire_url', loser], ['keep_url', winner]] as const) {
    if (isChangedTarget(changed, p.kind === 'category' ? 'term_description' : 'post_content', p.id)) return { error: `${name}: ${CHANGED_PAGE_RULE}` }
  }

  // Proof: the latest 28-day window of Search Console per search + page.
  const { data: ends } = await supabase.from('gsc_query_page').select('period_end').eq('period_days', 28).order('period_end', { ascending: false }).limit(1)
  const end = ends?.[0]?.period_end
  if (!end) return { error: 'no Search Console per-page window to check the evidence against' }
  const { data: qRows } = await supabase.from('gsc_query_page').select('page, clicks, impressions, position').eq('period_days', 28).eq('period_end', end).ilike('query', likeExact(query)).limit(500)
  const ev = mergeEvidence(qRows ?? [], pageKey(loser.url), pageKey(winner.url), pageKey)
  if ('error' in ev) return { error: ev.error }
  const { data: allLoser } = await supabase.from('gsc_query_page').select('clicks, impressions').eq('period_days', 28).eq('period_end', end).ilike('page', likeExact(loser.url)).limit(2000)
  const loserTotal = (allLoser ?? []).reduce((a: { clicks: number; impressions: number }, r: { clicks: number; impressions: number }) => ({ clicks: a.clicks + (Number(r.clicks) || 0), impressions: a.impressions + (Number(r.impressions) || 0) }), { clicks: 0, impressions: 0 })

  const env = siteEnv()
  const lp = await readPost(env, loser.id)
  if (lp.status !== 'publish') return { error: `the post to retire is ${lp.status}, not published` }
  let existing: string | null
  try { existing = (await readRedirect(env, loser.url)).target } catch (e) { return { error: (e as Error).message } }
  if (existing) return { error: `the post to retire already redirects to ${decodeURI(existing)}` }
  const wr = await env.fetchFn(winner.url, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'MinutoStrategist/1.0' } })
  await wr.body?.cancel()
  if (wr.status !== 200) return { error: `keep_url answers ${wr.status}, not 200: merge only into a live page` }

  type Step = { target_type: 'post_content' | 'redirect' | 'post_status'; target_id: number; target_url: string; target_title: string; after: unknown; before: unknown }
  const steps: Step[] = []
  if (input.carry_over_html !== undefined && String(input.carry_over_html).trim()) {
    if (winner.kind !== 'post') return { error: 'carry_over_html can only be added to a blog post; for a category, merge without it (category text goes through propose_site_change)' }
    const sec = carryOverSection(String(input.carry_over_html))
    if ('error' in sec) return { error: sec.error }
    const wp = await readPost(env, winner.id)
    steps.push({ target_type: 'post_content', target_id: winner.id, target_url: winner.url, target_title: wp.title, after: { content: appendSection(wp.content, sec.html) }, before: { content_words: visibleWords(wp.content) } })
  }
  steps.push({ target_type: 'redirect', target_id: loser.id, target_url: loser.url, target_title: lp.title, after: winner.url, before: null })
  steps.push({ target_type: 'post_status', target_id: loser.id, target_url: loser.url, target_title: lp.title, after: 'draft', before: 'publish' })

  const blocked = await gate(supabase, ctx, steps.map((st) => ({ target_type: st.target_type, target_id: st.target_id })))
  if (blocked) return { error: blocked, filed: [] }
  const evidence = `"${query}" (${ev.total} impressions, 28 days to ${end}) is split: the page kept has ${ev.winner.impressions} impressions, ${ev.winner.clicks} clicks, position ${ev.winner.position ?? '-'}; the post retired has ${ev.loser.impressions} impressions, ${ev.loser.clicks} clicks, position ${ev.loser.position ?? '-'} (all its searches: ${loserTotal.clicks} clicks, ${loserTotal.impressions} impressions).`
  const reason = proposalReason({ reason: `Merge ${decodeURI(loser.url)} into ${decodeURI(winner.url)}. ${evidence} ${why}`, expected_result: expected, check_after_days: Number(input.check_after_days ?? 42), today: today() })
  const bundleId = crypto.randomUUID()
  const filed: Array<{ id: string; target_type: string; step: number }> = []
  for (const [i, st] of steps.entries()) {
    const row = await proposeChange({ target_type: st.target_type, target_id: st.target_id, target_url: st.target_url, target_title: st.target_title, after: st.after, source_fn: 'strategist-brain', requested_by: requester(ctx), reason, bundle_id: bundleId, bundle_seq: i + 1 })
    filed.push({ id: row.id, target_type: st.target_type, step: i + 1 })
  }
  return { ok: true, bundle_id: bundleId, filed, evidence, note: 'Filed as ONE merge in the owner\'s approvals inbox: approved, rejected and undone together. Nothing changes on the site before the owner approves.' }
}

export const SEO_SITE_TOOL_DEFS = [
  {
    name: 'read_site_fields',
    description: 'Read what can be changed on ONE page before proposing a change: for a product category its Rank Math title/description/focus keyword and the text shown on the category page (with word count); for a product its Rank Math fields, status, the description and FAQ the page shows now (with word count) and the catalog facts (short description, attributes, categories) a new description may use; for a blog post its Rank Math fields, word count and the links it already has.',
    input_schema: { type: 'object', properties: { url: { type: 'string', description: 'full minuto.co.il address of a product category, product or blog post' } }, required: ['url'] },
  },
  {
    name: 'propose_site_change',
    description: 'FILE A PROPOSAL (the owner approves or rejects it in the dashboard; nothing changes on the site before that, and every approved change can be undone). Call read_site_fields first. Give any of: seo {title 15–65 chars, description 70–160 chars, focus_keyword} (category, product or post), category_text (category only: the HTML shown on the category page, 120–900 words, Hebrew, facts ONLY from the catalog and the data you read — never invent origins, prices or claims; open with ONE intro <p> of 15–50 words, which is shown above the products, then <h2> sections, which are shown under them; at most 20% longer than the current text; when read_site_fields reports a guide_words guide at the bottom, ONLY the 15–50 word intro paragraph), product_status (publish|draft, product only), product_description (product only: the HTML of the product page description, 150–700 words, Hebrew; simple tags p/h2/h3/ul/li/strong only; facts ONLY from read_site_fields: every number must appear in the product catalog data), product_short_description (product only: the short text next to the price, 8–80 words, same fact rule), product_faq (product only: 3–8 {q, a} pairs in plain Hebrew, replacing the whole FAQ of the page; same fact rule). reason = the evidence with numbers; expected_result = what should move and by how much; check_after_days (default 28). At most a few per run, money first.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        seo: { type: 'object', properties: { title: { type: 'string' }, description: { type: 'string' }, focus_keyword: { type: 'string' } } },
        category_text: { type: 'string' },
        product_status: { type: 'string', enum: ['publish', 'draft'] },
        product_description: { type: 'string' },
        product_short_description: { type: 'string' },
        product_faq: { type: 'array', items: { type: 'object', properties: { q: { type: 'string' }, a: { type: 'string' } }, required: ['q', 'a'] } },
        reason: { type: 'string' },
        expected_result: { type: 'string' },
        check_after_days: { type: 'number' },
      },
      required: ['url', 'reason', 'expected_result'],
    },
  },
  {
    name: 'propose_internal_link',
    description: 'FILE A PROPOSAL to add ONE internal link inside an existing blog post: code wraps the first plain-text occurrence of anchor_text (outside headings and existing links) with a link to target_url; the rest of the post is unchanged. Use it to point a post that competes for a search at the page that should win it (e.g. a blog post ranking for a category\'s search → link to the category with that search as the anchor). Quote anchor_text exactly as it appears in the post.',
    input_schema: {
      type: 'object',
      properties: { post_url: { type: 'string' }, anchor_text: { type: 'string' }, target_url: { type: 'string' }, reason: { type: 'string' }, expected_result: { type: 'string' }, check_after_days: { type: 'number' } },
      required: ['post_url', 'anchor_text', 'target_url', 'reason', 'expected_result'],
    },
  },
  {
    name: 'propose_merge',
    description: 'FILE A MERGE (cannibalization fix; the owner approves, rejects or undoes it as one). Use when two of our pages split one search and the weaker one is a BLOG POST that adds nothing the other page lacks (e.g. two posts answering the same question). It files: an optional section carried over into the page that stays (carry_over_html, blog post only: <h2> heading + 40–400 words, Hebrew, plain tags, no prices, no wide dashes), a 301 redirect from the retired post to keep_url, and the retired post taken offline (draft). Code checks the latest 28-day Search Console window: both pages must each hold at least 10% of the search (100+ impressions), and the retired post must not be the stronger. NEVER merge products (colors and sizes are real products), categories, the homepage, or brand searches (sitelinks). When the two pages answer different needs (a guide vs a category to buy from), do not merge: retitle the post toward its own question with propose_site_change and link it to the category with propose_internal_link. check_after_days defaults to 42.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'the search the two pages split, exactly as in Search Console' },
        retire_url: { type: 'string', description: 'the blog post to retire (redirected and taken offline)' },
        keep_url: { type: 'string', description: 'the page that should win the search (blog post, product category or product)' },
        carry_over_html: { type: 'string' },
        reason: { type: 'string' },
        expected_result: { type: 'string' },
        check_after_days: { type: 'number' },
      },
      required: ['query', 'retire_url', 'keep_url', 'reason', 'expected_result'],
    },
  },
] as const

export async function dispatchSeoSiteTool(supabase: SupabaseClient, ctx: Ctx, name: string, input: Record<string, unknown>): Promise<unknown | undefined> {
  switch (name) {
    case 'read_site_fields': {
      const out = await readSiteFields(input as { url?: string })
      if ('error' in out) return out
      const changed = await readChangedPages(supabase)
      return isChangedTarget(changed, out.type === 'category' ? 'term_description' : 'post_content', out.id) ? { ...out, already_changed: true, rule: CHANGED_PAGE_RULE } : out
    }
    case 'propose_site_change':   return await proposeSiteChange(supabase, ctx, input)
    case 'propose_internal_link': return await proposeInternalLink(supabase, ctx, input)
    case 'propose_merge':         return await proposeMerge(supabase, ctx, input)
    default:                      return undefined
  }
}
