// deno test supabase/functions/_shared/health_topics_test.ts

import { assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import { firstHealthHit, healthTerm, htmlHeadings } from './health_topics.ts'

Deno.test('health titles and headings from the real blog are caught', () => {
  const hits = [
    'על שתיית קפה והורדה במשקל',
    'האם שתיית 3-4 כוסות קפה ביום מורידה את הסיכון למוות?',
    'האם קפה שחור בריא? קפאין, קלוריות וכולסטרול',
    'כמה קלוריות יש בקפה שחור?',
    'מה הקשר בין קפה שחור לכולסטרול?',
    'ומה לגבי קפה שחור בהריון?',
    'קפה ובריאות: מה מחקר של 13 שנה על 354,000 איש לימד אותנו',
    'קפה ובריאות הכבד',
    'Is coffee healthy? Antioxidants explained',
    'Coffee and pregnancy',
  ]
  for (const t of hits) assertEquals(healthTerm(t) !== null, true, t)
})

Deno.test('coffee words that look like health terms are not caught', () => {
  const clean = [
    'קפה קניה AA+: חמיצות פירות יער, גוף עשיר',
    'Jungle Java: קפה קוסטה ריקה עם גוף מלא, שוקולד וסיומת מתוקה',
    'קלייה כבדה או בינונית?',                       // כבד = heavy
    'גוף כבד וסיומת ארוכה',
    'משקל לקפה: למה כדאי לשקול כל מנה',              // משקל = scale
    'קפה נטול קפאין ספיישלטי, המדריך המלא',          // caffeine alone is fine
    'כמה קפאין יש באספרסו?',
    'לב העניין: טחינה נכונה',                         // לב = heart (of the matter)
    'מדריך V60 מקצועי, חליטת קפה פילטר צעד אחר צעד',
    'מטחנת קפה ידנית: טבלת טחינה לפי שיטת חליטה',
    'Breville Barista Pro review',
    'Clever Dripper brew guide',
  ]
  for (const t of clean) assertEquals(healthTerm(t), null, t)
})

Deno.test('Hebrew prefixes attach to the term', () => {
  assertEquals(healthTerm('והבריאות שלכם'), 'בריאות')
  assertEquals(healthTerm('לבריאות'), 'בריאות')
  assertEquals(healthTerm('ובהריון'), 'הריון')
})

Deno.test('a term inside another word is not a match', () => {
  assertEquals(healthTerm('תבריא'), null)          // ת is not a prefix letter
  assertEquals(healthTerm('dietrich espresso'), 'diet') // English matches word starts: documented trade-off
})

Deno.test('firstHealthHit returns the first matching text, tags stripped', () => {
  const hit = firstHealthHit(['איך מכינים קפה שחור', '<strong>האם קפה שחור בריא?</strong>'])
  assertEquals(hit, { text: 'האם קפה שחור בריא?', term: 'בריא' })
  assertEquals(firstHealthHit(['איך מכינים קפה שחור', null, undefined, '']), null)
})

Deno.test('htmlHeadings reads h1-h6 as plain text', () => {
  assertEquals(htmlHeadings('<h1>A</h1><p>x</p><h2 id="z">B <em>c</em></h2><h3>D</h3>'), ['A', 'B c', 'D'])
})
