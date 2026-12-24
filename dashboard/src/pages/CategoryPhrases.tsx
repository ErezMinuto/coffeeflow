import { Fragment, useEffect, useMemo, useState } from 'react'
import { AlertCircle, ChevronDown, Download, Info, Search } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { CardHead, Dot, Kpi, Kpis, Notice, Segmented, TD, TH, Tone } from '../components/shared/cockpit'

// Which searches Google recorded around one category, and whether the category
// page and its products contain the words. A report only: nothing on this page
// changes the site. Data comes from google-search-sync, mode category_report.

type Match = 'exact' | 'words' | 'missing'
type Field = 'title' | 'description' | 'h1' | 'text'

interface Category { id: number; name: string; parent: number; count: number }
interface PhraseRow {
  phrase: string
  source: 'search_console' | 'google_ideas'
  has_category_words: boolean
  clicks: number
  impressions: number
  prev_impressions: number | null
  prev_clicks: number | null
  pages: { url: string; clicks: number; impressions: number; position: number }[]
  category_position: number | null
  volume: number | null
  category: Record<Field, Match>
  products_exact: number[]
}
interface Report {
  category: { id: number; name: string; url: string; has_text: boolean }
  products: { id: number; name: string; url: string }[]
  period: { days: number; end: string; previous_end: string | null }
  product_tags_at: string | null
  volumes_error: string | null
  rows: PhraseRow[]
}

const FIELDS: { id: Field; label: string }[] = [
  { id: 'title', label: 'כותרת בגוגל' },
  { id: 'description', label: 'תיאור בגוגל' },
  { id: 'h1', label: 'כותרת הדף' },
  { id: 'text', label: 'טקסט הדף' },
]
const MATCH: Record<Match, { label: string; tone: Tone }> = {
  exact: { label: 'מופיע', tone: 'ok' },
  words: { label: 'המילים מופיעות בנפרד', tone: 'warn' },
  missing: { label: 'לא מופיע', tone: 'neutral' },
}
const RANK: Record<Match, number> = { exact: 2, words: 1, missing: 0 }
const PAGE_SIZE = 50

type Filter = 'name' | 'all' | 'absent'

const best = (r: PhraseRow): Match => FIELDS.map(f => r.category[f.id]).reduce((a, b) => (RANK[b] > RANK[a] ? b : a))
const int = (n: number) => n.toLocaleString('he-IL')
const day = (iso: string) => iso.slice(0, 10).split('-').reverse().join('.')
const path = (url: string) => {
  try { return decodeURI(url).replace(/^https?:\/\/[^/]+/, '') || '/' } catch { return url }
}

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('google-search-sync', { body: { mode: 'category_report', ...body } })
  if (error) {
    const context = (error as { context?: unknown }).context
    const detail = context instanceof Response ? await context.json().catch(() => null) : null
    throw new Error(detail?.error ?? error.message)
  }
  return data as T
}

// Searches are typed by strangers: a leading = + - @ would run as a formula in Excel.
const cell = (v: string | number | null) => {
  const s = v == null ? '' : String(v)
  return `"${(typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
}

function downloadCsv(report: Report, rows: PhraseRow[]) {
  const head = ['ביטוי', 'חיפושים בחודש (גוגל)', 'חשיפות', 'חשיפות בתקופה הקודמת', 'קליקים', 'דף מוביל', 'מיקום הדף המוביל', 'מיקום דף הקטגוריה', ...FIELDS.map(f => f.label), 'מוצרים עם הביטוי', 'מוצרים בקטגוריה']
  const lines = rows.map(r => [
    r.phrase, r.volume, r.impressions, r.prev_impressions, r.clicks, r.pages[0] ? path(r.pages[0].url) : '', r.pages[0]?.position.toFixed(1) ?? null,
    r.category_position?.toFixed(1) ?? null, ...FIELDS.map(f => MATCH[r.category[f.id]].label), r.products_exact.length, report.products.length,
  ])
  const url = URL.createObjectURL(new Blob(['\uFEFF' + [head, ...lines].map(l => l.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `ביטויים - ${report.category.name} - ${report.period.end}.csv`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function State({ match }: { match: Match }) {
  return <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><Dot tone={MATCH[match].tone} />{MATCH[match].label}</span>
}

const LINK = 'text-surface-900 underline decoration-surface-300 underline-offset-2 [@media(hover:hover)]:hover:decoration-surface-900'

function Details({ row, report }: { row: PhraseRow; report: Report }) {
  const has = new Set(row.products_exact)
  const lists = [
    { label: 'מוצרים עם הביטוי', items: report.products.filter(p => has.has(p.id)) },
    { label: 'מוצרים בלי הביטוי', items: report.products.filter(p => !has.has(p.id)) },
  ]
  return (
    <div className="grid gap-5 lg:grid-cols-2 px-[18px] py-4 bg-surface-50 text-[13px] text-surface-700">
      <div>
        <p className="font-medium text-surface-900 mb-2">בדף הקטגוריה</p>
        <dl className="space-y-1.5">
          {FIELDS.map(f => (
            <div key={f.id} className="flex justify-between gap-4 max-w-sm"><dt className="text-surface-500">{f.label}</dt><dd><State match={row.category[f.id]} /></dd></div>
          ))}
        </dl>
      </div>
      <div className="min-w-0">
        <p className="font-medium text-surface-900 mb-2">הדפים שגוגל הציג</p>
        {row.pages.length === 0 ? <p className="text-surface-500">האתר לא הוצג לביטוי הזה בתקופה</p> : (
          <ul className="space-y-1.5">
            {row.pages.map(p => (
              <li key={p.url} className="min-w-0">
                <a href={p.url} target="_blank" rel="noopener noreferrer" className={`${LINK} block truncate`}>{path(p.url)}</a>
                <span className="num text-surface-500">מיקום {p.position.toFixed(1)} · {int(p.impressions)} חשיפות · {int(p.clicks)} קליקים</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {lists.map(l => (
        <div key={l.label} className="min-w-0">
          <p className="font-medium text-surface-900 mb-2">{l.label} <span className="num font-normal text-surface-500">{l.items.length}</span></p>
          <ul className="space-y-1 max-h-56 overflow-y-auto">
            {l.items.map(p => <li key={p.id}><a href={p.url} target="_blank" rel="noopener noreferrer" className={`${LINK} block truncate`}>{p.name}</a></li>)}
          </ul>
        </div>
      ))}
    </div>
  )
}

export default function CategoryPhrasesPage() {
  const [categories, setCategories] = useState<Category[] | null>(null)
  const [picked, setPicked] = useState('')
  const [report, setReport] = useState<Report | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<Filter>('name')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [shown, setShown] = useState(PAGE_SIZE)

  useEffect(() => {
    call<{ categories?: Category[] }>({})
      .then(d => {
        if (!d?.categories) throw new Error('השרת עוד לא עודכן לגרסה עם הדוח הזה')
        setCategories(d.categories)
      })
      .catch(e => setError(`רשימת הקטגוריות לא נטענה: ${e.message}`))
  }, [])

  // Two categories can share a name; the parent tells them apart.
  const options = useMemo(() => {
    const names = new Map(categories?.map(c => [c.id, c.name]))
    return (categories ?? []).map(c => ({ id: c.id, label: `${names.has(c.parent) ? `${names.get(c.parent)} › ` : ''}${c.name}` }))
      .sort((a, b) => a.label.localeCompare(b.label, 'he'))
  }, [categories])

  async function run() {
    setRunning(true); setError(''); setReport(null); setOpen(null); setShown(PAGE_SIZE); setQuery(''); setFilter('name')
    try {
      const d = await call<Report>({ category_id: Number(picked) })
      if (!d?.rows) throw new Error('השרת עוד לא עודכן לגרסה עם הדוח הזה')
      setReport(d)
      if (!d.rows.some(r => r.has_category_words)) setFilter('all')
    } catch (e) {
      setError(`הדוח לא הופק: ${(e as Error).message}`)
    }
    setRunning(false)
  }

  const all = report?.rows ?? []
  const counts = { name: all.filter(r => r.has_category_words).length, all: all.length, absent: all.filter(r => best(r) !== 'exact').length }
  const rows = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return (report?.rows ?? []).filter(r =>
      (filter === 'all' || (filter === 'name' ? r.has_category_words : best(r) !== 'exact')) && words.every(w => r.phrase.toLowerCase().includes(w)))
  }, [report, filter, query])

  const sum = (f: (r: PhraseRow) => number) => rows.reduce((s, r) => s + f(r), 0)
  const impressions = sum(r => r.impressions)
  const previous = sum(r => r.prev_impressions ?? 0)
  const hasPrevious = !!report?.period.previous_end
  const hasVolumes = all.some(r => r.volume != null)

  return (
    <div className="space-y-6 fade-up">
      <header className="page-header">
        <div>
          <h1>ביטויים לפי קטגוריה</h1>
          <p className="page-sub">מה מחפשים בגוגל, והאם הביטוי מופיע בדף הקטגוריה ובמוצרים. דוח בלבד, האתר לא משתנה.</p>
        </div>
      </header>

      <form className="card flex flex-col gap-3 lg:flex-row lg:items-end" onSubmit={e => { e.preventDefault(); run() }}>
        <div className="lg:w-96">
          <label htmlFor="category" className="field-label">קטגוריה</label>
          <select id="category" className="field" value={picked} onChange={e => setPicked(e.target.value)} disabled={!categories || running}>
            <option value="">{categories ? 'בחירת קטגוריה' : error ? 'לא נטען' : 'בטעינה...'}</option>
            {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </div>
        <button type="submit" className="btn-primary justify-center" disabled={!picked || running}>{running ? 'הדוח בהכנה...' : 'הפקת דוח'}</button>
      </form>

      {error && <Notice tone="danger" icon={<AlertCircle />}>{error}</Notice>}

      {running && (
        <div className="card-flush p-[18px] space-y-3" role="status">
          <p className="text-[13px] text-surface-500">קריאת נתוני גוגל והדפים באתר</p>
          {Array.from({ length: 6 }).map((_, i) => <div key={i} aria-hidden="true" className="h-3 bg-surface-100 rounded" />)}
        </div>
      )}

      {report && (
        <>
          {report.volumes_error && (
            <Notice tone="warn" icon={<AlertCircle />} title="אין נתוני חיפושים בחודש">
              Keyword Planner של גוגל לא החזיר נתונים. שאר הדוח מבוסס על Search Console ומלא. תשובת גוגל: <span dir="ltr">{report.volumes_error}</span>
            </Notice>
          )}
          {!report.category.has_text && <Notice icon={<Info className="text-surface-500" />}>בדף הקטגוריה לא נמצא טקסט מעבר לכותרת, ולכן "טקסט הדף" ריק.</Notice>}

          <Kpis label="סיכום הביטויים המוצגים">
            <Kpi label="ביטויים" value={int(rows.length)} note="לפי הסינון למטה" />
            <Kpi label="חסרים בדף הקטגוריה" value={int(rows.filter(r => best(r) !== 'exact').length)} note="כביטוי שלם" />
            <Kpi label="חשיפות" value={int(impressions)} note={`${report.period.days} ימים עד ${day(report.period.end)}, מ-Search Console`}
              change={hasPrevious && previous > 0 ? ((impressions - previous) / previous) * 100 : undefined} changeLabel={`לעומת ${report.period.days} הימים הקודמים`} />
            <Kpi label="קליקים" value={int(sum(r => r.clicks))} note={hasPrevious ? `${int(sum(r => r.prev_clicks ?? 0))} בתקופה הקודמת` : 'Search Console'} />
          </Kpis>

          <section className="card-flush overflow-hidden">
            <CardHead title={
              <Segmented<Filter> label="סינון" value={filter} onChange={v => { setFilter(v); setShown(PAGE_SIZE) }} options={[
                { id: 'name', label: <>עם "{report.category.name}" <span className="num text-surface-500 font-normal">{counts.name}</span></> },
                { id: 'all', label: <>הכל <span className="num text-surface-500 font-normal">{counts.all}</span></> },
                { id: 'absent', label: <>חסר בדף <span className="num text-surface-500 font-normal">{counts.absent}</span></> },
              ]} />
            }>
              <div className="flex w-full lg:w-auto gap-2">
                <div className="relative flex-1 lg:w-60">
                  <Search size={16} aria-hidden="true" className="absolute start-3 top-1/2 -translate-y-1/2 text-surface-400 pointer-events-none" />
                  <input type="search" value={query} onChange={e => { setQuery(e.target.value); setShown(PAGE_SIZE) }} placeholder="חיפוש ביטוי" aria-label="חיפוש ביטוי" className="field ps-9" />
                </div>
                <button type="button" className="btn-secondary" onClick={() => downloadCsv(report, rows)} disabled={!rows.length}><Download size={16} strokeWidth={1.7} aria-hidden="true" />אקסל</button>
              </div>
            </CardHead>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-surface-50 border-b border-surface-200">
                    <th scope="col" className={`${TH} text-right ps-[18px]`}>ביטוי</th>
                    {hasVolumes && <th scope="col" className={`${TH} text-left`}>חיפושים בחודש</th>}
                    <th scope="col" className={`${TH} text-left`}>חשיפות</th>
                    <th scope="col" className={`${TH} text-left hidden lg:table-cell`}>תקופה קודמת</th>
                    <th scope="col" className={`${TH} text-left hidden lg:table-cell`}>מיקום מוביל</th>
                    <th scope="col" className={`${TH} text-right`}>בדף הקטגוריה</th>
                    <th scope="col" className={`${TH} text-left hidden lg:table-cell`}>במוצרים</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && <tr><td colSpan={7} className="text-center py-12 text-[13px] text-surface-500">אין ביטויים בסינון הזה</td></tr>}
                  {rows.slice(0, shown).map(r => (
                    <Fragment key={r.phrase}>
                      <tr className="border-t border-surface-200 first:border-t-0 [@media(hover:hover)]:hover:bg-surface-50 transition-colors duration-150">
                        <td className="px-4 ps-[18px] py-1.5 font-medium text-surface-900">
                          <button type="button" aria-expanded={open === r.phrase} onClick={() => setOpen(open === r.phrase ? null : r.phrase)} className="inline-flex items-center gap-1.5 min-h-9 text-right cursor-pointer">
                            <ChevronDown size={15} aria-hidden="true" className={`shrink-0 text-surface-400 transition-transform duration-150 ${open === r.phrase ? 'rotate-180' : ''}`} />{r.phrase}
                          </button>
                        </td>
                        {hasVolumes && <td className={`${TD} text-left text-surface-900`}>{r.volume == null ? '—' : int(r.volume)}</td>}
                        <td className={`${TD} text-left text-surface-900`}>{int(r.impressions)}</td>
                        <td className={`${TD} text-left text-surface-600 hidden lg:table-cell`}>{r.prev_impressions == null ? '—' : int(r.prev_impressions)}</td>
                        <td className={`${TD} text-left text-surface-600 hidden lg:table-cell`}>{r.pages[0] ? r.pages[0].position.toFixed(1) : '—'}</td>
                        <td className={`${TD} text-surface-700 text-[13px]`}><State match={best(r)} /></td>
                        <td className={`${TD} text-left text-surface-600 hidden lg:table-cell whitespace-nowrap`}>{r.products_exact.length} מתוך {report.products.length}</td>
                      </tr>
                      {open === r.phrase && <tr><td colSpan={7} className="p-0 border-t border-surface-200"><Details row={r} report={report} /></td></tr>}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {rows.length > shown && (
              <div className="p-3 border-t border-surface-200 text-center"><button type="button" className="btn-secondary" onClick={() => setShown(n => n + PAGE_SIZE)}>עוד {Math.min(PAGE_SIZE, rows.length - shown)} ביטויים</button></div>
            )}
          </section>

          <div className="text-[12.5px] text-surface-500 leading-relaxed space-y-1">
            <p>מאיפה הנתונים: חשיפות, קליקים ומיקום מ-Search Console. כשגוגל מציג שני דפים שלנו באותו חיפוש, שתי החשיפות נספרות, וגוגל לא מוסר חיפושים נדירים מאוד.{hasVolumes && ' חיפושים בחודש מ-Keyword Planner: ממוצע בישראל, מעוגל על ידי גוגל.'}</p>
            <p>איך נבדקת ההתאמה: השוואת מילים בלבד, בלי AI. "הקפה" נחשב כמו "קפה", אבל יחיד ורבים ("פול" ו"פולי") הם מילים שונות. הטקסטים נקראו עכשיו מהאתר{report.product_tags_at && `, ורק הכותרת והתיאור בגוגל של המוצרים הם מסריקה מ-${day(report.product_tags_at)}`}.</p>
          </div>
        </>
      )}
    </div>
  )
}
