// Plain word matching for the category phrase report. No model, no scoring:
// a phrase is found in a text or it is not, by the rules below.
//
//   exact   the phrase's words appear next to each other, in order
//   words   every word appears in the text, but not together
//   missing at least one word does not appear
//
// Rules: letter case, vowel points, quotes and geresh are ignored; dashes count
// as spaces. A word in the text may carry one or two Hebrew prefix letters
// ("הקפה" counts as "קפה"). Singular/plural and synonyms are different words.

export type Match = 'exact' | 'words' | 'missing'

const BREAK = '¶' // a sentence, cell or block boundary: a phrase never runs across it
const PREFIX = /^[והבלמשכ]$/

export function decodeEntities(s: string): string {
  const named: Record<string, string> = { nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' }
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] !== '#') return named[e.toLowerCase()] ?? whole
    const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '
  })
}

// Visible text only: comments, scripts and styles are dropped.
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<\/?(?:p|div|section|article|header|footer|h[1-6]|li|ul|ol|tr|td|th|table|br|hr|figure|figcaption|blockquote|details|summary|button)\b[^>]*>/gi, `\n`)
      .replace(/<[^>]+>/g, ''),
  )
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[\u0591-\u05BD\u05BF-\u05C7\u200B-\u200F\u202A-\u202E\u2060-\u2069]/g, '')
    .replace(/["'`´’‘”“״׳]/g, '')
    .replace(/[\n\r|•;:!?()[\]{}]+/g, ` ${BREAK} `)
    .replace(/[.,](?=\s|$)/g, ` ${BREAK} `)
    .replace(/[^\p{L}\p{N}¶.,]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

export const phraseTokens = (phrase: string): string[] => tokenize(phrase).filter((t) => t !== BREAK)

// The key that makes two spellings of one phrase the same row.
export const phraseKey = (phrase: string): string => phraseTokens(phrase).join(' ')

function sameWord(inText: string, wanted: string): boolean {
  if (inText === wanted) return true
  const extra = inText.length - wanted.length
  if (extra < 1 || extra > 2 || wanted.length < 3 || !/^[א-ת]/.test(wanted) || !inText.endsWith(wanted)) return false
  return [...inText.slice(0, extra)].every((c) => PREFIX.test(c))
}

export function matchTokens(text: readonly string[], phrase: readonly string[]): Match {
  if (!phrase.length) return 'missing'
  for (let i = 0; i + phrase.length <= text.length; i++) {
    let j = 0
    while (j < phrase.length && sameWord(text[i + j], phrase[j])) j++
    if (j === phrase.length) return 'exact'
  }
  return phrase.every((w) => text.some((t) => sameWord(t, w))) ? 'words' : 'missing'
}

export const matchText = (text: string, phrase: string): Match => matchTokens(tokenize(text), phraseTokens(phrase))
