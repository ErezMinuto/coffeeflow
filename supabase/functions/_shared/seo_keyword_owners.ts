// Keyword owners: which page on minuto.co.il is THE page for an important
// search term (ops_profile key 'seo_keyword_owners', migration
// 20261220120000_ops_profile_seo_keyword_owners.sql).
//
// Why: a new blog post on a term a category page should win splits Google's
// signal between the two URLs. On 2026-12-20 Search Console showed it for
// "פולי קפה": Google ranked an old blog post (position ~11-15) instead of the
// beans category (~33-38), so the off-site links built to the category did not
// reach the result. The cannibalization gate only compared posts with posts;
// this adds the pages the owner names (categories, the home page, a pillar post).
//
// Matching is deliberately narrow and predictable: a brief's keyword conflicts
// only when, after normalisation, it EQUALS the owned keyword or one of its
// listed variants. Broader phrases ("פולי קפה מברזיל") stay free for posts;
// to protect one, add it as a variant.
//
// Modes (value.mode):
//   'off'      — nothing happens.
//   'dry_run'  — a match is logged to system_logs (event
//                keyword_owner.would_block) and the article goes ahead.
//   'enforce'  — a match is returned as a cannibalization conflict, so every
//                caller of the gate (writer worker, queue gates, strategist
//                tools) blocks it as it already blocks a duplicate post.
// Missing or unreadable row ⇒ 'off' (fail-open, like the WP half of the gate).

import { createLogger } from './logger.ts'

export const KEYWORD_OWNERS_KEY = 'seo_keyword_owners'

export type KeywordOwnerMode = 'off' | 'dry_run' | 'enforce'

export interface KeywordOwner {
  keyword:   string
  page:      string
  variants:  string[]
  note?:     string
}

export interface KeywordOwnersConfig {
  mode:   KeywordOwnerMode
  owners: KeywordOwner[]
}

export const OWNED_PAGE_STATUS = 'owned_page'

const OFF: KeywordOwnersConfig = { mode: 'off', owners: [] }

// Same normalisation as seo-agent/cannibalizationCheck.ts normalize() (kept
// local so this module does not import the WP-credentialed one): lowercase,
// strip niqqud, quotes and punctuation to spaces, collapse whitespace.
export function normalizeKeyword(s: unknown): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[֑-ׇ]/g, '')
    .replace(/["'“”‘’׳״]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Parse the ops_profile value. Anything malformed is dropped, never thrown. */
export function parseKeywordOwners(value: unknown): KeywordOwnersConfig {
  if (!value || typeof value !== 'object') return OFF
  const v = value as Record<string, unknown>
  const mode: KeywordOwnerMode =
    v.mode === 'enforce' || v.mode === 'dry_run' ? v.mode : 'off'
  const owners: KeywordOwner[] = []
  for (const raw of Array.isArray(v.owners) ? v.owners : []) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const keyword = typeof o.keyword === 'string' ? o.keyword.trim() : ''
    const page    = typeof o.page === 'string' ? o.page.trim() : ''
    if (!normalizeKeyword(keyword) || !/^https?:\/\//.test(page)) continue
    const variants = (Array.isArray(o.variants) ? o.variants : [])
      .filter((x): x is string => typeof x === 'string' && normalizeKeyword(x) !== '')
    owners.push({ keyword, page, variants, ...(typeof o.note === 'string' ? { note: o.note } : {}) })
  }
  return owners.length ? { mode, owners } : OFF
}

/** The owner whose keyword or variant equals `keyword` (normalised), if any. */
export function findKeywordOwner(keyword: string, owners: KeywordOwner[]): KeywordOwner | null {
  const k = normalizeKeyword(keyword)
  if (!k) return null
  for (const o of owners) {
    if ([o.keyword, ...o.variants].some(t => normalizeKeyword(t) === k)) return o
  }
  return null
}

/** Load the config from ops_profile through PostgREST with the service role.
 *  Never throws: any failure reads as 'off'. */
export async function loadKeywordOwners(
  fetchFn: typeof fetch = fetch,
): Promise<KeywordOwnersConfig> {
  const url = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  if (!url || !key) return OFF
  try {
    // PostgREST filter on the ops_profile column named "key" (not a credential).
    const q = new URLSearchParams({ select: 'value' })
    q.set('key', `eq.${KEYWORD_OWNERS_KEY}`)
    const r = await fetchFn(
      `${url}/rest/v1/ops_profile?${q}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    )
    if (!r.ok) {
      console.warn(`[keyword-owners] ops_profile HTTP ${r.status}; treating as off`)
      return OFF
    }
    const rows = await r.json() as Array<{ value?: unknown }>
    return parseKeywordOwners(Array.isArray(rows) ? rows[0]?.value : null)
  } catch (e) {
    console.warn(`[keyword-owners] ops_profile read failed: ${e instanceof Error ? e.message : String(e)}; treating as off`)
    return OFF
  }
}

export interface OwnedPageConflict {
  id:     number
  title:  string
  status: string
  link:   string
  slug?:  string
}

/** The conflict to add to a cannibalization result, or null. In dry_run a
 *  match is logged and null is returned, so nothing is blocked. */
export async function ownedPageConflict(
  keyword: string,
  title: string,
  gate: 'writer' | 'queue',
  load: () => Promise<KeywordOwnersConfig> = () => loadKeywordOwners(),
): Promise<OwnedPageConflict | null> {
  const cfg = await load()
  if (cfg.mode === 'off') return null
  const owner = findKeywordOwner(keyword, cfg.owners)
  if (!owner) return null
  if (cfg.mode === 'dry_run') {
    const log = createLogger('seo-keyword-owners')
    log.warn('keyword_owner.would_block',
      `dry run: would block a new post on "${keyword}" — ${owner.page} owns it`,
      { keyword, title, gate, owner_keyword: owner.keyword, owner_page: owner.page })
    await log.finish('success', { mode: 'dry_run', would_block: true })
    return null
  }
  return {
    id:     0,
    title:  `the page that owns "${owner.keyword}"`,
    status: OWNED_PAGE_STATUS,
    link:   owner.page,
  }
}
