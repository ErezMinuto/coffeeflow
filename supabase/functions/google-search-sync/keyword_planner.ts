// Google Keyword Planner: average monthly searches in Israel, in Hebrew.
// Google rounds these numbers and groups close spellings; they are shown as
// Google returns them. A keyword Google has no number for stays null, never 0.

import { phraseKey } from './phrase_match.ts'

export interface KeywordVolume { keyword: string; volume: number | null }

const ADS_API = 'https://googleads.googleapis.com/v24'
const TARGETING = {
  language: 'languageConstants/1027',             // Hebrew
  geoTargetConstants: ['geoTargetConstants/2376'], // Israel
  keywordPlanNetwork: 'GOOGLE_SEARCH',
  includeAdultKeywords: false,
}
export const MAX_IDEAS = 300

// Google refuses the whole request over one keyword with a forbidden sign,
// more than 80 characters or more than 10 words.
export function plannerKeywords(phrases: readonly string[]): string[] {
  const keys = phrases.map(phraseKey).map((k) => k.replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim())
  return [...new Set(keys)].filter((k) => k && k.length <= 80 && k.split(' ').length <= 10)
}

const num = (v: unknown): number | null => (v == null || !Number.isFinite(Number(v)) ? null : Number(v))

// deno-lint-ignore no-explicit-any
export function historicalVolumes(json: any): Map<string, KeywordVolume> {
  const out = new Map<string, KeywordVolume>()
  for (const r of json?.results ?? []) {
    const volume = num(r.keywordMetrics?.avgMonthlySearches)
    for (const k of [r.text, ...(r.closeVariants ?? [])]) {
      if (typeof k === 'string' && k && !out.has(phraseKey(k))) out.set(phraseKey(k), { keyword: k, volume })
    }
  }
  return out
}

// deno-lint-ignore no-explicit-any
export function keywordIdeas(json: any): KeywordVolume[] {
  return (json?.results ?? [])
    // deno-lint-ignore no-explicit-any
    .map((r: any) => ({ keyword: String(r.text ?? ''), volume: num(r.keywordIdeaMetrics?.avgMonthlySearches) }))
    .filter((k: KeywordVolume) => k.keyword && (k.volume ?? 0) > 0)
    .sort((a: KeywordVolume, b: KeywordVolume) => b.volume! - a.volume!)
    .slice(0, MAX_IDEAS)
}

export async function fetchKeywordVolumes(
  auth: { accessToken: string; developerToken: string; customerId: string },
  phrases: string[],
  seeds: string[],
  fetchFn: typeof fetch = fetch,
): Promise<{ volumes: Map<string, KeywordVolume>; ideas: KeywordVolume[] }> {
  const call = async (method: string, body: Record<string, unknown>) => {
    const res = await fetchFn(`${ADS_API}/customers/${auth.customerId.replace(/-/g, '')}:${method}`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${auth.accessToken}`, 'developer-token': auth.developerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...TARGETING, ...body }),
    })
    const raw = await res.text()
    // deno-lint-ignore no-explicit-any
    let json: any
    try { json = JSON.parse(raw) } catch { throw new Error(`Keyword Planner HTTP ${res.status}: not JSON`) }
    if (!res.ok || json.error) {
      const detail = json.error?.details?.flatMap((d: { errors?: { message?: string }[] }) => d.errors ?? []).map((e: { message?: string }) => e.message).filter(Boolean)[0]
      throw new Error(`Keyword Planner HTTP ${res.status}: ${String(detail ?? json.error?.message ?? 'no reason given').slice(0, 300)}`)
    }
    return json
  }
  const keywords = plannerKeywords(phrases).slice(0, 10_000)
  // One after the other: Google allows about one planning request a second.
  const volumes = keywords.length ? historicalVolumes(await call('generateKeywordHistoricalMetrics', { keywords })) : new Map()
  await new Promise((r) => setTimeout(r, 1100))
  const ideas = keywordIdeas(await call('generateKeywordIdeas', { keywordSeed: { keywords: plannerKeywords(seeds).slice(0, 20) }, pageSize: 1000 }))
  return { volumes, ideas }
}
