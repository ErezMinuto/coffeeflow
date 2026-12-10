// Image model for bag scenes and art-directed renders (owner, 2026-12-10).
//
// Primary: Nano Banana 3 (gemini-nano-banana-3) at imageSize 2K. When that
// call fails (HTTP error, timeout, no image) one retry on Nano Banana Pro
// (gemini-3-pro-image), sent exactly as before this change. The ops_profile
// switch 'visual_image_model' = {"use_nano_banana_3": false} sends the whole
// path back to gemini-3-pro-image (no Nano Banana 3 call at all).
//
// Time: every request has a 150 s idle timeout, and seo-worker-visual's run
// has 220 s (shotBudget.ts). The worker sends what is left of its budget as
// budget_ms; every model call here is capped at what is left of that, and
// never more than MODEL_CALL_MAX_MS.

import { AsyncLocalStorage } from 'node:async_hooks'

export const NANO_BANANA_3 = 'gemini-nano-banana-3'
export const NANO_BANANA_PRO = 'gemini-3-pro-image'
export const DEFAULT_IMAGE_SIZE = '2K'
export const MODEL_CALL_MAX_MS = 148_000
// Kept back from the request budget for the storage upload and the JSON reply.
export const RESPONSE_RESERVE_MS = 6_000
// A fallback call shorter than this cannot render (NB Pro takes ~20-60 s).
export const FALLBACK_MIN_MS = 20_000
// When the fallback is possible, the primary call leaves it this much time,
// unless that would cut the primary below PRIMARY_MIN_MS. NB3 at 2K answers
// in ~14-16 s; SVG layering took 29-56 s in tests, so 60 s still fits.
export const FALLBACK_RESERVE_MS = 45_000
export const PRIMARY_MIN_MS = 60_000

export interface RenderDeadline {
  remainingMs: () => number
  // Timeout for one model call: what is left, never more than MODEL_CALL_MAX_MS.
  callMs: () => number
}

export function renderDeadline(budgetMs: unknown, now: () => number = Date.now, startedAt: number = now()): RenderDeadline {
  const budget = typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0
    ? Math.min(budgetMs, MODEL_CALL_MAX_MS) : MODEL_CALL_MAX_MS
  const end = startedAt + budget - RESPONSE_RESERVE_MS
  const remainingMs = () => Math.max(0, end - now())
  return { remainingMs, callMs: () => Math.min(MODEL_CALL_MAX_MS, remainingMs()) }
}

// Models to try, in order. Flag off → NB Pro alone, as before.
export function sceneModels(useNanoBanana3: boolean): string[] {
  return useNanoBanana3 ? [NANO_BANANA_3, NANO_BANANA_PRO] : [NANO_BANANA_PRO]
}

// Reads ops_profile.visual_image_model. Missing row / unreadable → NB3 on
// (the owner's default); only an explicit false turns it off.
export function useNanoBanana3From(value: unknown): boolean {
  if (value && typeof value === 'object' && (value as Record<string, unknown>).use_nano_banana_3 === false) return false
  return true
}

export function generationConfigFor(model: string, ratio: string, svgLayering: boolean): Record<string, unknown> {
  // NB Pro keeps exactly the config it had before (no imageSize, no task),
  // so the fallback and the switched-off path behave as they always did.
  if (model !== NANO_BANANA_3) return { responseModalities: ['IMAGE', 'TEXT'], imageConfig: { aspectRatio: ratio } }
  const imageConfig: Record<string, unknown> = { aspectRatio: ratio, imageSize: DEFAULT_IMAGE_SIZE }
  if (svgLayering) imageConfig.task = 'SVG_LAYERING'
  return { responseModalities: ['IMAGE', 'TEXT'], imageConfig }
}

export interface ImageParts {
  raster: { b64: string; mime: string } | null   // PNG/JPEG: what is published and checked
  svg: { b64: string; mime: string } | null      // SVG_LAYERING only: live text layers
}

// The raster image and (with SVG layering) the SVG. An SVG is never taken as
// the raster: the size check, the label check and Instagram need pixels.
export function pickImageParts(parts: any[]): ImageParts {
  const out: ImageParts = { raster: null, svg: null }
  for (const p of parts ?? []) {
    const d = p?.inlineData || p?.inline_data
    if (!d?.data) continue
    const mime = String(d.mimeType || d.mime_type || '')
    if (mime.startsWith('image/svg')) { if (!out.svg) out.svg = { b64: d.data, mime } }
    else if (mime.startsWith('image/') && !out.raster) out.raster = { b64: d.data, mime }
  }
  return out
}

export interface SceneRender {
  image: ImageParts | null
  model: string | null          // the model that produced `image`
  errors: string[]              // one line per failed model call
}

export type ModelCaller = (model: string, generationConfig: Record<string, unknown>, timeoutMs: number) => Promise<any[]>

// One render: the first model, then (on error / timeout / no image) the next
// one once, each capped by the deadline. Never throws.
export async function renderWithFallback(
  call: ModelCaller, models: string[], ratio: string, svgLayering: boolean, deadline: RenderDeadline,
): Promise<SceneRender> {
  const out: SceneRender = { image: null, model: null, errors: [] }
  for (const [i, model] of models.entries()) {
    const hasNext = i < models.length - 1
    let timeoutMs = deadline.callMs()
    if (hasNext && timeoutMs - FALLBACK_RESERVE_MS >= PRIMARY_MIN_MS) timeoutMs -= FALLBACK_RESERVE_MS
    if (i > 0 && timeoutMs < FALLBACK_MIN_MS) {
      out.errors.push(`${model}: skipped, ${timeoutMs}ms left in the request budget`)
      break
    }
    if (timeoutMs <= 0) { out.errors.push(`${model}: skipped, no time left in the request budget`); break }
    try {
      const img = pickImageParts(await call(model, generationConfigFor(model, ratio, svgLayering), timeoutMs))
      if (img.raster) { out.image = img; out.model = model; return out }
      out.errors.push(`${model}: no image returned`)
    } catch (e) {
      out.errors.push(`${model}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return out
}

// A deadline that ends `reserveMs` earlier: bag scenes keep time back for the
// real-photo fallback that runs when no render passes.
export function shrinkDeadline(d: RenderDeadline, reserveMs: number): RenderDeadline {
  const remainingMs = () => Math.max(0, d.remainingMs() - reserveMs)
  return { remainingMs, callMs: () => Math.min(MODEL_CALL_MAX_MS, remainingMs()) }
}

// The current request's deadline, for model calls deep in helpers (caption,
// brief rewrite, same-scene check, flash image) that do not take one as a
// parameter. Per request (AsyncLocalStorage), so concurrent requests on one
// isolate do not share it. `current` is replaced once the body (budget_ms)
// has been read.
export interface DeadlineRef { current: RenderDeadline }
const requestDeadline = new AsyncLocalStorage<DeadlineRef>()

export function withRequestDeadline<T>(ref: DeadlineRef, fn: () => Promise<T>): Promise<T> {
  return requestDeadline.run(ref, fn)
}

// Timeout for one model call: what is left of the request's budget (at least
// 1 ms, so a spent budget aborts at once), never above MODEL_CALL_MAX_MS.
export function modelTimeoutMs(): number {
  const ref = requestDeadline.getStore()
  return Math.max(1, ref ? ref.current.callMs() : MODEL_CALL_MAX_MS)
}

// A 2K render's long side is at least 2048 px for every aspect ratio. With
// SVG_LAYERING, Nano Banana 3 came back at 1024x1024 despite imageSize 2K
// (live test 2026-12-10, 56 s), so say so wherever the result is reported.
export const MIN_2K_LONG_SIDE = 2048

export function svgResolutionWarning(
  svgLayering: boolean, model: string | null, dims: { w: number; h: number } | null,
): string | null {
  if (!svgLayering || model !== NANO_BANANA_3 || !dims) return null
  if (Math.max(dims.w, dims.h) >= MIN_2K_LONG_SIDE) return null
  return `SVG_LAYERING render is ${dims.w}x${dims.h}, below the requested ${DEFAULT_IMAGE_SIZE} (Nano Banana 3 does not apply imageSize with SVG_LAYERING)`
}
