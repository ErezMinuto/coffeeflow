# Minuto product reels (Remotion)

Renders a vertical 1080×1920 Instagram Reel for one WooCommerce coffee product.
Production renders run in `.github/workflows/render-reel.yml`; this folder is the
Remotion project it uses.

## How facts are built (`scripts/build-facts.mjs`)
- **Price, weight, roast, image**: read directly from the public WooCommerce Store API.
- **Titles, tasting notes, farm/producer/process**: extracted by Claude, then
  verified. Any value that does not appear word for word in the product text is
  dropped and logged. Scenes with no data are skipped, so the reel gets shorter
  instead of showing invented facts.
- Only products in a `פולי קפה` category are accepted (roasted specialty beans).
- `BRIEF_FACTS` (human-confirmed values from the dashboard) override extraction.

## Local use
```bash
cd video
npm ci
node scripts/build-facts.mjs --woo-id 82540 --badge "מהדורה מוגבלת" --out facts.json
npx remotion render src/index.jsx ProductReel reel.mp4 --props=facts.json
npm run studio   # live preview with the sample props
```
Set `ANTHROPIC_API_KEY` for extraction; without it the reel shows only the
deterministic facts.

## AI lifestyle reels (`LifestyleReel`, phase A)
A manual, artifact-only tool (owner approval 2026-12-04): the owner's café photos
become a short vertical Reel. Gemini Omni (`gemini-omni-1.2-flash`) animates them,
and Remotion adds the Hebrew captions, the logo and the REAL bag packshot.
- Run it from Actions → **Lifestyle reel (AI, test only)**. The spec format is in
  `scripts/reel/lifestyle/example-spec.json`, the pipeline in `scripts/reel/lifestyle/lifestyle.py`.
- **Customers' faces are never animated.** A shot with `"replace_person": true` first
  goes through `stage=people`, which swaps the person for a fictional one. The owner
  checks the stills, then runs `stage=animate` with `people_run=<that run id>`.
- **QA policy:** steam, text, other brands and bags are hard rules. A clip that breaks
  one is regenerated once and then dropped. Morphing, anatomy and realism only produce
  warnings in the run summary.
- **Bags:** the bag is only ever a real `PACKSHOTS` file, overlaid in Remotion and
  never generated.
- **Image library:** the library works as a source. The best fit is the prepared 9:16
  crops in `upload_images_ready/9x16/<folder>/` (see `example-spec-library.json`).
  The library's own rules apply:
  - `PHOTO_EXCLUDE` photos are refused.
  - Bar, roaster and equipment photos can only be animated, never shown as photographed.
    The rule fails closed: a library photo can be shown as photographed only from
    `bag_scenes/` or `lifestyle/` (the owner's own photos for this tool).
  - Real bag photos (`bag_scenes/`) can only be shown as photographed, never animated.
- **Scope:** nothing is written to Supabase and nothing is published. Label the result
  as AI content when you post it.

## License
Remotion is free for for-profit companies with up to 3 employees (see
`node_modules/remotion/LICENSE.md`). Re-check before growing the team or
upgrading to Remotion 5.0.
