import { assert, assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import {
  FALLBACK_RESERVE_MS, MODEL_CALL_MAX_MS, NANO_BANANA_3, NANO_BANANA_PRO, RESPONSE_RESERVE_MS,
  generationConfigFor, pickImageParts, renderDeadline, renderWithFallback, sceneModels, shrinkDeadline, useNanoBanana3From,
} from './scene_model.ts'

const PNG = { inlineData: { mimeType: 'image/png', data: 'cG5n' } }
const SVG = { inlineData: { mimeType: 'image/svg+xml', data: 'c3Zn' } }
const clock = (t = { now: 0 }) => ({ t, now: () => t.now })

Deno.test('deadline: never above 148 s, starts at the request', () => {
  const c = clock()
  assertEquals(renderDeadline(undefined, c.now).callMs(), MODEL_CALL_MAX_MS - RESPONSE_RESERVE_MS)
  assertEquals(renderDeadline(300_000, c.now).callMs(), MODEL_CALL_MAX_MS - RESPONSE_RESERVE_MS)
  assertEquals(renderDeadline(60_000, c.now).callMs(), 60_000 - RESPONSE_RESERVE_MS)
  const d = renderDeadline(60_000, c.now, -10_000)       // request arrived 10 s ago
  assertEquals(d.remainingMs(), 50_000 - RESPONSE_RESERVE_MS)
  c.t.now = 1_000_000
  assertEquals(d.remainingMs(), 0)
  assertEquals(shrinkDeadline(renderDeadline(60_000, () => 0), 10_000).callMs(), 50_000 - RESPONSE_RESERVE_MS)
})

Deno.test('switch: only an explicit false turns Nano Banana 3 off', () => {
  assertEquals(useNanoBanana3From(null), true)
  assertEquals(useNanoBanana3From({}), true)
  assertEquals(useNanoBanana3From({ use_nano_banana_3: false }), false)
  assertEquals(sceneModels(true), [NANO_BANANA_3, NANO_BANANA_PRO])
  assertEquals(sceneModels(false), [NANO_BANANA_PRO])
})

Deno.test('config: 2K + SVG task on NB3 only; NB Pro unchanged', () => {
  assertEquals(generationConfigFor(NANO_BANANA_3, '9:16', false).imageConfig, { aspectRatio: '9:16', imageSize: '2K' })
  assertEquals(generationConfigFor(NANO_BANANA_3, '1:1', true).imageConfig, { aspectRatio: '1:1', imageSize: '2K', task: 'SVG_LAYERING' })
  assertEquals(generationConfigFor(NANO_BANANA_PRO, '1:1', true).imageConfig, { aspectRatio: '1:1' })
})

Deno.test('parts: SVG is never the raster', () => {
  const r = pickImageParts([{ text: 'x' }, SVG, PNG])
  assertEquals(r.raster?.mime, 'image/png')
  assertEquals(r.svg?.mime, 'image/svg+xml')
  assertEquals(pickImageParts([SVG]).raster, null)
})

Deno.test('fallback: NB3 ok → no fallback call', async () => {
  const calls: string[] = []
  const r = await renderWithFallback(async (m) => { calls.push(m); return [PNG] }, sceneModels(true), '1:1', false, renderDeadline(undefined, () => 0))
  assertEquals(calls, [NANO_BANANA_3])
  assertEquals(r.model, NANO_BANANA_3)
})

Deno.test('fallback: NB3 error / no image → NB Pro once, and the primary leaves it time', async () => {
  for (const fail of [async () => { throw new Error('timeout') }, async () => [{ text: 'sorry' }]]) {
    const calls: Array<[string, number]> = []
    const r = await renderWithFallback(async (m, _c, ms) => { calls.push([m, ms]); if (m === NANO_BANANA_3) return await fail(); return [PNG] },
      sceneModels(true), '1:1', false, renderDeadline(undefined, () => 0))
    assertEquals(calls.map(c => c[0]), [NANO_BANANA_3, NANO_BANANA_PRO])
    assertEquals(calls[0][1], MODEL_CALL_MAX_MS - RESPONSE_RESERVE_MS - FALLBACK_RESERVE_MS)
    assert(calls.every(c => c[1] <= MODEL_CALL_MAX_MS))
    assertEquals(r.model, NANO_BANANA_PRO)
    assertEquals(r.errors.length, 1)
  }
})

Deno.test('fallback: both fail → no image, two errors, no third call', async () => {
  let n = 0
  const r = await renderWithFallback(async () => { n++; throw new Error('500') }, sceneModels(true), '1:1', false, renderDeadline(undefined, () => 0))
  assertEquals(n, 2)
  assertEquals(r.image, null)
  assertEquals(r.errors.length, 2)
})

Deno.test('fallback: skipped when the budget is spent', async () => {
  const t = { now: 0 }
  const calls: string[] = []
  const r = await renderWithFallback(async (m) => { calls.push(m); t.now += 140_000; throw new Error('timeout') },
    sceneModels(true), '1:1', false, renderDeadline(undefined, () => t.now))
  assertEquals(calls, [NANO_BANANA_3])
  assert(r.errors[1].includes('skipped'))
})

Deno.test('switch off: NB Pro alone', async () => {
  const calls: string[] = []
  await renderWithFallback(async (m) => { calls.push(m); throw new Error('x') }, sceneModels(false), '1:1', false, renderDeadline(undefined, () => 0))
  assertEquals(calls, [NANO_BANANA_PRO])
})

Deno.test('request deadline: helpers read the current request budget, per request', async () => {
  const { modelTimeoutMs, withRequestDeadline } = await import('./scene_model.ts')
  assertEquals(modelTimeoutMs(), MODEL_CALL_MAX_MS)                        // outside a request
  const ref = { current: renderDeadline(undefined, () => 0) }
  await withRequestDeadline(ref, async () => {
    assertEquals(modelTimeoutMs(), MODEL_CALL_MAX_MS - RESPONSE_RESERVE_MS)
    ref.current = renderDeadline(30_000, () => 0)                          // budget_ms read
    await Promise.resolve()
    assertEquals(modelTimeoutMs(), 30_000 - RESPONSE_RESERVE_MS)
    ref.current = renderDeadline(30_000, () => 1_000_000, 0)               // spent
    assertEquals(modelTimeoutMs(), 1)
  })
  const other = { current: renderDeadline(50_000, () => 0) }
  await withRequestDeadline(other, async () => assertEquals(modelTimeoutMs(), 50_000 - RESPONSE_RESERVE_MS))
})

Deno.test('svg resolution warning: only NB3 + SVG_LAYERING below 2K', async () => {
  const { svgResolutionWarning } = await import('./scene_model.ts')
  assert(svgResolutionWarning(true, NANO_BANANA_3, { w: 1024, h: 1024 })?.includes('1024x1024'))
  assertEquals(svgResolutionWarning(true, NANO_BANANA_3, { w: 2048, h: 2048 }), null)
  assertEquals(svgResolutionWarning(true, NANO_BANANA_3, { w: 1536, h: 2752 }), null)
  assertEquals(svgResolutionWarning(false, NANO_BANANA_3, { w: 1024, h: 1024 }), null)
  assertEquals(svgResolutionWarning(true, NANO_BANANA_PRO, { w: 1024, h: 1024 }), null)   // fallback: no SVG asked
  assertEquals(svgResolutionWarning(true, NANO_BANANA_3, null), null)
})
