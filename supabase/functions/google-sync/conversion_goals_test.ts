// deno test supabase/functions/google-sync/conversion_goals_test.ts
import { assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import {
  campaignGoalConfigRow, campaignGoalRow, conversionActionRow, customerGoalRow, customGoalRow,
  dedupeRows, idFromResourceName,
} from './conversion_goals.ts'

const T = '2026-12-02T12:00:00.000Z'

Deno.test('idFromResourceName takes the numeric last segment only', () => {
  assertEquals(idFromResourceName('customers/3782299936/conversionActions/6515340706'), '6515340706')
  assertEquals(idFromResourceName('customers/1/customConversionGoals/42'), '42')
  assertEquals(idFromResourceName('customers/1/campaigns/abc'), null)
  assertEquals(idFromResourceName(''), null)
  assertEquals(idFromResourceName(undefined), null)
})

Deno.test('conversionActionRow keeps status and origin (paused/removed actions are no longer frozen as ENABLED)', () => {
  const row = conversionActionRow({ conversionAction: {
    id: '6515340706', name: 'Purchase (GAds-PyourSite)', category: 'PURCHASE', type: 'WEBPAGE',
    status: 'REMOVED', origin: 'WEBSITE', primaryForGoal: false, includeInConversionsMetric: false,
    countingType: 'ONE_PER_CLICK', attributionModelSettings: { attributionModel: 'GOOGLE_SEARCH_ATTRIBUTION_DATA_DRIVEN' },
    valueSettings: { defaultValue: 1, alwaysUseDefaultValue: false },
  } }, T)!
  assertEquals(row.action_id, '6515340706')
  assertEquals(row.status, 'REMOVED')
  assertEquals(row.origin, 'WEBSITE')
  assertEquals(row.primary_for_goal, false)
  assertEquals(row.value_type, 'DIFFERENT_VALUES')
  assertEquals(row.synced_at, T)
})

Deno.test('conversionActionRow value_type and missing id', () => {
  assertEquals(conversionActionRow({ conversionAction: { id: 1, valueSettings: { defaultValue: 5, alwaysUseDefaultValue: true } } }, T)!.value_type, 'DEFAULT')
  assertEquals(conversionActionRow({ conversionAction: { id: 1 } }, T)!.value_type, 'NO_VALUE')
  assertEquals(conversionActionRow({ conversionAction: { name: 'no id' } }, T), null)
  assertEquals(conversionActionRow({}, T), null)
})

Deno.test('customerGoalRow / campaignGoalRow', () => {
  assertEquals(customerGoalRow({ customerConversionGoal: { category: 'PURCHASE', origin: 'WEBSITE', biddable: true } }, T),
    { category: 'PURCHASE', origin: 'WEBSITE', biddable: true, synced_at: T })
  // biddable omitted = false (the API omits false booleans in JSON)
  assertEquals(customerGoalRow({ customerConversionGoal: { category: 'ADD_TO_CART', origin: 'WEBSITE' } }, T)!.biddable, false)
  assertEquals(customerGoalRow({ customerConversionGoal: { category: 'PURCHASE' } }, T), null)

  assertEquals(campaignGoalRow({ campaign: { id: '123' }, campaignConversionGoal: { category: 'PURCHASE', origin: 'WEBSITE', biddable: true } }, T),
    { campaign_id: '123', category: 'PURCHASE', origin: 'WEBSITE', biddable: true, synced_at: T })
  // campaign id from the goal's own campaign resource name when campaign.id is absent
  assertEquals(campaignGoalRow({ campaignConversionGoal: { campaign: 'customers/1/campaigns/77', category: 'PURCHASE', origin: 'WEBSITE' } }, T)!.campaign_id, '77')
  assertEquals(campaignGoalRow({ campaignConversionGoal: { category: 'PURCHASE', origin: 'WEBSITE' } }, T), null)
})

Deno.test('campaignGoalConfigRow parses the custom goal id', () => {
  assertEquals(campaignGoalConfigRow({ campaign: { id: 9 }, conversionGoalCampaignConfig: {
    goalConfigLevel: 'CAMPAIGN', customConversionGoal: 'customers/1/customConversionGoals/555' } }, T),
    { campaign_id: '9', goal_config_level: 'CAMPAIGN', custom_conversion_goal_id: '555', synced_at: T })
  assertEquals(campaignGoalConfigRow({ campaign: { id: 9 }, conversionGoalCampaignConfig: { goalConfigLevel: 'CUSTOMER' } }, T)!.custom_conversion_goal_id, null)
  assertEquals(campaignGoalConfigRow({ conversionGoalCampaignConfig: {} }, T), null)
})

Deno.test('customGoalRow lists action ids', () => {
  assertEquals(customGoalRow({ customConversionGoal: { id: '555', name: 'PYS purchase', status: 'ENABLED',
    conversionActions: ['customers/1/conversionActions/6515340706', 'junk'] } }, T),
    { goal_id: '555', name: 'PYS purchase', status: 'ENABLED', conversion_action_ids: ['6515340706'], synced_at: T })
  assertEquals(customGoalRow({ customConversionGoal: { id: 1 } }, T)!.conversion_action_ids, [])
  assertEquals(customGoalRow({ customConversionGoal: {} }, T), null)
})

Deno.test('dedupeRows drops nulls and keeps one row per key (one upsert cannot name a key twice)', () => {
  const rows = dedupeRows([{ k: 'a', v: 1 }, null, { k: 'a', v: 2 }, { k: 'b', v: 3 }], (r) => r.k)
  assertEquals(rows, [{ k: 'a', v: 2 }, { k: 'b', v: 3 }])
})
