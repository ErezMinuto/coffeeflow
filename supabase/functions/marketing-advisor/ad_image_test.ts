import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { adImageUrlFrom, buildAdImageBrief, isAdImageBrief } from "./ad_image.ts";

Deno.test("ad image brief: a roastery shot for the ad text, tagged meta_ad", () => {
  const r = buildAdImageBrief({ ad_text_he: "קפה טרי לבית הקפה שלך", shot_type: "roastery", aspect: "feed_square" }, { shotLibraryEnabled: true });
  if (!r.ok) throw new Error(r.error);
  assertEquals(r.brief.purpose, "meta_ad");
  assertEquals(r.brief.destination, "ig_post");
  assertEquals(r.brief.aspect, "feed_square");
  assertEquals(r.brief.shot_type, "roastery");
  assertEquals(r.brief.caption_he, "קפה טרי לבית הקפה שלך");
  assertEquals(isAdImageBrief(r.brief), true);
});

Deno.test("ad image brief: defaults to 4:5 portrait", () => {
  const r = buildAdImageBrief({ ad_text_he: "x", shot_type: "bar_moment" }, { shotLibraryEnabled: true });
  if (!r.ok) throw new Error(r.error);
  assertEquals(r.brief.aspect, "feed_portrait");
});

Deno.test("ad image brief: refuses missing text, unknown shot, bad aspect", () => {
  const a = buildAdImageBrief({ shot_type: "roastery" }, { shotLibraryEnabled: true });
  assertEquals(a.ok, false);
  const b = buildAdImageBrief({ ad_text_he: "x", shot_type: "drone_flyover" }, { shotLibraryEnabled: true });
  assertEquals(b.ok, false);
  const c = buildAdImageBrief({ ad_text_he: "x", shot_type: "roastery", aspect: "reel_cover" }, { shotLibraryEnabled: true });
  if (c.ok) throw new Error("expected refusal");
  assertStringIncludes(c.error, "aspect must be one of");
});

Deno.test("ad image brief: a bag shot keeps its product", () => {
  const r = buildAdImageBrief({ ad_text_he: "x", shot_type: "bag_hero", shot_slots: { product_name: "Aristo" } }, { shotLibraryEnabled: true });
  if (!r.ok) throw new Error(r.error);
  assertEquals(r.brief.render_mode, "bag_hero");
  assertEquals(r.brief.product_name, "Aristo");
});

Deno.test("an Instagram visual is not an ad image", () => {
  assertEquals(isAdImageBrief({ destination: "ig_post", aspect: "story" }), false);
  assertEquals(isAdImageBrief(null), false);
});

Deno.test("visual_task_id resolves only a finished single image", () => {
  const ok = adImageUrlFrom({ task_type: "visual_generation", status: "completed", result_data: { image_url: "https://x.supabase.co/a.jpg", qa_passed: true } });
  assertEquals(ok, { ok: true, image_url: "https://x.supabase.co/a.jpg", qa_passed: true });
  const rendering = adImageUrlFrom({ task_type: "visual_generation", status: "processing", result_data: null });
  if (rendering.ok) throw new Error("expected refusal");
  assertStringIncludes(rendering.error, "still rendering");
  assertEquals(adImageUrlFrom(null).ok, false);
  assertEquals(adImageUrlFrom({ task_type: "instagram_post", status: "completed", result_data: {} }).ok, false);
  assertEquals(adImageUrlFrom({ task_type: "visual_generation", status: "failed", result_data: null }).ok, false);
  assertEquals(adImageUrlFrom({ task_type: "visual_generation", status: "completed", result_data: { carousel: true, image_url: "https://a" } }).ok, false);
});
