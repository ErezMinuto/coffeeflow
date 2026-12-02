-- Google Ads business rules, recorded by the owner (Erez) on 2026-12-02, so every
-- agent and session knows them before proposing keywords, negative keywords or
-- exclusions. Non-secret operating context only.
-- Additive only: one new ops_profile row. Nothing existing is changed, and a
-- re-run keeps whatever the row holds by then (ON CONFLICT DO NOTHING).

INSERT INTO public.ops_profile (key, value, description)
VALUES ('google_ads_rules',
        $json${
          "recorded": "2026-12-02",
          "source": "owner (Erez)",
          "never_negative": {
            "equipment_brands": {
              "rule": "Minuto sells coffee equipment (espresso machines, grinders, moka pots and more). Searches for equipment brands and equipment types are wanted traffic: never add them as negative keywords.",
              "examples": ["ECM", "Rocket", "Eureka", "Wendougee", "Profitec", "פרופיטק", "Comandante", "קומנדנטה", "Bialetti", "ביאלטי", "moka", "מקינטה"]
            },
            "city_and_local": {
              "rule": "City and local searches bring customers to the physical shop in Rehovot: keep them, never add them as negatives.",
              "examples": ["אשקלון", "ראשון לציון", "near me", "רחובות"]
            },
            "own_brand": {
              "rule": "Never add Minuto brand forms or searches for the Rehovot shop as negatives.",
              "examples": ["minuto", "מינוטו", "בית קפה מינוטו"]
            }
          },
          "deliberate_exclusions": [
            {"term": "ascaso", "match_type": "PHRASE", "level": "negative keyword", "campaign": "MM | SRC | Brand", "campaign_id": "1647620635", "added": "2026-12-02"},
            {"term": "moccamaster", "match_type": "PHRASE", "level": "negative keyword", "campaign": "MM | SRC | Brand", "campaign_id": "1647620635", "added": "2026-12-02"}
          ],
          "deliberate_exclusions_note": "These two equipment brands are excluded on purpose and are the only exceptions to the equipment-brand rule. Do not remove them, and do not extend them to other equipment brands without the owner's OK.",
          "beans": "Minuto promotes roasted beans only, never green (unroasted) beans: green-bean searches are fine as negatives, never as keywords."
        }$json$::jsonb,
        'Google Ads business rules (owner, 2026-12-02). Read before proposing keywords, negative keywords or exclusions: equipment brands, city/local searches and Minuto brand or Rehovot shop searches are never negatives (only ascaso and moccamaster are excluded, on purpose, on the Brand campaign); promote roasted beans only, never green beans.')
ON CONFLICT (key) DO NOTHING;
