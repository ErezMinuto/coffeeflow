import { assertEquals } from 'jsr:@std/assert@1'
import {
  findKeywordOwner, normalizeKeyword, ownedPageConflict, parseKeywordOwners,
  OWNED_PAGE_STATUS, type KeywordOwnersConfig,
} from './seo_keyword_owners.ts'
import { cannibalVerdict } from './blog_keyword_gate.ts'

const CAT = 'https://www.minuto.co.il/product-category/פולי-קפה/'
const cfg = (mode: string) => parseKeywordOwners({
  mode,
  owners: [
    { keyword: 'פולי קפה', page: CAT, variants: ['פולי קפה טריים'] },
    { keyword: 'bad', page: 'not-a-url' },
    { keyword: '', page: CAT },
    'junk',
  ],
})

Deno.test('parse: keeps valid owners, drops malformed, unknown mode is off', () => {
  const c = cfg('enforce')
  assertEquals(c.mode, 'enforce')
  assertEquals(c.owners.length, 1)
  assertEquals(cfg('weird').mode, 'off')
  assertEquals(parseKeywordOwners(null), { mode: 'off', owners: [] })
  assertEquals(parseKeywordOwners({ mode: 'enforce', owners: [] }).mode, 'off')
})

Deno.test('match: equal after normalisation, variants count, broader phrases do not', () => {
  const o = cfg('enforce').owners
  assertEquals(findKeywordOwner('  פולי   קפה! ', o)?.page, CAT)
  assertEquals(findKeywordOwner('פולי קפה טריים', o)?.page, CAT)
  assertEquals(findKeywordOwner('פולי קפה מברזיל', o), null)
  assertEquals(findKeywordOwner('', o), null)
  assertEquals(normalizeKeyword('קפֶה "ספשלטי"'), 'קפה ספשלטי')
})

const loader = (c: KeywordOwnersConfig) => () => Promise.resolve(c)

Deno.test('enforce returns an owned_page conflict; off and no match return null', async () => {
  const hit = await ownedPageConflict('פולי קפה', 't', 'writer', loader(cfg('enforce')))
  assertEquals(hit?.status, OWNED_PAGE_STATUS)
  assertEquals(hit?.link, CAT)
  assertEquals(await ownedPageConflict('פולי קפה', 't', 'writer', loader(cfg('off'))), null)
  assertEquals(await ownedPageConflict('מקינטה', 't', 'queue', loader(cfg('enforce'))), null)
})

Deno.test('dry_run never blocks', async () => {
  assertEquals(await ownedPageConflict('פולי קפה', 't', 'queue', loader(cfg('dry_run'))), null)
})

Deno.test('cannibalVerdict blocks an owned page and names it', () => {
  const v = cannibalVerdict({ checked: true, conflicts: [{ id: 0, title: 'x', status: OWNED_PAGE_STATUS, link: CAT }] })
  assertEquals(v.block, true)
  assertEquals(v.reason.includes(CAT), true)
})
