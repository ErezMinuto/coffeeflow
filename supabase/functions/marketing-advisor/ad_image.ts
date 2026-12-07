// Ad images for the marketing brain (create_ad_image / get_ad_image).
//
// The brain's ad tools take a public image URL, and until this file it had no
// way to make one, so it told the owner to go and shoot photos. This reuses
// the email scene renderer (generate-campaign/scene_image.ts): the REAL bag
// packshots go to Nano Banana Pro as references and every render is checked
// against them by a vision model before it is kept, so the label, wordmark and
// stag come from the real packaging.
//
// A render takes 1-4 minutes, longer than a chat turn can wait (150 s idle
// timeout, and the turn has already spent time on the model). So the tool
// starts the render in a SEPARATE request to this function (agent
// "render_ad_image", own 400 s wall clock), which answers 202 at once and
// works in the background. The image's storage path is fixed up front from
// its id, so whether it is ready is a storage lookup: no table, no status row.
//
// Formats: square 1:1 (Meta feed, Google PMax square marketing image) and
// landscape 1.91:1 (Meta link ad, Google PMax marketing image). Gemini cannot
// render 1.91:1, so landscape is rendered 16:9 with the bags kept clear of the
// top and bottom edges, then centre-cropped to 1200x628.

import { Image } from "https://deno.land/x/imagescript@1.3.0/mod.ts";
import { generateSceneImage, type SceneBag } from "../generate-campaign/scene_image.ts";
import { packKindFor, packshotFor, PACKSHOTS } from "../_shared/shot_library.ts";

export type AdFormat = "square" | "landscape";
export const AD_FORMATS: AdFormat[] = ["square", "landscape"];
export const AD_IMAGE_FOLDER = "ad-images";
// The render request's own budget: up to 3 attempts started inside 200 s, the
// last one up to ~135 s (90 s render + 45 s check), inside the 400 s wall clock.
const RENDER_BUDGET_MS = 200_000;
// After this long with no file, the render has certainly ended: it failed.
export const AD_IMAGE_GIVE_UP_MS = 8 * 60_000;

const LANDSCAPE = { w: 1200, h: 628 };   // 1.91:1, Meta's and Google's own size
const SQUARE_MAX = 1200;

// deno-lint-ignore no-explicit-any
type Db = any;

const ID_RE = /^ad-(square|landscape)-([0-9a-z]{6,12})-([0-9a-f]{6})$/;

export function makeAdImageId(format: AdFormat, now = Date.now()): string {
  const rand = crypto.getRandomValues(new Uint8Array(3));
  return `ad-${format}-${now.toString(36)}-${[...rand].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function parseAdImageId(id: string): { format: AdFormat; startedAt: number } | null {
  const m = ID_RE.exec(String(id ?? "").trim());
  if (!m) return null;
  const startedAt = parseInt(m[2], 36);
  return Number.isFinite(startedAt) ? { format: m[1] as AdFormat, startedAt } : null;
}

export const adImagePath = (id: string) => `${AD_IMAGE_FOLDER}/${id}.jpg`;
export const adImageUrl = (supabaseUrl: string, id: string) =>
  `${supabaseUrl}/storage/v1/object/public/marketing/${adImagePath(id)}`;

const titleCase = (s: string) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

/** The coffees an ad image can show: every bag with a packshot (jars excluded). */
export const adBagCoffees = () => PACKSHOTS.filter((p) => p.pack !== "jar").map((p) => titleCase(p.aliases[0]));

/** Product names → the real bag packshots, or a refusal naming the valid ones. */
export function resolveAdBags(products: unknown, supabaseUrl: string): { bags: SceneBag[] } | { error: string } {
  const names = Array.isArray(products) ? products.map((p) => String(p ?? "").trim()).filter(Boolean) : [];
  if (names.length < 1 || names.length > 4) return { error: "products: pass 1-4 Minuto coffees to show." };
  const bags: SceneBag[] = [];
  const unknown: string[] = [];
  const jars: string[] = [];
  for (const n of names) {
    const pack = packshotFor(n);
    if (!pack) { unknown.push(n); continue; }
    if (packKindFor(n) === "jar") { jars.push(n); continue; }
    const entry = PACKSHOTS.find((p) => `coffee_bags/${p.file}` === pack)!;
    if (bags.some((b) => b.image_url.endsWith(`/${pack}`))) continue;   // same bag twice
    bags.push({
      name: titleCase(entry.aliases[0]),
      image_url: `${supabaseUrl}/storage/v1/object/public/marketing/upload_images/${pack}`,
    });
  }
  if (unknown.length) {
    return { error: `No bag photo for: ${unknown.join(", ")}. Coffees an ad image can show: ${adBagCoffees().join(", ")}.` };
  }
  if (jars.length) {
    return { error: `${jars.join(", ")} ship in a jar; ad images show bags only for now. Pick bag coffees.` };
  }
  return { bags };
}

/** Centre-crop to 1.91:1 at 1200x628 (landscape) or cap a square at 1200 px; always JPEG. */
export async function shapeAdImage(bytes: Uint8Array, format: AdFormat): Promise<{ bytes: Uint8Array; mime: string }> {
  const img = await Image.decode(bytes);
  if (format === "landscape") {
    const { x, y, w, h } = landscapeCrop(img.width, img.height);
    img.crop(x, y, w, h).resize(LANDSCAPE.w, LANDSCAPE.h);
  } else {
    const side = Math.min(img.width, img.height);
    if (img.width !== img.height) img.crop(Math.floor((img.width - side) / 2), Math.floor((img.height - side) / 2), side, side);
    if (side > SQUARE_MAX) img.resize(SQUARE_MAX, SQUARE_MAX);
  }
  return { bytes: await img.encodeJPEG(90), mime: "image/jpeg" };
}

/** The largest centred 1.91:1 box inside a w×h frame. */
export function landscapeCrop(w: number, h: number): { x: number; y: number; w: number; h: number } {
  const target = LANDSCAPE.w / LANDSCAPE.h;
  if (w / h > target) {
    const cw = Math.round(h * target);
    return { x: Math.floor((w - cw) / 2), y: 0, w: cw, h };
  }
  const ch = Math.round(w / target);
  return { x: 0, y: Math.floor((h - ch) / 2), w, h: ch };
}

/** The render itself (agent "render_ad_image"). Uploads ad-images/<id>.jpg on success. */
export async function renderAdImage(supabase: Db, input: { id?: unknown; products?: unknown; scene_brief?: unknown }, env: { supabaseUrl: string; geminiKey: string }) {
  const id = String(input.id ?? "");
  const parsed = parseAdImageId(id);
  if (!parsed) return { ok: false, error: "bad id" };
  const resolved = resolveAdBags(input.products, env.supabaseUrl);
  if ("error" in resolved) return { ok: false, error: resolved.error };
  const landscape = parsed.format === "landscape";
  const result = await generateSceneImage({
    bags: resolved.bags,
    sceneBrief: String(input.scene_brief ?? ""),
    geminiKey: env.geminiKey,
    supabaseUrl: env.supabaseUrl,
    supabase,
    ratio: landscape ? "16:9" : "1:1",
    medium: "social and search ads",
    frameNote: `For an ad every bag STANDS UPRIGHT with its front label facing the camera and readable, never lying down. No other coffee bags, jars or packaging anywhere in the scene. ${landscape
      ? "Keep every bag well inside the middle band of the frame, clear of the top and bottom edges: the image is cropped a little at the top and bottom."
      : "Keep every bag fully inside the frame with space on every side."}`,
    pathBase: adImagePath(id).replace(/\.jpg$/, ""),
    budgetMs: RENDER_BUDGET_MS,
    postProcess: (bytes) => shapeAdImage(bytes, parsed.format),
  });
  return { ok: !!result.url, id, url: result.url, attempts: result.attempts, issues: result.issues };
}

/** create_ad_image: validate, then start the render in its own request. */
export async function startAdImage(
  input: Record<string, unknown>,
  env: { supabaseUrl: string; serviceKey: string; fetchFn?: typeof fetch },
): Promise<{ text: string; data: Record<string, unknown> }> {
  const refuse = (why: string) => ({ text: `Ad image NOT started: ${why}`, data: { ok: false, error: why } });
  const format = String(input.format ?? "") as AdFormat;
  if (!AD_FORMATS.includes(format)) return refuse(`format must be one of ${AD_FORMATS.join(", ")}.`);
  const brief = String(input.scene_brief ?? "").trim();
  if (brief.length < 10) return refuse("scene_brief: describe the scene in a sentence or two (English).");
  if (brief.length > 600) return refuse("scene_brief is over 600 characters; shorten it.");
  const resolved = resolveAdBags(input.products, env.supabaseUrl);
  if ("error" in resolved) return refuse(resolved.error);

  const id = makeAdImageId(format);
  const doFetch = env.fetchFn ?? fetch;
  try {
    const res = await doFetch(`${env.supabaseUrl}/functions/v1/marketing-advisor`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.serviceKey}`, apikey: env.serviceKey },
      body: JSON.stringify({ agent: "render_ad_image", id, products: input.products, scene_brief: brief }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.text();
    if (res.status !== 202) return refuse(`the renderer answered ${res.status}: ${body.slice(0, 200)}`);
  } catch (e) {
    return refuse(`could not reach the renderer: ${e instanceof Error ? e.message : String(e)}`);
  }
  const url = adImageUrl(env.supabaseUrl, id);
  return {
    text: `Ad image started (id ${id}, ${format === "square" ? "1:1 square" : "1.91:1 landscape, 1200x628"}, bags: ${resolved.bags.map((b) => b.name).join(", ")}). ` +
      `It takes about 2-4 minutes; the owner sees it appear in the chat when it is ready. It will be at ${url} once ready. ` +
      `It does NOT exist yet: before you put this URL in a campaign, call get_ad_image with this id and wait for "ready". ` +
      `A render that fails the label check every time produces no image.`,
    data: { ok: true, id, url, format, bags: resolved.bags.map((b) => b.name) },
  };
}

/** get_ad_image: ready / rendering / failed, from storage alone. */
export async function adImageStatus(supabase: Db, id: string, supabaseUrl: string, now = Date.now()): Promise<{ text: string; data: Record<string, unknown> }> {
  const parsed = parseAdImageId(id);
  if (!parsed) return { text: `Not an ad image id: "${id}". Ids come from create_ad_image.`, data: { ok: false } };
  const { data, error } = await supabase.storage.from("marketing").list(AD_IMAGE_FOLDER, { search: id, limit: 5 });
  if (error) return { text: `Could not check the image: ${error.message}`, data: { ok: false } };
  const url = adImageUrl(supabaseUrl, id);
  if ((data ?? []).some((f: { name: string }) => f.name === `${id}.jpg`)) {
    return { text: `Ad image ${id} is READY: ${url} (${parsed.format}). Show it to the owner and get their yes before using it in a campaign.`, data: { ok: true, status: "ready", id, url, format: parsed.format } };
  }
  const age = now - parsed.startedAt;
  if (age < AD_IMAGE_GIVE_UP_MS) {
    return { text: `Ad image ${id} is still rendering (${Math.round(age / 1000)} s so far; usually 2-4 minutes). Do not use its URL yet.`, data: { ok: true, status: "rendering", id } };
  }
  return {
    text: `Ad image ${id} FAILED: no render passed the bag-label check. Tell the owner, and offer to try again with a simpler scene or fewer bags.`,
    data: { ok: false, status: "failed", id },
  };
}
