// A visual_generation task the brain chat made as a Meta ad image
// (marketing-advisor/ad_image.ts). It renders on the Instagram image pipeline
// (destination 'ig_post'), but it is not an Instagram visual: the daily IG
// cadence (mission-worker) must never post it or count it.
export const AD_IMAGE_PURPOSE = 'meta_ad'

/** True when a visual_generation brief is an ad image (not an Instagram visual). */
export function isAdImageBrief(brief: unknown): boolean {
  return !!brief && typeof brief === 'object' &&
    String((brief as { purpose?: unknown }).purpose ?? '') === AD_IMAGE_PURPOSE
}
