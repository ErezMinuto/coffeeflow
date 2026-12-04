import { assert, assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts'
import {
  lifestyleShotConflict,
  ENABLED_SHOTS, PHOTO_EXCLUDE, SHOTS, applyPlannedShot, bagScenePrompt, shotProducts, normalizeProductNames, classifyIgImage, nextImageKind, weeklyMixInstructions, mixRefusal, withIgDestination, isBagSceneOf, normalizeShotChoice, packshotFor, plannerShotInstructions, packKindFor, packLabelCheckPrompt, packshotCoffeeList, productsWithoutPackshot, bagSceneRules,
  plannerShotMenu, referenceSubject, resolveMoment, shotChecklist, shotUsesRealPhoto, shotEditBrief, shotFolders, shotGeneratePrompt, shotRouterPrompt, shotSceneSummary,
} from './shot_library.ts'

// Real woo_products names (2026-10-28). Several house blends are Hebrew-only.
const CATALOG: Array<[string, string]> = [
  ["פולי קפה טרי ספשלטי קפה מינוטו פרסטיז' - Minuto Specialty Coffee", 'coffee_bags/PRESTIGE.png'],
  ['פולי קפה אתיופיה דיי בנסה חד זני בקלייה בהירה  - Minuto Daye Bensa Ethiopia Specialty Coffee', 'coffee_bags/Daye_BENSA.png'],
  ['פולי קפה אתיופיה יירגשף חד זני - Yirgacheffee Ethiopia Specialty Coffee  - Minuto', 'coffee_bags/yirgachffe.png'],
  ['ספשלטי קפה פולי קפה קניה AA+ חד זני |  +Minuto Specialty Coffee Mount Kenya AA', 'coffee_bags/Kenya_AA+.png'],
  ['פולי קפה טרי ספשלטי קפה מינוטו טריאסט  - Minuto Specialty Coffee', 'coffee_bags/TRIESTe.png'],
  ['פולי קפה ברזיל Fazenda Sertão חד זני - Minuto Specialty Coffee Fazenda Sertão yellow bourbon', 'coffee_bags/BRAZIL.png'],
  ['ספשלטי קפה פולי קפה Jungle Java - Minuto', 'coffee_bags/JUNGLE_JAVA.png'],
  ['פולי קפה טרי 100% ערביקה  - Minuto Dark Chocolate', 'coffee_bags/Dark_CHOCO.png'],
  ['פולי קפה טרי ספשלטי קפה מינוטו אינטנסו  - Minuto Specialty Coffee', 'coffee_bags/INTENSO.png'],
  ['פולי קפה ספשלטי קפה אנטיגואה חד זני - Minuto GUATEMALA ANTIGUA Specialty Coffee', 'coffee_bags/GUATEMALA_antigua.png'],
  ["פולי קפה ספשלטי קפה  גוג'י חד זני - Minuto Specialty Coffee Guji", 'coffee_bags/GUJI.png'],
  ['פולי קפה ספשלטי טרי 100% ערביקה קולומביה  - Minuto Velvet Star', 'coffee_bags/STAR_VELVET.png'],
  ['פולי קפה ספשלטי קפה מינוטו נטול קפאין - Minuto Decaffeinato', 'coffee_bags/DECAFF.png'],
  ['פולי קפה טרי ספשלטי קפה מינוטו אריסטו  - Minuto Specialty Coffee', 'coffee_bags/ARISTO.png'],
  // Special editions in a jar (2026-12-02).
  ['פולי קפה בקלייה בהירה Sweet Leona | Colombia Luz Helena Specialty Coffee', 'coffee_bags/SWEET_LEONA.png'],
  ['פולי קפה ספשלטי מינוטו Aji Bourbon Anaerobic - Roastery Brisas', 'coffee_bags/AJI_BOURBON.jpg'],
]
const LEONA = CATALOG[14][0]
const AJI = CATALOG[15][0]
const GUJI = CATALOG[10][0]

Deno.test('every catalog product maps to its own packshot', () => {
  for (const [name, file] of CATALOG) assertEquals(packshotFor(name), file, name)
})

Deno.test('unknown or missing product has no packshot', () => {
  assertEquals(packshotFor('Toddy cold brew system'), null)
  assertEquals(packshotFor(undefined), null)
})

Deno.test('planner menu lists exactly the enabled shots', () => {
  for (const s of Object.values(SHOTS)) assertEquals(plannerShotMenu().includes(`- ${s.id}:`), s.enabled, s.id)
})

Deno.test('bag scene photos are matched to their product by file name', () => {
  assert(isBagSceneOf('dark_chocolate_window.jpg', 'פולי קפה טרי 100% ערביקה  - Minuto Dark Chocolate'))
  assert(isBagSceneOf('guatemala_antigua_counter.jpg', 'Minuto GUATEMALA ANTIGUA Specialty Coffee'))
  assert(!isBagSceneOf('guji_window.jpg', 'Minuto Dark Chocolate'))
  assert(!isBagSceneOf('dark_chocolate_window.jpg', undefined))
})

Deno.test('router choice: unknown shot falls back, bag without product falls back', () => {
  assertEquals(normalizeShotChoice({ shot_type: 'leaf_on_table' }).shot.id, 'finished_drink')
  assertEquals(normalizeShotChoice({ shot_type: 'leaf_on_table' }, 'Dark Chocolate').shot.id, 'bag_hero')
  assertEquals(normalizeShotChoice({ shot_type: 'bag_hero' }).shot.id, 'finished_drink')
  assertEquals(normalizeShotChoice({ shot_type: 'bag_with_drink' }, 'Guji').shot.id, 'bag_with_drink')
  assertEquals(normalizeShotChoice({ shot_type: 'bag_with_drink' }).shot.id, 'finished_drink')
})

Deno.test('router choice keeps valid moments and fills defaults', () => {
  const a = normalizeShotChoice({ shot_type: 'bar_moment', moment: 'Steaming Milk' })
  assertEquals(a.slots.moment, 'steaming milk')
  const b = normalizeShotChoice({ shot_type: 'roastery', moment: 'a bean dropped into water' })
  assertEquals(b.slots.moment, SHOTS.roastery.moments[0])
  const c = normalizeShotChoice({ shot_type: 'finished_drink' })
  assertEquals(c.slots.drink, 'cappuccino')
  assertEquals(c.slots.product_name, undefined)
})

Deno.test('generated prompts are short, positive, single-scene', () => {
  for (const s of ENABLED_SHOTS.filter(s => s.source === 'generated')) {
    const p = shotGeneratePrompt(s, { drink: 'flat white' }, '9:16')
    const words = p.split(/\s+/).length
    assert(words <= 70, `${s.id}: ${words} words`)
    assert(!/\b(no|never|don't|do not|forbidden|override)\b/i.test(p), `${s.id} has negation: ${p}`)
  }
})

Deno.test('every enabled shot has an edit brief or prompt and a checklist', () => {
  for (const s of ENABLED_SHOTS) {
    const text = s.source === 'real_photo' ? shotEditBrief(s, {}) : shotGeneratePrompt(s, {}, '9:16')
    assert(text.length > 20, s.id)
    assert(shotChecklist(s, { product_name: 'Guji' }).length >= 4, s.id)
  }
})

Deno.test('router prompt carries the menu, caption and product', () => {
  const p = shotRouterPrompt('a single bean dropped into a glass of water', 'קפה טרי מהקלייה', 'Guji')
  assert(p.includes('bar_moment') && p.includes('קפה טרי מהקלייה') && p.includes('Guji'))
  assertEquals(resolveMoment(SHOTS.brew_ritual, 'an aeropress'), 'an AeroPress')
})

// ── Planner picks (Phase 1b) ─────────────────────────────────────────────────

const CAPTION = 'בוקר של אספרסו: קרמה עבה, שוט קצר ומדויק. מה אתם שותים הבוקר?'

Deno.test('planner pick, flag on: shot_type + slots set, scene_brief filled, render_mode follows', () => {
  const { brief, picked, note } = applyPlannedShot({
    caption_he: CAPTION, shot_type: 'bar_moment', shot_slots: { moment: 'Pulling an espresso shot' },
    aspect: 'story', destination: 'ig_post',
  }, { enabled: true })
  assert(picked)
  assertEquals(note, undefined)
  assertEquals(brief.shot_type, 'bar_moment')
  assertEquals(brief.shot_slots, { moment: 'pulling an espresso shot' })
  assertEquals(brief.render_mode, 'no_bag')
  assertEquals(brief.planned_shot, undefined)
  assert(String(brief.scene_brief).includes('espresso'))
})

Deno.test('planner pick, flag off: kept as planned_shot so the worker stays on the legacy path', () => {
  const { brief } = applyPlannedShot({
    caption_he: CAPTION, shot_type: 'bag_hero', shot_slots: { product_name: 'Kenya AA+', moment: 'the bag in daylight' },
    scene_brief: 'The Kenya bag on the counter in morning light.', destination: 'ig_post',
  }, { enabled: false })
  assertEquals(brief.shot_type, undefined)
  assertEquals(brief.shot_slots, undefined)
  assertEquals(brief.planned_shot, { shot_type: 'bag_hero', shot_slots: { product_name: 'Kenya AA+', moment: 'the bag in daylight' } })
  assertEquals(brief.render_mode, 'bag_hero')
  assertEquals(brief.product_name, 'Kenya AA+')
  assertEquals(brief.scene_brief, 'The Kenya bag on the counter in morning light.')
})

Deno.test('planner pick: bad picks are repaired with a note', () => {
  const unknown = applyPlannedShot({ shot_type: 'leaf_with_dew' }, { enabled: true })
  assertEquals(unknown.brief.shot_type, 'finished_drink')
  assert(unknown.note?.includes('not on the menu'))
  const noProduct = applyPlannedShot({ shot_type: 'bag_with_drink' }, { enabled: true })
  assertEquals(noProduct.brief.shot_type, 'finished_drink')
  assert(noProduct.note?.includes('needs shot_slots.product_name'))
  const badMoment = applyPlannedShot({ shot_type: 'roastery', shot_slots: { moment: 'a roaster on the counter' } }, { enabled: true })
  assertEquals((badMoment.brief.shot_slots as { moment: string }).moment, 'the roaster at work')
  assert(badMoment.note?.includes('not one of roastery'))
})

Deno.test('planner pick: no shot_type leaves a legacy brief alone, caption is carried over', () => {
  const { brief, picked } = applyPlannedShot({ scene_brief: 'x', render_mode: 'no_bag' }, { enabled: true, caption: CAPTION })
  assert(!picked)
  assertEquals(brief, { scene_brief: 'x', render_mode: 'no_bag', caption_he: CAPTION })
  // A caption the brief already has wins.
  assertEquals(applyPlannedShot({ caption_he: 'own' }, { enabled: true, caption: CAPTION }).brief.caption_he, 'own')
})

Deno.test('scene summary never names a bag for a non-bag shot, and varies by moment', () => {
  for (const shot of ENABLED_SHOTS.filter(s => !s.needs_product)) {
    for (const moment of shot.moments) {
      const text = shotSceneSummary(shot, { moment, drink: 'latte' }).toLowerCase()
      assert(!/\bbag\b|pouch|packag/.test(text), `${shot.id}/${moment}: ${text}`)
    }
  }
  assert(shotSceneSummary(SHOTS.bar_moment, { moment: 'steaming milk' }) !== shotSceneSummary(SHOTS.bar_moment, { moment: 'pulling an espresso shot' }))
})

Deno.test('planner instructions: caption first, the menu, and scene_brief per flag', () => {
  const on = plannerShotInstructions()
  assert(on.indexOf('caption_he') < on.indexOf('shot_type'))
  assert(on.includes(plannerShotMenu()))
  assert(on.includes('scene_brief is optional'))
  assert(plannerShotInstructions({ legacyScene: true }).includes('3-4 English sentences'))
})

Deno.test('roastery: generated around the real roaster, every moment short and positive, plain wall', () => {
  assertEquals(SHOTS.roastery.source, 'generated')
  for (const moment of SHOTS.roastery.moments) {
    const p = shotGeneratePrompt(SHOTS.roastery, { moment }, '9:16')
    assert(p.split(/\s+/).length <= 70, `${moment}: ${p.split(/\s+/).length} words`)
    assert(!/\b(no|never|don't|do not|forbidden|override)\b/i.test(p), p)
    assert(p.includes('plain, dark charcoal roastery wall'), p)
    assert(p.includes('reference photo'), p)
  }
  assert(shotChecklist(SHOTS.roastery, {}).some(q => q.includes('doors, signs')))
})

Deno.test('reference subject follows the roaster moment; excluded photos are listed', () => {
  assert(referenceSubject(SHOTS.roastery, { moment: 'fresh beans dropping into the cooling bin' }).includes('falling'))
  assert(referenceSubject(SHOTS.roastery, { moment: 'a close-up of the roaster' }).includes('close-up'))
  assert(referenceSubject(SHOTS.roastery, {}).includes('whole main drum roaster'))
  assert(PHOTO_EXCLUDE.has('roaster/IMG_5172.jpg'))
})

Deno.test('bar and roastery are recreated from the real photo, never published raw', () => {
  // Owner, 2026-11-04: "recreate by default".
  for (const shot of [SHOTS.bar_moment, SHOTS.roastery]) {
    for (const moment of shot.moments) assert(!shotUsesRealPhoto(shot, { moment }), `${shot.id}/${moment}`)
  }
  assert(!shotUsesRealPhoto(SHOTS.finished_drink, {}))
  // Recreated scenes are still: no hands, nothing pouring, no invented logos.
  const bar = shotChecklist(SHOTS.bar_moment, {})
  assert(bar.some(q => q.includes('no hands')) && bar.some(q => q.includes('logo')))
  for (const moment of SHOTS.bar_moment.moments) assert(!/\bhand\b|pour(ing|s)?\b/i.test(shotGeneratePrompt(SHOTS.bar_moment, { moment }, '9:16')), moment)
})

Deno.test('bags use the counter photos only: every window photo is excluded', () => {
  for (const slug of ['aristo', 'dark_chocolate', 'guatemala_antigua', 'guji', 'jungle_java', 'velvet_star', 'yirgacheffe']) {
    assert(PHOTO_EXCLUDE.has(`bag_scenes/${slug}_window.jpg`), slug)
    assert(!PHOTO_EXCLUDE.has(`bag_scenes/${slug}_counter.jpg`), slug)
  }
})

Deno.test('bar moment: every moment has its own photo subject, and no hand-anatomy question', () => {
  const subjects = SHOTS.bar_moment.moments.map(moment => referenceSubject(SHOTS.bar_moment, { moment }))
  assertEquals(new Set(subjects).size, SHOTS.bar_moment.moments.length)
  assert(!SHOTS.bar_moment.moments.some(m => m.includes('latte art')))
  assert(!shotChecklist(SHOTS.bar_moment, {}).some(q => q.includes('fingers')))
  assert(PHOTO_EXCLUDE.has('hands/IMG_5190.jpg'))
})

Deno.test('withIgDestination: a shot or story brief with no destination is an IG visual', () => {
  assertEquals(withIgDestination({ shot_type: 'finished_drink' }).destination, 'ig_post')
  assertEquals(withIgDestination({ aspect: 'story', scene_brief: 'x' }).destination, 'ig_post')
  assertEquals(withIgDestination({ aspect: 'STORY', destination: '  ' }).destination, 'ig_post')
})

Deno.test('withIgDestination: explicit destinations and plain briefs are left alone', () => {
  assertEquals(withIgDestination({ shot_type: 'roastery', destination: 'blog_banner' }).destination, 'blog_banner')
  assertEquals(withIgDestination({ aspect: 'feed_square', scene_brief: 'x' }).destination, undefined)
  assertEquals(withIgDestination({ shot_type: '  ' }).destination, undefined)
})

Deno.test('the 2026-10-31 failing brief now resolves to a render_mode', () => {
  const raw = withIgDestination({ aspect: 'story', shot_type: 'finished_drink', caption_he: 'x', shot_slots: { drink: 'espresso', moment: 'top down' }, scene_brief: 'y' })
  assertEquals(applyPlannedShot(raw, { enabled: true }).brief.render_mode, 'no_bag')
})

Deno.test('bag scenes keep the real bag and fill the frame asked for', () => {
  for (const shot of [SHOTS.bag_hero, SHOTS.bag_with_drink]) {
    for (const moment of shot.moments) {
      const p = bagScenePrompt(shot, { product_name: 'Dark Chocolate', moment }, '4:5')
      assert(p.includes('"Dark Chocolate"') && p.includes('SEALED') && p.includes('MINUTO Café Roastery'), `${shot.id}/${moment}`)
      assert(p.includes('vertical 4:5') && !/\b16:9\b/.test(p), `${shot.id}/${moment} frame`)
      assert(!/\bhands? (holding|pouring)|\bpouring\b/i.test(p), `${shot.id}/${moment} still`)
    }
  }
  assert(bagScenePrompt(SHOTS.bag_with_drink, { product_name: 'Guji' }, '9:16').includes('espresso'))
  // Lifestyle moments (owner, 2026-11-18) have their own scene, not the counter fallback.
  for (const moment of ['the bag on a picnic in nature', 'the bag on a breakfast table at home', 'the bag and a cup outdoors']) {
    const shot = SHOTS.bag_hero.moments.includes(moment) ? SHOTS.bag_hero : SHOTS.bag_with_drink
    const p = bagScenePrompt(shot, { product_name: 'Guji', moment }, '4:5')
    assert(!p.includes('café counter, a few freshly roasted'), moment)
    assert(p.includes('professional lifestyle photographer'), moment)
  }
  assert(shotChecklist(SHOTS.bag_hero, { product_name: 'Guji' }).some(q => q.includes('sealed')))
})

Deno.test('steaming milk keeps the steam wand out of frame and QA counts wands', () => {
  const p = shotGeneratePrompt(SHOTS.bar_moment, { moment: 'steaming milk' }, '9:16')
  assert(p.includes('above the frame') && !p.includes('beside its chrome steam wand'))
  assert(!referenceSubject(SHOTS.bar_moment, { moment: 'steaming milk' }).includes('steam wand'))
  assert(shotChecklist(SHOTS.bar_moment, {}).some(q => q.includes('at most one steam wand')))
  assert(!shotFolders(SHOTS.bar_moment, { moment: 'steaming milk' }).includes('hands'))
  assertEquals(shotFolders(SHOTS.bar_moment, { moment: 'a cup in hand' }), SHOTS.bar_moment.folders)
})

Deno.test('multi-bag: 2-3 distinct coffees, first is product_name, prompt and QA name them all', () => {
  assertEquals(normalizeProductNames('Guji', ['Guji', 'Kenya AA+', 'guji', 'Yirgacheffe', 'Aristo']), ['Guji', 'Kenya AA+', 'Yirgacheffe'])
  assertEquals(normalizeProductNames('Guji', ['Guji']), undefined)
  assertEquals(normalizeProductNames('Guji', 'Kenya'), undefined)
  const slots = { product_name: 'Guji', product_names: ['Guji', 'Dark Chocolate'], moment: 'the bag on a breakfast table at home' }
  const p = bagScenePrompt(SHOTS.bag_hero, slots, '4:5')
  assert(p.includes('"Guji"') && p.includes('"Dark Chocolate"') && p.includes('show all 2 bags'))
  assert(shotChecklist(SHOTS.bag_hero, slots).some(q => q.includes('exactly 2 Minuto coffee bags')))
  assert(shotChecklist(SHOTS.bag_hero, { product_name: 'Guji' }).some(q => q.includes('exactly one Minuto coffee bag')))
  assertEquals(shotProducts({ product_name: 'Guji' }), ['Guji'])
})

Deno.test('multi-bag: applyPlannedShot keeps product_names on bag shots only', () => {
  const bag = applyPlannedShot({ destination: 'ig_post', shot_type: 'bag_hero', shot_slots: { product_names: ['Guji', 'Kenya AA+'], moment: 'the bag on a picnic in nature' } }, { enabled: true }).brief
  assertEquals(bag.product_name, 'Guji')
  assertEquals((bag.shot_slots as Record<string, unknown>).product_names, ['Guji', 'Kenya AA+'])
  const drink = applyPlannedShot({ destination: 'ig_post', shot_type: 'finished_drink', shot_slots: { product_names: ['Guji', 'Kenya AA+'] } }, { enabled: true }).brief
  assertEquals((drink.shot_slots as Record<string, unknown>).product_names, undefined)
})

Deno.test('weekly mix: classify by art-director space first, then by the planned shot', () => {
  assertEquals(classifyIgImage({ shot_type: 'bag_hero', shot_slots: { moment: 'the bag on a picnic in nature' } }), 'lifestyle')
  assertEquals(classifyIgImage({ shot_type: 'bag_hero', shot_slots: { moment: 'the bag on the counter' } }), 'other')
  assertEquals(classifyIgImage({ shot_type: 'bar_moment' }), 'real_place')
  assertEquals(classifyIgImage({ shot_type: 'roastery' }), 'real_place')
  assertEquals(classifyIgImage({ shot_type: 'bar_moment' }, 'lifestyle'), 'lifestyle')
  assertEquals(classifyIgImage({ shot_type: 'finished_drink' }, 'craft'), 'real_place')
  assertEquals(classifyIgImage({ shot_type: 'roastery' }, 'product'), 'other')
  assertEquals(classifyIgImage(null), 'other')
})

Deno.test('weekly mix: 80% lifestyle, every 5th image a real bar/roastery one', () => {
  const c = { lifestyle: 0, real_place: 0, other: 0 }
  const order: string[] = []
  for (let i = 0; i < 11; i++) { const k = nextImageKind(c); order.push(k); c[k]++ }
  assertEquals(c, { lifestyle: 9, real_place: 2, other: 0 })
  assertEquals(order[4], 'real_place'); assertEquals(order[9], 'real_place')
  // Refusals: other kinds always, a real one above 20%; never a lifestyle one.
  assert(mixRefusal({ lifestyle: 3, real_place: 0, other: 0 }, 'other'))
  assertEquals(mixRefusal({ lifestyle: 0, real_place: 0, other: 0 }, 'real_place'), null)
  assert(mixRefusal({ lifestyle: 1, real_place: 1, other: 0 }, 'real_place'))
  assertEquals(mixRefusal({ lifestyle: 4, real_place: 1, other: 0 }, 'real_place'), null)
  assertEquals(mixRefusal({ lifestyle: 20, real_place: 0, other: 0 }, 'lifestyle'), null)
  assertEquals(classifyIgImage({ shot_type: 'finished_drink', scene_brief: 'LIFESTYLE: a picnic in a pine forest' }), 'lifestyle')
  const text = weeklyMixInstructions({ lifestyle: 4, real_place: 0, other: 0 })
  assert(text.includes('80%') && text.includes("NEXT IG IMAGE: an image of Minuto's own place"))
})

Deno.test('lifestyleShotConflict: a bar/roastery shot with a LIFESTYLE: brief is a conflict', () => {
  assertEquals(lifestyleShotConflict({ shot_type: 'bar_moment', scene_brief: 'LIFESTYLE: A wide shot of Minuto\'s espresso bar' }), true)
  assertEquals(lifestyleShotConflict({ shot_type: 'roastery', scene_brief: '  lifestyle: x' }), true)
  assertEquals(lifestyleShotConflict({ shot_type: 'bar_moment', scene_brief: 'Bar moment: a cup in hand.' }), false)
  assertEquals(lifestyleShotConflict({ shot_type: 'finished_drink', scene_brief: 'LIFESTYLE: a picnic' }), false)
  assertEquals(lifestyleShotConflict(null), false)
})


// ── Jars + missing packshots (2026-12-02) ────────────────────────────────────

Deno.test('special editions are jars, everything else stays a bag', () => {
  assertEquals(packKindFor(LEONA), 'jar')
  assertEquals(packKindFor(AJI), 'jar')
  assertEquals(packKindFor(GUJI), 'bag')
  assertEquals(packKindFor('Toddy cold brew system'), 'bag')
})

Deno.test('productsWithoutPackshot names exactly the coffees with no studio photo', () => {
  assertEquals(productsWithoutPackshot({ product_name: GUJI }), [])
  assertEquals(productsWithoutPackshot({ product_name: LEONA }), [])
  assertEquals(productsWithoutPackshot({ product_name: 'Ethiopia Sidamo' }), ['Ethiopia Sidamo'])
  assertEquals(productsWithoutPackshot({ product_name: GUJI, product_names: [GUJI, 'Ethiopia Sidamo'] }), ['Ethiopia Sidamo'])
  assertEquals(productsWithoutPackshot({}), [])
})

Deno.test('a jar shot never asks for a bag, a stag logo or the MINUTO wordmark', () => {
  const shot = SHOTS.bag_hero
  const slots = { product_name: LEONA, moment: 'the bag on a picnic in nature' }
  const prompt = bagScenePrompt(shot, slots, '9:16')
  assert(prompt.includes(`coffee jar from the reference image`), prompt)
  assert(!/\bbag\b/.test(prompt.replace('No other bags, jars', '').replace('never shown as a bag', '')), prompt)
  assert(!prompt.includes('stag logo') && !prompt.includes('MINUTO Café Roastery'), prompt)
  assert(prompt.includes('lid closed'), prompt)
  for (const q of shotChecklist(shot, slots)) assert(!/\bbag\b/.test(q), q)
  assert(shotEditBrief(shot, slots).startsWith('The Minuto coffee jar, the jar on a picnic in nature.'))
  assert(shotSceneSummary(shot, slots).includes('coffee jar, the jar on a picnic'))
})

Deno.test('a bag + jar shot keeps the bag rules for the bag and jar rules for the jar', () => {
  const slots = { product_name: GUJI, product_names: [GUJI, LEONA], moment: 'the bag on the counter' }
  const prompt = bagScenePrompt(SHOTS.bag_hero, slots, '4:5')
  assert(prompt.includes('coffee bags and jars from the reference images'), prompt)
  assert(prompt.includes('Each bag keeps its exact proportions, stag logo'), prompt)
  assert(prompt.includes('each jar keeps its exact shape'), prompt)
  const check = packLabelCheckPrompt([GUJI, LEONA])!
  assert(check.includes('(bag)') && check.includes('(jar)') && check.includes('"MINUTO"'), check)
})

Deno.test('bag-only shots keep the exact old wording (prompt, rules, label check)', () => {
  const slots = { product_name: GUJI, moment: 'the bag on the counter' }
  assertEquals(packLabelCheckPrompt([GUJI]), null)
  assertEquals(bagSceneRules('square', 1, ['bag']), bagSceneRules('square', 1))
  assertEquals(bagSceneRules('square', 2, ['bag', 'bag']), bagSceneRules('square', 2))
  assert(bagScenePrompt(SHOTS.bag_hero, slots, '1:1').includes(`coffee bag from the reference image, sealed and standing upright`))
  assertEquals(shotEditBrief(SHOTS.bag_hero, slots), 'The Minuto coffee bag, the bag on the counter. The bag and its printed label stay exactly as photographed. Warm, calm, natural light.')
})

Deno.test('a jar-only label check drops the bag wordmark rule', () => {
  const check = packLabelCheckPrompt([LEONA])!
  assert(!check.includes('"MINUTO"'), check)
  assert(check.includes('a jar is shown as a bag'), check)
})

Deno.test('planners are told which coffees a bag shot can show, jars marked', () => {
  const list = packshotCoffeeList()
  assert(list.includes('Guji') && list.includes('Sweet Leona (jar)') && list.includes('Aji Bourbon (jar)'), list)
  assert(plannerShotInstructions().includes(list))
})

Deno.test('a coffee with no studio photo (or an invented one) is caught; a real one is not', () => {
  assertEquals(productsWithoutPackshot({ product_name: 'פולי קפה קולומביה סופרימו חד זני - Minuto Specialty Coffee Colombia Supremo' }).length, 1)
  assertEquals(productsWithoutPackshot({ product_name: 'Minuto Specialty Coffee Aristo 330g' }), [])
  assertEquals(productsWithoutPackshot({ product_names: ['Aristo', 'Colombia Supremo'] }), ['Colombia Supremo'])
})
