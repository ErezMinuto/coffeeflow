// Ad images for the brain chat (owner, 2026-12-09).
//
// The brain could draft a Meta ad but had no way to make its image: it told
// the owner to photograph something and paste a link. This lets it queue an
// image on the existing Instagram image pipeline (seo-worker-visual: the shot
// library, Minuto's real photos as references, visual QA), WITHOUT an
// instagram_post, and then hand the finished image to draft_meta_campaign.
//
//   make_ad_image          → one visual_generation task, brief.purpose='meta_ad'
//   draft_meta_campaign    → visual_task_id resolves to that task's image_url
//
// purpose='meta_ad' keeps the daily IG cadence (mission-worker) from treating
// the finished image as an unposted Instagram render and posting it.

import { insertTasks } from "../seo-agent/db.ts";
import { applyPlannedShot, isShotType } from "../_shared/shot_library.ts";
import { AD_IMAGE_PURPOSE } from "../_shared/ad_image_purpose.ts";
export { AD_IMAGE_PURPOSE, isAdImageBrief } from "../_shared/ad_image_purpose.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

// feed_square 1:1 and feed_portrait 4:5 for the feed, story 9:16 for stories/reels placements.
export const AD_ASPECTS = ["feed_square", "feed_portrait", "story"] as const;
type AdAspect = typeof AD_ASPECTS[number];

export interface AdImageResult { text: string; data: Record<string, unknown> | null }

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const refused = (why: string): AdImageResult => ({
  text: `NOT queued: ${why} No image will arrive. Fix it or tell the owner.`,
  data: { ok: false, error: why },
});

/**
 * The visual_generation brief for an ad image, or the reason it can't be made.
 * Pure (no I/O), so the rules are unit-tested.
 */
export function buildAdImageBrief(
  input: Record<string, unknown>,
  opts: { shotLibraryEnabled: boolean },
): { ok: true; brief: Record<string, unknown>; note?: string } | { ok: false; error: string } {
  const caption = str(input.ad_text_he);
  if (!caption) return { ok: false, error: "ad_text_he is required (the ad's Hebrew primary text: the image is made for it)." };
  const shotType = str(input.shot_type);
  if (!isShotType(shotType)) return { ok: false, error: `shot_type must be one of the shot menu (got "${shotType || "nothing"}").` };
  const aspect = (str(input.aspect) || "feed_portrait") as AdAspect;
  if (!AD_ASPECTS.includes(aspect)) return { ok: false, error: `aspect must be one of ${AD_ASPECTS.join(", ")} (got "${aspect}").` };
  const slots = input.shot_slots && typeof input.shot_slots === "object" && !Array.isArray(input.shot_slots)
    ? input.shot_slots as Record<string, unknown> : {};

  const picked = applyPlannedShot({
    scene_brief: str(input.scene_brief),
    aspect,
    render_mode: "no_bag",
    destination: "ig_post",
    shot_type: shotType,
    shot_slots: slots,
  }, { enabled: opts.shotLibraryEnabled, caption });
  const brief = { ...picked.brief, purpose: AD_IMAGE_PURPOSE };
  return { ok: true, brief, ...(picked.note ? { note: picked.note } : {}) };
}

/** make_ad_image: queue one render, no Instagram post. */
export async function queueAdImage(supabase: Db, input: Record<string, unknown>): Promise<AdImageResult> {
  const title = str(input.title);
  if (!title) return refused("title is required.");
  const built = buildAdImageBrief(input, { shotLibraryEnabled: Deno.env.get("SHOT_LIBRARY_ENABLED") === "true" });
  if (!built.ok) return refused(built.error);
  const rationale = `[brain ad image] ${title}`;

  // A chat tool can fire twice for one approval: same title within 15 minutes
  // = the same image.
  const since = new Date(Date.now() - 15 * 60_000).toISOString();
  const { data: dupe } = await supabase.from("seo_tasks")
    .select("id, status").eq("task_type", "visual_generation").eq("rationale", rationale)
    .gte("created_at", since).limit(1).maybeSingle();
  if (dupe) {
    return {
      text: `This ad image was already queued minutes ago (visual_task_id ${dupe.id}, status ${dupe.status}). Nothing new was queued.`,
      data: { ok: true, kind: "ad_image", visual_task_id: dupe.id, existed: true },
    };
  }

  let id: string | undefined;
  try {
    const [row] = await insertTasks(supabase, [{
      task_type: "visual_generation",
      // deno-lint-ignore no-explicit-any
      brief_data: built.brief as any,
      rationale,
      orchestrator_run_id: crypto.randomUUID(),
    }]);
    id = row?.id;
  } catch (e: unknown) {
    return { text: `Ad image FAILED to queue: ${(e as Error)?.message ?? e}. Nothing was created.`, data: { ok: false, error: String((e as Error)?.message ?? e) } };
  }
  if (!id) return { text: "Ad image FAILED to queue: no row returned. Nothing was created.", data: { ok: false, error: "no row" } };
  return {
    text: `Ad image queued (visual_task_id ${id}, ${built.brief.aspect}${built.note ? `; ${built.note}` : ""}). ` +
      `It renders in about 3-5 minutes on the Instagram image pipeline, with visual QA. It is NOT posted anywhere. ` +
      `You CANNOT tell the owner when it is ready: you only run when they write. The chat shows a card under your reply that ` +
      `updates by itself and displays the image when it is done, with approve / another-image buttons. Tell the owner exactly that ` +
      `("the image will appear right here in the chat in a few minutes"); never say you will update them, notify them or come back. ` +
      `On a later turn it also appears under "Ad images" in your live data: only after the owner's yes on the image, pass visual_task_id to draft_meta_campaign.`,
    data: { ok: true, kind: "ad_image", visual_task_id: id },
  };
}

/**
 * draft_meta_campaign's visual_task_id → the public image URL Meta fetches,
 * or why it can't be used. Pure, on the task row.
 */
export function adImageUrlFrom(
  task: { task_type?: string; status?: string; result_data?: Record<string, unknown> | null } | null,
): { ok: true; image_url: string; qa_passed: boolean } | { ok: false; error: string } {
  if (!task) return { ok: false, error: "no task with that visual_task_id" };
  if (task.task_type !== "visual_generation") return { ok: false, error: "visual_task_id is not an image task" };
  if (task.status === "pending" || task.status === "processing") return { ok: false, error: "the image is still rendering; try again in a few minutes" };
  if (task.status !== "completed") return { ok: false, error: `the image did not render (status ${task.status}); make a new one with make_ad_image` };
  const rd = task.result_data ?? {};
  if (rd.carousel) return { ok: false, error: "that image task is a carousel; a single-image ad needs one image" };
  const url = str(rd.image_url);
  if (!/^https:\/\//.test(url)) return { ok: false, error: "the image task has no public image_url" };
  return { ok: true, image_url: url, qa_passed: rd.qa_passed === true };
}

export async function resolveAdImageUrl(supabase: Db, visualTaskId: string) {
  const { data } = await supabase.from("seo_tasks")
    .select("task_type, status, result_data").eq("id", visualTaskId).maybeSingle();
  return adImageUrlFrom(data ?? null);
}

/** Live-data block: the brain's recent ad images, newest first. */
export async function recentAdImagesBlock(supabase: Db): Promise<string> {
  try {
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const { data } = await supabase.from("seo_tasks")
      .select("id, status, rationale, created_at, brief_data->>aspect, result_data->>image_url, result_data->>qa_passed, error_msg")
      .eq("task_type", "visual_generation").eq("brief_data->>purpose", AD_IMAGE_PURPOSE)
      .gte("created_at", since).order("created_at", { ascending: false }).limit(8);
    const rows = (data ?? []) as Array<Record<string, string | null>>;
    if (rows.length === 0) return "  (none yet)";
    return rows.map((r) => {
      const name = String(r.rationale ?? "").replace(/^\[brain ad image\]\s*/, "").slice(0, 60);
      const state = r.status === "completed" && !r.image_url
        ? "FINISHED WITHOUT AN IMAGE (do not use; make a new one)"
        : r.status === "completed"
        ? `READY ${r.image_url}${r.qa_passed === "true" ? "" : " (visual QA flagged it: check it closely with the owner)"}`
        : r.status === "failed" ? `FAILED ${String(r.error_msg ?? "").slice(0, 80)}` : "rendering…";
      return `  • [${String(r.created_at).slice(0, 10)}] visual_task_id=${r.id} | ${name} | ${r.aspect} | ${state}`;
    }).join("\n");
  } catch (e: unknown) {
    return `  (could not load: ${(e as Error)?.message ?? e})`;
  }
}
