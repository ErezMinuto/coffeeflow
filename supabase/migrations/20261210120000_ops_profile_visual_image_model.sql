-- Switch for the image model of visual-test's bag scenes and art-directed
-- renders (supabase/functions/visual-test/scene_model.ts).
--
-- use_nano_banana_3:true (default): Nano Banana 3 (gemini-nano-banana-3) at
-- imageSize 2K, and one Nano Banana Pro (gemini-3-pro-image) retry when that
-- call fails. use_nano_banana_3:false sends the whole path back to
-- gemini-3-pro-image, exactly as before. Read at most once a minute per
-- isolate. A missing row means Nano Banana 3. Additive only.

INSERT INTO public.ops_profile (key, value, description)
VALUES ('visual_image_model',
        '{"use_nano_banana_3": true}'::jsonb,
        'visual-test bag scenes + art-directed renders: use_nano_banana_3:true = gemini-nano-banana-3 at 2K with one gemini-3-pro-image fallback on failure. use_nano_banana_3:false = gemini-3-pro-image only (the pre-2026-12-10 path). The model that rendered is in the response (model / bag_scene.model) and in prompt_doc.')
ON CONFLICT (key) DO NOTHING;
