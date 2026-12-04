// Daily "waiting for your approval" email to the owner.
//
// Sent by health-watchdog once a day, ONLY when something is waiting. Counts
// the same queues the dashboard's NeedsYou card shows, plus the strategist
// closed-loop states, and lists the strategist items by title so the email is
// useful without opening the dashboard.
//
// Read-only: it never approves, sends or changes anything.

// deno-lint-ignore no-explicit-any
type Db = { from(table: string): any }

export const RECENT_DAYS = 14
const DASHBOARD_URL = Deno.env.get('DASHBOARD_URL') ?? 'https://coffeeflow-neon.vercel.app'

export interface DigestSection {
  key:    string
  label:  string   // Hebrew, gender-inclusive, no em-dashes
  count:  number
  link:   string
  titles: string[] // up to 5 examples, empty when the queue has no titles
  urgent?: boolean // shown first and highlighted (something expires today)
}

// An Instagram post waits in the inbox as a container Meta prepared; Meta drops
// it after about 24 hours, after which it can only be rejected. Same window as
// the dashboard's publish button (ApprovalInbox.tsx IG_CONTAINER_TTL_MS).
export const IG_CONTAINER_TTL_MS = 23 * 3600 * 1000

export interface IgPendingRow {
  created_at:   string
  caption?:     string | null
  prepared_at?: string | null
  has_container: boolean
}

/** Splits waiting Instagram posts into still publishable (soonest expiry first) and expired. */
export function igReadiness(rows: IgPendingRow[], now = Date.now()): { fresh: Array<{ expiresAt: number; caption: string }>; expired: number } {
  const fresh: Array<{ expiresAt: number; caption: string }> = []
  let expired = 0
  for (const r of rows) {
    const preparedAt = Date.parse(r.prepared_at ?? r.created_at)
    const expiresAt = preparedAt + IG_CONTAINER_TTL_MS
    if (r.has_container && Number.isFinite(expiresAt) && expiresAt > now) fresh.push({ expiresAt, caption: String(r.caption ?? '').replace(/\s+/g, ' ').trim() })
    else expired++
  }
  fresh.sort((a, b) => a.expiresAt - b.expiresAt)
  return { fresh, expired }
}

/** HH:MM in Israel time. */
export function ilTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hour12: false })
}

const clipText = (s: string, n = 70) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s)

async function countOf(q: Promise<{ count: number | null; error: unknown }>): Promise<number> {
  try { const { count, error } = await q; return error ? 0 : (count ?? 0) } catch { return 0 }
}

async function titlesOf(supabase: Db, statuses: string[]): Promise<{ count: number; titles: string[] }> {
  try {
    const { data, error, count } = await supabase
      .from('strategic_recommendations')
      .select('title', { count: 'exact' })
      .in('status', statuses)
      .order('created_at', { ascending: false })
      .limit(5)
    if (error) return { count: 0, titles: [] }
    return { count: count ?? (data ?? []).length, titles: ((data ?? []) as Array<{ title: string }>).map(r => r.title) }
  } catch { return { count: 0, titles: [] } }
}

// Instagram posts waiting for the owner, prepared in the last 2 days (older
// ones expired long ago). Never throws: a failed read leaves the line out.
async function igPending(supabase: Db, sinceIso: string): Promise<IgPendingRow[]> {
  try {
    const { data, error } = await supabase
      .from('seo_tasks')
      .select('created_at, brief_data, result_data')
      .eq('task_type', 'instagram_post')
      .eq('result_data->>review_required', 'true')
      .gte('created_at', sinceIso)
      .limit(50)
    if (error) return []
    // deno-lint-ignore no-explicit-any
    return ((data ?? []) as Array<any>).map(r => ({
      created_at:    r.created_at,
      caption:       r.brief_data?.caption_he ?? r.result_data?.caption ?? null,
      prepared_at:   r.result_data?.prepared_at ?? null,
      has_container: !!r.result_data?.ig_creation_id,
    }))
  } catch { return [] }
}

export async function buildApprovalDigest(supabase: Db): Promise<DigestSection[]> {
  const head = { count: 'exact', head: true } as const
  const recentIso = new Date(Date.now() - RECENT_DAYS * 86_400_000).toISOString()
  const igSinceIso = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const [proposed, reviewed, stuck, drafts, content, signals, siteChanges, igRows] = await Promise.all([
    titlesOf(supabase, ['proposed']),
    titlesOf(supabase, ['ready_for_review']),
    titlesOf(supabase, ['needs_human']),
    countOf(supabase.from('campaigns').select('*', head).eq('status', 'draft')),
    // Content and signals have a long historic backlog (hundreds of rows); the
    // email lists only what arrived in the last RECENT_DAYS so it stays a
    // to-do list, not a wall. The dashboard still shows everything.
    // Instagram posts are counted on their own line below (only the ones that
    // can still be published), so they are left out here.
    countOf(supabase.from('seo_tasks').select('*', head).eq('result_data->>review_required', 'true').neq('task_type', 'instagram_post').gte('created_at', recentIso)),
    countOf(supabase.from('strategist_signals').select('*', head).eq('status', 'open').gte('created_at', recentIso)),
    // Live-site edits filed by the agent chat; nothing changes until approved.
    countOf(supabase.from('site_change_log').select('*', head).eq('status', 'proposed')),
    igPending(supabase, igSinceIso),
  ])
  const ig = igReadiness(igRows)
  const brief = `${DASHBOARD_URL}/admin/seo-agent?view=inbox`
  return [
    ...(ig.fresh.length ? [{
      key: 'ig_today', urgent: true, link: brief, count: ig.fresh.length,
      label: `פוסטים לאינסטגרם לפרסום היום (הראשון פג ב-${ilTime(ig.fresh[0].expiresAt)}, אחרי זה אפשר רק לדחות)`,
      titles: ig.fresh.slice(0, 5).map(f => `${clipText(f.caption) || '(ללא כיתוב)'} · עד ${ilTime(f.expiresAt)}`),
    }] : []),
    { key: 'site',     label: 'שינויים באתר החי שממתינים לאישור שלך', count: siteChanges, link: brief, titles: [] },
    { key: 'proposed', label: 'המלצות מהאסטרטג שממתינות לאישור', count: proposed.count, link: brief, titles: proposed.titles },
    { key: 'ready',    label: 'טיוטות שעברו בדיקה ומוכנות להחלטה שלך', count: reviewed.count, link: brief, titles: reviewed.titles },
    { key: 'stuck',    label: 'טיוטות שלא עברו בדיקה אחרי 2 תיקונים', count: stuck.count, link: brief, titles: stuck.titles },
    { key: 'drafts',   label: 'טיוטות מייל מוכנות לבדיקה ושליחה', count: drafts, link: `${DASHBOARD_URL}/marketing?tab=history`, titles: [] },
    { key: 'content',  label: `תוכן שממתין לבדיקה (${RECENT_DAYS} הימים האחרונים)`, count: content, link: brief, titles: [] },
    { key: 'signals',  label: `בקשות ורעיונות חדשים מהאסטרטג (${RECENT_DAYS} הימים האחרונים)`, count: signals, link: brief, titles: [] },
  ].filter(s => s.count > 0)
}

const esc = (s: string) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))

export function renderApprovalDigest(sections: DigestSection[]): { subject: string; html: string } {
  const total = sections.reduce((n, s) => n + s.count, 0)
  const igToday = sections.find(s => s.key === 'ig_today')?.count ?? 0
  const ordered = [...sections.filter(s => s.urgent), ...sections.filter(s => !s.urgent)]
  const rows = ordered.map(s => `
      <tr><td style="padding:12px ${s.urgent ? '12px' : '0'};border-bottom:1px solid #eee${s.urgent ? ';background:#fff4e5;border-radius:8px' : ''}">
        <a href="${s.link}" style="color:${s.urgent ? '#9a4a00' : '#3f4a28'};font-weight:600;text-decoration:none">${s.urgent ? '⏰ ' : ''}${esc(s.label)}: ${s.count}</a>
        ${s.titles.length ? `<ul style="margin:6px 0 0;padding-inline-start:18px;color:#555;font-size:13px">${s.titles.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
      </td></tr>`).join('')
  return {
    subject: igToday > 0
      ? `⏰ ${igToday} ${igToday === 1 ? 'פוסט לאינסטגרם' : 'פוסטים לאינסטגרם'} לפרסום היום · ${total} פריטים ממתינים לאישור שלך`
      : `☕ ${total} פריטים ממתינים לאישור שלך`,
    html: `<div dir="rtl" style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#222">
      <h2 style="margin:0 0 6px;font-size:18px">ממתין לאישור שלך</h2>
      <p style="margin:0 0 12px;color:#666;font-size:13px">סיכום יומי. שום דבר לא נשלח, לא פורסם ולא הופעל בלי האישור שלך.</p>
      <table style="width:100%;border-collapse:collapse">${rows}</table>
      <p style="margin-top:18px"><a href="${DASHBOARD_URL}/admin/seo-agent?view=inbox" style="display:inline-block;background:#6A7D45;color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600">לדשבורד</a></p>
    </div>`,
  }
}
