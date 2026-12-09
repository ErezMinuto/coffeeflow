import { assert, assertEquals, assertMatch } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  AD_IMAGE_GIVE_UP_MS, adImageStatus, landscapeCrop, makeAdImageId, parseAdImageId, resolveAdBags, startAdImage,
} from "./ad_image.ts";

const URL_ = "https://proj.supabase.co";

Deno.test("id round-trips format and start time", () => {
  const id = makeAdImageId("landscape", 1_800_000_000_000);
  assertMatch(id, /^ad-landscape-[0-9a-z]+-[0-9a-f]{6}$/);
  assertEquals(parseAdImageId(id), { format: "landscape", startedAt: 1_800_000_000_000 });
  assertEquals(parseAdImageId("../etc/passwd"), null);
  assertEquals(parseAdImageId("ad-square-xyz"), null);
});

Deno.test("landscape crop is the largest centred 1.91:1 box", () => {
  const c = landscapeCrop(1376, 768);           // 16:9-ish Nano output
  assertEquals(c.w, 1376);
  assert(Math.abs(c.w / c.h - 1200 / 628) < 0.01);
  assertEquals(c.y, Math.floor((768 - c.h) / 2));
  const wide = landscapeCrop(3000, 1000);
  assertEquals(wide.h, 1000);
  assert(Math.abs(wide.w / wide.h - 1200 / 628) < 0.01);
});

Deno.test("bags resolve to our own packshots; unknown and jar names are refused", () => {
  const ok = resolveAdBags(["אריסטו", "Brazil Sertão"], URL_);
  assert("bags" in ok);
  assertEquals(ok.bags.map((b) => b.name), ["Aristo", "Brazil"]);
  assert(ok.bags.every((b) => b.image_url.startsWith(`${URL_}/storage/v1/object/public/marketing/upload_images/coffee_bags/`)));
  const dup = resolveAdBags(["Aristo", "aristo 330g"], URL_);
  assert("bags" in dup && dup.bags.length === 1);
  const bad = resolveAdBags(["Lavazza"], URL_);
  assert("error" in bad && bad.error.includes("Aristo"));
  const jar = resolveAdBags(["Sweet Leona"], URL_);
  assert("error" in jar && jar.error.includes("jar"));
  assert("error" in resolveAdBags([], URL_));
  assert("error" in resolveAdBags(["a", "b", "c", "d", "e"], URL_));
});

Deno.test("start validates before calling the renderer, and needs a 202", async () => {
  let calls = 0;
  const fetchFn = ((_u: string, init: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init.body));
    assertEquals(body.agent, "render_ad_image");
    return Promise.resolve(new Response("{}", { status: 202 }));
  }) as unknown as typeof fetch;
  const env = { supabaseUrl: URL_, serviceKey: "k", fetchFn };

  const refused = await startAdImage({ format: "portrait", products: ["Aristo"], scene_brief: "a café counter at dawn" }, env);
  assertEquals(refused.data.ok, false);
  assertEquals(calls, 0);

  const ok = await startAdImage({ format: "square", products: ["Aristo"], scene_brief: "a café counter at dawn" }, env);
  assertEquals(ok.data.ok, true);
  assertEquals(calls, 1);
  assertMatch(String(ok.data.url), /\/marketing\/ad-images\/ad-square-.+\.jpg$/);

  const down = await startAdImage({ format: "square", products: ["Aristo"], scene_brief: "a café counter at dawn" },
    { ...env, fetchFn: (() => Promise.resolve(new Response("no", { status: 500 }))) as unknown as typeof fetch });
  assertEquals(down.data.ok, false);
});

function fakeDb(files: string[]) {
  return { storage: { from: () => ({ list: () => Promise.resolve({ data: files.map((name) => ({ name })), error: null }) }) } };
}

Deno.test("status: ready when the file exists, rendering while young, failed when old", async () => {
  const t0 = 1_800_000_000_000;
  const id = makeAdImageId("square", t0);
  assertEquals((await adImageStatus(fakeDb([`${id}.jpg`]), id, URL_, t0 + 60_000)).data.status, "ready");
  assertEquals((await adImageStatus(fakeDb([]), id, URL_, t0 + 60_000)).data.status, "rendering");
  assertEquals((await adImageStatus(fakeDb([]), id, URL_, t0 + AD_IMAGE_GIVE_UP_MS + 1)).data.status, "failed");
  assertEquals((await adImageStatus(fakeDb([]), "nope", URL_)).data.ok, false);
});
