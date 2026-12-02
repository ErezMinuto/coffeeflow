// Owner rule (2026-12-02): no health content on the Minuto blog.
//
// One list of health terms, used by every gate on the way to a blog post:
// planning (organic-orchestrator, strategist-brain), the writer's prompt, FAQ
// proposals and blog-publish. Matched on titles, keywords, headings and FAQ
// questions, not on running text: an article about brewing may say "healthy
// crema" in passing, but a heading or a title about health is a health section.
//
// Chosen to avoid false alarms. "כבד" alone means "heavy / full body" in
// tasting notes and "לב" is part of many words, so those count only inside a
// health phrase. "קפאין" alone is not health (decaf guides, caffeine amounts).
//
// Hebrew has no word boundary for \b and attaches prefixes (ה ו ב ל מ ש כ), so
// a term matches at the start of a word, after up to two prefix letters.

const HE_TERMS = [
  'בריאות', 'בריא', 'בריאה', 'בריאים', 'בריאותי', 'בריאותיים',
  'הרזיה', 'ירידה במשקל', 'הורדה במשקל', 'הורדת משקל', 'עלייה במשקל', 'להרזות', 'דיאטה', 'דיאטטי',
  'כולסטרול', 'סוכרת', 'לחץ דם', 'סרטן', 'אלצהיימר', 'פרקינסון', 'דמנציה',
  'נוגדי חמצון', 'נוגד חמצון', 'אנטיאוקסידנט', 'פוליפנול',
  'תמותה', 'תוחלת חיים', 'מוות', 'הריון', 'הנקה', 'פוריות',
  'מטבוליזם', 'חילוף חומרים', 'קלוריות', 'קלוריה',
  'מחלה', 'מחלות', 'מחלת', 'רפואי', 'רפואית', 'רפואה', 'תרופה', 'תרופות',
  'בריאות הלב', 'מחלות לב', 'התקף לב', 'שבץ', 'כבד שומני', 'בריאות הכבד', 'מחלות כבד',
  'עיכול', 'צרבת', 'כיב', 'נדודי שינה', 'דופק', 'חרדה', 'דיכאון', 'מיגרנה', 'כאבי ראש',
  'השפעות בריאותיות', 'יתרונות בריאותיים', 'סיכון',
]

const EN_TERMS = [
  'health', 'healthy', 'healthier', 'cholesterol', 'diabetes', 'cancer', 'alzheimer', 'parkinson', 'dementia',
  'weight loss', 'lose weight', 'diet', 'calorie', 'calories', 'antioxidant', 'polyphenol',
  'mortality', 'longevity', 'pregnan', 'breastfeed', 'fertility', 'metabolism',
  'disease', 'medical', 'medicine', 'blood pressure', 'heart attack', 'stroke', 'liver',
  'digestion', 'heartburn', 'insomnia', 'anxiety', 'depression', 'migraine',
]

const HE_PREFIX = '[והבלמשכ]{0,2}'
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Hebrew: start of text or a non-Hebrew-letter before the (prefixed) term.
const HE_RE = new RegExp(`(?:^|[^\\u05D0-\\u05EA])${HE_PREFIX}(${HE_TERMS.map(esc).sort((a, b) => b.length - a.length).join('|')})`, 'u')
// English: a word starting with the term (so "pregnan" covers pregnancy/pregnant).
const EN_RE = new RegExp(`\\b(${EN_TERMS.map(esc).sort((a, b) => b.length - a.length).join('|')})`, 'i')

/** The health term a short text (title, keyword, heading, FAQ question) is about, or null. */
export function healthTerm(text: unknown): string | null {
  const s = String(text ?? '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ')
  if (!s.trim()) return null
  const he = HE_RE.exec(s)
  if (he) return he[1]
  const en = EN_RE.exec(s)
  return en ? en[1].toLowerCase() : null
}

/** The first of several short texts that is about health, with its term. */
export function firstHealthHit(texts: unknown[]): { text: string; term: string } | null {
  for (const t of texts) {
    const term = healthTerm(t)
    if (term) return { text: String(t).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120), term }
  }
  return null
}

/** The h1–h6 headings of an HTML document, as plain text. */
export function htmlHeadings(html: unknown): string[] {
  const out: string[] = []
  const re = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi
  let m: RegExpExecArray | null
  const s = String(html ?? '')
  while ((m = re.exec(s))) out.push(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
  return out
}

/** The rule as one line, for prompts and refusal messages. */
export const HEALTH_RULE =
  'No health content on the Minuto blog (owner rule): no articles, sections, headings or FAQ answers about health, ' +
  'medical effects, diseases, weight loss, calories, cholesterol, pregnancy or longevity. Write about taste, origin, ' +
  'roasting, brewing and equipment. Stating how much caffeine a drink has is fine; what caffeine does to the body is not.'
