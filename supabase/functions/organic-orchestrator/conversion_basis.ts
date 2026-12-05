// How the Google Ads conversion counts in the strategist's "PAID-INTENT
// SIGNALS" block are measured. The strategist ranks paid keywords and search
// terms by conversions to pick organic topics; those counts are whatever
// purchase action each campaign counts (on 2026-12-04: Brand → PixelYourSite,
// PMax → GA4, each through a custom goal), and a campaign counting two purchase
// actions reports every sale twice. Data: seo-agent/services/conversionSetup.ts
// (tables/views google-sync fills in mode=settings). Read-only.

import type { ConversionSetup } from '../seo-agent/services/conversionSetup.ts'

const MAX_CAMPAIGNS = 10

export function formatConversionBasis(setup: ConversionSetup | { error: string }): string {
  if ('error' in setup) {
    return `How these conversions are measured: unknown (${setup.error.slice(0, 160)}). Treat the conversion counts above as unverified; rank by clicks and intent, not by conversions alone.`
  }
  const lines: string[] = []
  const when = setup.synced_at ? setup.synced_at.slice(0, 10) : 'never'
  lines.push(`How these conversions are measured (Google conversion setup, synced ${when}${setup.stale ? ', OUT OF DATE: do not lean on it' : ''}):`)

  for (const c of setup.purchase_actions_by_enabled_campaign.slice(0, MAX_CAMPAIGNS)) {
    lines.push(`  • campaign "${c.campaign}" counts purchases as: ${c.actions.map((a) => a.name).join(' + ')}`)
  }
  if (setup.purchase_actions_by_enabled_campaign.length === 0) {
    lines.push('  • no enabled campaign counts a purchase action')
  }

  if (setup.purchase_double_count.length > 0) {
    lines.push(`  ⚠ purchases DOUBLE COUNTED in: ${setup.purchase_double_count.slice(0, MAX_CAMPAIGNS).map((d) => `"${d.campaign}"`).join(', ')}. Keyword and search-term conversions from those campaigns are inflated (up to 2x); do not pick a topic on that count alone.`)
  }
  const purchaseActions = new Set(setup.purchase_actions_by_enabled_campaign.flatMap((c) => c.actions.map((a) => a.name)))
  if (purchaseActions.size > 1) {
    lines.push('  Campaigns count different purchase tags, so conversion counts are comparable only roughly: use them to rank buying intent, not as sales figures.')
  }
  return lines.join('\n')
}
