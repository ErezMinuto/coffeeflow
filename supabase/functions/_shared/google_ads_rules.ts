// The owner's Google Ads business rules (ops_profile key 'google_ads_rules',
// migration 20261202120000_ops_profile_google_ads_rules.sql), rendered as a
// prompt section for any agent that proposes keywords, negative keywords or
// exclusions. Read-only: this module never writes anything.
//
// The row is owner-maintained and may be edited by hand, so every field is
// type-checked and a missing or malformed row yields a cautious fallback
// instead of an exception: the agent is told to ask before adding negatives.

// deno-lint-ignore no-explicit-any
type SupabaseLike = { from: (t: string) => any }

export const GOOGLE_ADS_RULES_KEY = 'google_ads_rules'

const MISSING = `No Google Ads business rules are recorded (ops_profile.${GOOGLE_ADS_RULES_KEY} is missing or unreadable). Before proposing any negative keyword or exclusion, ask the owner whether the term is an equipment brand, a city/local search or a Minuto brand search: those were never to be excluded.`

const str = (v: unknown, max = 400): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null
const strList = (v: unknown, maxItems = 40): string[] =>
  Array.isArray(v) ? v.map(x => str(x, 80)).filter((x): x is string => !!x).slice(0, maxItems) : []

/** The rules as a prompt section (no heading). Never throws. */
export function formatGoogleAdsRules(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return MISSING
  const v = value as Record<string, unknown>
  const lines: string[] = []

  const nn = v.never_negative
  if (nn && typeof nn === 'object' && !Array.isArray(nn)) {
    lines.push('NEVER add these as negative keywords or exclusions:')
    for (const [name, group] of Object.entries(nn as Record<string, unknown>).slice(0, 10)) {
      if (!group || typeof group !== 'object') continue
      const g = group as Record<string, unknown>
      const rule = str(g.rule)
      const ex = strList(g.examples)
      if (!rule && !ex.length) continue
      lines.push(`- ${str(name, 40)}: ${[rule, ex.length ? `Examples: ${ex.join(', ')}.` : null].filter(Boolean).join(' ')}`)
    }
  }

  const excl = Array.isArray(v.deliberate_exclusions) ? v.deliberate_exclusions.slice(0, 20) : []
  const exclLines = excl.flatMap(e => {
    if (!e || typeof e !== 'object') return []
    const r = e as Record<string, unknown>
    const term = str(r.term, 80)
    if (!term) return []
    const where = [str(r.match_type, 20), str(r.level, 40)].filter(Boolean).join(' ')
    const camp = [str(r.campaign, 80) && `"${str(r.campaign, 80)}"`, str(r.campaign_id, 30)].filter(Boolean).join(' ')
    return [`- ${term}${where ? ` (${where})` : ''}${camp ? ` on ${camp}` : ''}${str(r.added, 20) ? `, added ${str(r.added, 20)}` : ''}`]
  })
  if (exclLines.length) {
    lines.push('Already excluded on purpose (the only exceptions to the rules above):', ...exclLines)
    const note = str(v.deliberate_exclusions_note)
    if (note) lines.push(note)
  }

  const beans = str(v.beans)
  if (beans) lines.push(`Beans: ${beans}`)

  if (!lines.length) return MISSING
  const src = [str(v.source, 60), str(v.recorded, 20)].filter(Boolean).join(', ')
  return [...lines, `(Recorded by the ${src || 'owner'}. A negative that breaks these rules needs the owner's explicit OK for that exact term.)`].join('\n')
}

/** The raw row value, or null when the row is missing or unreadable. Never throws. */
export async function fetchGoogleAdsRulesValue(supabase: SupabaseLike): Promise<unknown> {
  try {
    const { data, error } = await supabase.from('ops_profile').select('value').eq('key', GOOGLE_ADS_RULES_KEY).maybeSingle()
    return error ? null : (data?.value ?? null)
  } catch {
    return null
  }
}

/** Reads the row and formats it. Never throws: a read error gives the fallback. */
export async function loadGoogleAdsRules(supabase: SupabaseLike): Promise<string> {
  return formatGoogleAdsRules(await fetchGoogleAdsRulesValue(supabase))
}

// ── Deterministic check of proposed negatives ────────────────────────────────
// Catches only what the row lists by name (the never_negative examples), both
// when a negative names one and when it would block a search for one; a city
// or brand the row does not list is left to the prompt. Terms in
// deliberate_exclusions are allowed: they are the owner's own exceptions.

/** Lower-cased word tokens; match-type syntax ("x", [x], +x, -x) is dropped. */
function tokens(s: string): string[] {
  return s.toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
}

// One-letter Hebrew prefixes (ב, ה, ו, כ, ל, מ, ש): "במינוטו" still names מינוטו.
const HE_PREFIX = /^[בהוכלמש]/

function tokenEq(neg: string, ex: string, first: boolean): boolean {
  if (neg === ex) return true
  return first && /^\p{Script=Hebrew}/u.test(ex) && neg.length === ex.length + 1 && HE_PREFIX.test(neg) && neg.slice(1) === ex
}

/** True when the example's tokens appear, in order and adjacent, in the negative. */
function containsSeq(neg: string[], ex: string[]): boolean {
  if (!ex.length || ex.length > neg.length) return false
  for (let i = 0; i + ex.length <= neg.length; i++) {
    if (ex.every((t, j) => tokenEq(neg[i + j], t, j === 0))) return true
  }
  return false
}

/** True when a BROAD negative would block the example: every word of the
 *  negative occurs in the example, in any order ("בית קפה" blocks the search
 *  "בית קפה מינוטו"). google-ads-draft creates every negative as BROAD. */
function blocksExample(neg: string[], ex: string[]): boolean {
  if (!neg.length) return false
  const words = new Set(ex)
  return neg.every(t => words.has(t))
}

// ── Arabica: a rule in CODE, not only in the row ────────────────────────────
// Most Minuto beans are 100% arabica (owner, 2026-12-04). No negative keyword
// may name arabica or block an arabica search, on any campaign, whatever the
// ops_profile row says — so this holds even if the row is edited or missing.
// google-ads-draft refuses such a negative; forbiddenNegatives reports it.

// Stems searched for inside each token, so Hebrew prefixes ("בערביקה",
// "והערביקה") and plurals still match. "arabic" alone (Arabic coffee) does not.
const ARABICA_STEMS = /ערביק|ערבייק|ארביק|ארבייק|arabica|arabika/u
// Searches a BROAD negative must not block. A negative blocks a search when
// every one of its words is in it ("קפה" blocks "קפה ערביקה").
const ARABICA_SEARCHES = [
  'ערביקה', 'קפה ערביקה', 'פולי קפה ערביקה', 'פולי ערביקה', 'ערביקה 100%', 'קפה ערביקה 100%',
  'arabica', 'arabica coffee', 'arabica coffee beans', 'arabica beans', '100% arabica',
].map(tokens)

/** Negatives that name arabica or would block an arabica search. Hard-coded,
 *  independent of ops_profile. Non-strings and non-arrays are ignored. */
export function arabicaNegatives(negatives: unknown): Array<{ negative: string; matches: string; group: string }> {
  if (!Array.isArray(negatives)) return []
  const out: Array<{ negative: string; matches: string; group: string }> = []
  for (const n of negatives) {
    if (typeof n !== 'string') continue
    const nt = tokens(n)
    if (!nt.length) continue
    const named = nt.find(t => ARABICA_STEMS.test(t))
    if (named) { out.push({ negative: n, matches: named, group: 'arabica' }); continue }
    const blocked = ARABICA_SEARCHES.find(ex => blocksExample(nt, ex))
    if (blocked) out.push({ negative: n, matches: blocked.join(' '), group: 'arabica' })
  }
  return out
}

/** The negatives the rules forbid, each with the example it hit: the negative
 *  names the example (containsSeq) or would block a search for it (blocksExample). Always
 *  includes arabicaNegatives (a rule in code); otherwise [] when the row is missing or
 *  malformed (the prompt fallback covers that case). */
export function forbiddenNegatives(negatives: unknown, value: unknown): Array<{ negative: string; matches: string; group: string }> {
  // The arabica rule lives in code and applies even with no row.
  // One hit per negative, in input order; the arabica hit wins over the row's.
  const arabica = new Map(arabicaNegatives(negatives).map(h => [h.negative, h]))
  const fromRow = new Map(forbiddenByRow(negatives, value).map(h => [h.negative, h]))
  const out: Array<{ negative: string; matches: string; group: string }> = []
  for (const n of Array.isArray(negatives) ? negatives : []) {
    if (typeof n !== 'string') continue
    const hit = arabica.get(n) ?? fromRow.get(n)
    if (hit && !out.some(h => h.negative === n)) out.push(hit)
  }
  return out
}

function forbiddenByRow(negatives: unknown, value: unknown): Array<{ negative: string; matches: string; group: string }> {
  if (!Array.isArray(negatives) || !value || typeof value !== 'object' || Array.isArray(value)) return []
  const v = value as Record<string, unknown>
  const nn = v.never_negative
  if (!nn || typeof nn !== 'object' || Array.isArray(nn)) return []
  const allowed = new Set(
    (Array.isArray(v.deliberate_exclusions) ? v.deliberate_exclusions : [])
      .map(e => (e && typeof e === 'object' ? str((e as Record<string, unknown>).term, 80) : null))
      .filter((t): t is string => !!t)
      .map(t => tokens(t).join(' ')),
  )
  const examples: Array<{ ex: string; toks: string[]; group: string }> = []
  for (const [group, g] of Object.entries(nn as Record<string, unknown>)) {
    if (!g || typeof g !== 'object') continue
    for (const ex of strList((g as Record<string, unknown>).examples, 200)) {
      const toks = tokens(ex)
      if (toks.length) examples.push({ ex, toks, group })
    }
  }
  const out: Array<{ negative: string; matches: string; group: string }> = []
  for (const n of negatives) {
    if (typeof n !== 'string') continue
    const nt = tokens(n)
    if (!nt.length || allowed.has(nt.join(' '))) continue
    const hit = examples.find(e => containsSeq(nt, e.toks) || blocksExample(nt, e.toks))
    if (hit) out.push({ negative: n, matches: hit.ex, group: hit.group })
  }
  return out
}
