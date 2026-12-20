-- Keyword owners: the one page on minuto.co.il that should rank for each
-- important search term, so the SEO agent does not write a new blog post that
-- competes with it. Read by supabase/functions/_shared/seo_keyword_owners.ts
-- inside the cannibalization gate (writer worker, queue gates, strategist tools).
--
-- Starts in dry_run: a post that would be blocked is only logged to system_logs
-- (event keyword_owner.would_block, fn seo-keyword-owners). Switch to enforce,
-- or off, by editing value.mode on this row; no deploy needed.
--
-- Why these pages (Search Console, 2026-12-20): Google ranks an old blog post
-- for "פולי קפה" (~11-15) instead of the beans category (~33-38), so links built
-- to the category do not reach the result; "קפה ספשלטי" fell from ~3 to ~9 as
-- newer posts and product pages started competing with the pillar post.
--
-- Additive only: one new ops_profile row. Nothing existing is changed, and a
-- re-run keeps whatever the row holds by then (ON CONFLICT DO NOTHING).

INSERT INTO public.ops_profile (key, value, description)
VALUES ('seo_keyword_owners',
        $json${
          "mode": "dry_run",
          "recorded": "2026-12-20",
          "source": "owner (Erez), from the Search Console review of the off-site articles",
          "owners": [
            {
              "keyword": "פולי קפה",
              "page": "https://www.minuto.co.il/product-category/פולי-קפה/",
              "variants": ["פולי קפה טרי", "פולי קפה טריים", "קניית פולי קפה", "פולי קפה למכירה"],
              "note": "Main money term. Most off-site article links point here."
            },
            {
              "keyword": "קפה ספשלטי",
              "page": "https://www.minuto.co.il/blog/מהו-קפה-ספשלטי-קפה-מסחרי-לעומת-קפה-ספשל/",
              "variants": ["מהו קפה ספשלטי", "מה זה קפה ספשלטי", "קפה ספיישלטי", "מה זה קפה ספיישלטי"],
              "note": "Pillar post; off-site articles link to it."
            },
            {
              "keyword": "פולי קפה חד זני",
              "page": "https://www.minuto.co.il/product-category/פולי-קפה/פולי-קפה-טרי-מינוטו-specialty-coffee/פולי-קפה-חד-זני/",
              "variants": ["קפה חד זני"],
              "note": "Single-origin category; off-site articles link to it."
            },
            {
              "keyword": "מטחנת קפה",
              "page": "https://www.minuto.co.il/product-category/מטחנות-קפה/",
              "variants": ["מטחנות קפה"],
              "note": "Grinders category, already in the top 5."
            }
          ]
        }$json$::jsonb,
        'SEO keyword owners: the page that should rank for each important term. The cannibalization gate refuses a new blog post whose keyword equals an owned keyword or variant (mode enforce), only logs it (dry_run), or ignores the list (off). Edit mode or owners here; no deploy needed.')
ON CONFLICT (key) DO NOTHING;

-- Blog writer kill switch (owner, 2026-12-20): stop writing blog posts until the
-- September-December posts are reviewed. Read by seo-worker-writer before it
-- claims a task; while paused, queued tasks stay pending. Resume by setting
-- value.paused to false.
INSERT INTO public.ops_profile (key, value, description)
VALUES ('seo_blog_writer',
        '{"paused": true, "since": "2026-12-20", "why": "owner: review the agent posts written since September before writing more"}'::jsonb,
        'Blog writer kill switch. paused=true: seo-worker-writer writes nothing and queued text_generation tasks stay pending. Set paused=false to resume.')
ON CONFLICT (key) DO NOTHING;
