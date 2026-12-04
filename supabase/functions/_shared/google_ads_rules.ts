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

/** Every never-negative example in the row (all groups), type-checked like
 *  formatGoogleAdsRules. [] for a missing or malformed row. Never throws. */
export function neverNegativeExamples(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const nn = (value as Record<string, unknown>).never_negative
  if (!nn || typeof nn !== 'object' || Array.isArray(nn)) return []
  return Object.values(nn as Record<string, unknown>).slice(0, 10).flatMap(g =>
    g && typeof g === 'object' && !Array.isArray(g) ? strList((g as Record<string, unknown>).examples) : [])
}

export interface GoogleAdsRulesData {
  /** The prompt section (formatGoogleAdsRules, or the cautious fallback). */
  prompt: string
  /** neverNegativeExamples of the row; [] when it is missing or unreadable. */
  neverNegative: string[]
}

/** Reads the row once: the prompt section plus the raw never-negative examples.
 *  Never throws: a read error gives the fallback prompt and no examples. */
export async function loadGoogleAdsRulesData(supabase: SupabaseLike): Promise<GoogleAdsRulesData> {
  try {
    const { data, error } = await supabase.from('ops_profile').select('value').eq('key', GOOGLE_ADS_RULES_KEY).maybeSingle()
    if (error) return { prompt: MISSING, neverNegative: [] }
    return { prompt: formatGoogleAdsRules(data?.value), neverNegative: neverNegativeExamples(data?.value) }
  } catch {
    return { prompt: MISSING, neverNegative: [] }
  }
}

/** Reads the row and formats it. Never throws: a read error gives the fallback. */
export async function loadGoogleAdsRules(supabase: SupabaseLike): Promise<string> {
  return (await loadGoogleAdsRulesData(supabase)).prompt
}
