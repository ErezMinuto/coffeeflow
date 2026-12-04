// deno test --allow-env supabase/functions/_shared/approval_digest_test.ts

import { assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import { buildApprovalDigest, IG_CONTAINER_TTL_MS, igReadiness, ilTime, renderApprovalDigest } from './approval_digest.ts'

const NOW = Date.parse('2026-12-04T08:00:00Z')
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString()

Deno.test('igReadiness: publishable posts sorted by expiry; expired and container-less ones counted apart', () => {
  const r = igReadiness([
    { created_at: hoursAgo(3), caption: 'late', has_container: true },              // expires in 20h
    { created_at: hoursAgo(20), caption: 'soon', has_container: true },             // expires in 3h
    { created_at: hoursAgo(30), caption: 'gone', has_container: true },             // expired
    { created_at: hoursAgo(1), caption: 'no container', has_container: false },     // nothing to publish
    { created_at: hoursAgo(40), prepared_at: hoursAgo(2), caption: 're-prepared', has_container: true }, // prepared_at wins
  ], NOW)
  assertEquals(r.fresh.map(f => f.caption), ['soon', 'late', 're-prepared'])
  assertEquals(r.expired, 2)
  assertEquals(r.fresh[0].expiresAt, NOW - 20 * 3600_000 + IG_CONTAINER_TTL_MS)
})

Deno.test('ilTime is Israel time, 24h', () => {
  assertEquals(ilTime(Date.parse('2026-12-04T08:00:00Z')), '10:00')   // UTC+2 in winter
})

Deno.test('render: the Instagram line comes first, is highlighted and named in the subject', () => {
  const { subject, html } = renderApprovalDigest([
    { key: 'site', label: 'שינויים באתר', count: 2, link: 'x', titles: [] },
    { key: 'ig_today', urgent: true, label: 'פוסטים לאינסטגרם לפרסום היום', count: 1, link: 'x', titles: ['בוקר טוב · עד 11:00'] },
  ])
  assertEquals(subject, '⏰ 1 פוסט לאינסטגרם לפרסום היום · 3 פריטים ממתינים לאישור שלך')
  assertEquals(html.indexOf('פוסטים לאינסטגרם') < html.indexOf('שינויים באתר'), true)
  assertEquals(html.includes('⏰ '), true)
  assertEquals(html.includes('—'), false)   // no em-dashes in Hebrew copy
})

Deno.test('render without Instagram keeps the old subject', () => {
  assertEquals(renderApprovalDigest([{ key: 'site', label: 'x', count: 2, link: 'x', titles: [] }]).subject, '☕ 2 פריטים ממתינים לאישור שלך')
})

// A fake PostgREST query builder: every chain resolves to the canned result for
// its table; seo_tasks splits by whether the query asked for instagram_post.
function fakeDb(igRows: unknown[], otherContent: number) {
  return {
    from(table: string) {
      const filters: string[] = []
      const q: any = {
        select() { return q }, order() { return q }, limit() { return q }, in() { return q }, gte() { return q },
        eq(c: string, v: unknown) { filters.push(`${c}=${v}`); return q },
        neq(c: string, v: unknown) { filters.push(`${c}!=${v}`); return q },
        then(res: (v: unknown) => void) {
          if (table === 'seo_tasks' && filters.includes('task_type=instagram_post')) return res({ data: igRows, error: null })
          if (table === 'seo_tasks') return res({ count: filters.includes('task_type!=instagram_post') ? otherContent : 999, error: null })
          return res({ count: 0, data: [], error: null })
        },
      }
      return q
    },
  }
}

Deno.test('buildApprovalDigest: fresh IG posts get their own urgent line; content no longer counts IG posts', async () => {
  const recent = new Date(Date.now() - 2 * 3600_000).toISOString()
  const old = new Date(Date.now() - 30 * 3600_000).toISOString()
  const sections = await buildApprovalDigest(fakeDb([
    { created_at: recent, brief_data: { caption_he: 'בוקר טוב' }, result_data: { ig_creation_id: 'c1', review_required: true } },
    { created_at: old, brief_data: { caption_he: 'ישן' }, result_data: { ig_creation_id: 'c2', review_required: true } },
  ], 4))
  const ig = sections.find(s => s.key === 'ig_today')
  assertEquals(ig?.count, 1)
  assertEquals(ig?.urgent, true)
  assertEquals(ig?.titles[0].startsWith('בוקר טוב · עד '), true)
  assertEquals(sections.find(s => s.key === 'content')?.count, 4)
})

Deno.test('buildApprovalDigest: only expired IG posts → no Instagram line', async () => {
  const old = new Date(Date.now() - 30 * 3600_000).toISOString()
  const sections = await buildApprovalDigest(fakeDb([{ created_at: old, brief_data: {}, result_data: { ig_creation_id: 'c', review_required: true } }], 0))
  assertEquals(sections.find(s => s.key === 'ig_today'), undefined)
})
