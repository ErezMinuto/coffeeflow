// ============================================================================
// SHOT LIBRARY — the only scenes the Instagram image pipeline may render.
// ============================================================================
//
// docs/image-pipeline/plan.md (approved 2026-10-28). Free-form scene briefs
// asked the image model to invent pours, hands and contact it cannot draw
// (floating V60, two left hands, a portafilter pouring onto a table) and
// "concept" scenes that read as off brand (a leaf on a table, a bean dropped
// into water). Each shot here is a scene the pipeline can make reliably:
//
//   • real_photo — a photo from Minuto's own library (marketing/upload_images/
//     <folder>/), lightly EDITED: reframed, relit, at most a small action.
//     Hands, machines, pours and the roaster are real, so their physics are.
//   • generated  — a static still life (no hands, nothing pouring), rendered
//     from ONE real reference photo and a short positive prompt (owner rule:
//     ~50 words, no negative lists, no overrides).
//
// The bag is NEVER generated (owner decision: real bag photos only). Bag shots
// use real photos of the bag (upload_images/bag_scenes/, from the owner's
// shoot) or, until those exist, the product's studio packshot on its own
// plain background.
//
// Pure module: no I/O, so planners, the renderer (visual-test) and the critic
// (seo-worker-visual) share one definition. Tests: shot_library_test.ts.

export type ShotType =
  | 'bag_hero'
  | 'bar_moment'
  | 'roastery'
  | 'brew_ritual'
  | 'finished_drink'
  | 'beans_closeup'
  | 'bag_with_drink'

export interface ShotSlots {
  // Required for bag shots: the WooCommerce product (Hebrew or English name).
  product_name?: string
  // Bag shots only, optional: 2-3 Minuto coffees shown together around one
  // theme (owner, 2026-11-18). product_name is always the first of them, so
  // everything that reads one product (no-repeat, guards) keeps working.
  product_names?: string[]
  // Which moment of the shot, from the shot's `moments` list.
  moment?: string
  // finished_drink only.
  drink?: string
}

export interface ShotDef {
  id:          ShotType
  label:       string
  // One line for the planner menu: what the shot shows and when to use it.
  use_for:     string
  source:      'real_photo' | 'generated'
  // Library folders under marketing/upload_images/ that feed the shot, in
  // preference order.
  folders:     string[]
  moments:     string[]
  needs_product: boolean
  // False until the owner's shoot fills the folder; planners never see it.
  enabled:     boolean
  // Moments of a generated shot that are shown with a real photo instead,
  // as photographed: motion the image model draws badly (owner, 2026-10-28:
  // generated falling beans "not natural"). Matched by referenceSubject.
  real_moments?: string[]
  // Reference folders for one moment, when the shot's folders would hand the
  // model the wrong anchor (see bar_moment / steaming milk).
  moment_folders?: Record<string, string[]>
}

export const SHOTS: Record<ShotType, ShotDef> = {
  bag_hero: {
    id: 'bag_hero', label: 'Bag hero',
    use_for: 'a Minuto coffee bag as the hero, for a product, a launch or a roast-of-the-week post; in the shop or as a lifestyle photo at home or out in nature',
    // A new scene around the real bag (bagScenePrompt, owner 2026-11-07);
    // the real photo below is the fallback when no render passes the label check.
    source: 'real_photo', folders: ['bag_scenes', 'coffee_bags'],
    // Lifestyle moments (owner, 2026-11-18): the bag out in the world, at home
    // and in nature, not only in the shop.
    moments: ['the bag on the counter', 'the bag in daylight', 'the bag in warm lamp light',
      'the bag on a breakfast table at home', 'the bag on a picnic in nature', 'the bag on a balcony at sunrise', 'the bag on a camping trip'],
    needs_product: true, enabled: true,
  },
  bar_moment: {
    id: 'bar_moment', label: 'Bar moment',
    use_for: "Minuto's espresso bar and its Strada X: freshly steamed milk, a just-pulled espresso, a fresh cup at the bar, the bar itself",
    // RECREATED from the real photo (owner, 2026-11-04): the photo that
    // matches the moment anchors the real machine; the prompt makes a clean,
    // calm, STILL scene around it. Never published raw (dirty steam lever,
    // stained drip tray, cluttered shelves), and no hands or pours (those are
    // what image models draw wrong).
    source: 'generated', folders: ['hands', 'machine', 'pitchers'],
    moments: ['steaming milk', 'pulling an espresso shot', 'a cup in hand', 'the espresso bar'],
    // hands/ holds barista photos of the wand IN the pitcher; as a reference
    // the model copies that wand and draws a second one (2026-11-07).
    moment_folders: { 'steaming milk': ['machine', 'pitchers'] },
    needs_product: false, enabled: true,
  },
  roastery: {
    id: 'roastery', label: 'Roastery',
    use_for: "Minuto's own drum roaster: roast day, fresh beans dropping into the cooler, behind the scenes",
    // Generated AROUND a real photo of the roaster (owner, 2026-10-28): the
    // photo that matches the moment anchors the machine, the prompt sets a
    // clean, plain roastery wall behind it. Published as photographed, the
    // real photos carried whatever was behind the roaster (a restroom door).
    source: 'generated', folders: ['roaster'],
    // Every moment is recreated from the matching real photo (owner,
    // 2026-11-04: recreate by default, never publish raw).
    moments: ['the roaster at work', 'fresh beans dropping into the cooling bin', 'a close-up of the roaster'],
    needs_product: false, enabled: true,
  },
  brew_ritual: {
    id: 'brew_ritual', label: 'Brew ritual',
    use_for: 'home brewing equipment Minuto uses and sells: Chemex, dripper, AeroPress, moka pot, server',
    // Generated AROUND a real photo of Minuto's own equipment (owner,
    // 2026-10-28): the photo anchors what the Chemex/dripper looks like, the
    // prompt sets a clean, still scene. Still on purpose — pours and hands
    // come from real photos only (that is where floating drippers came from).
    source: 'generated', folders: ['brewing'],
    moments: ['a Chemex', 'a pour-over dripper', 'an AeroPress', 'a moka pot', 'a glass server'],
    needs_product: false, enabled: true,
  },
  finished_drink: {
    id: 'finished_drink', label: 'Finished drink',
    use_for: 'a finished coffee drink in a Minuto cup, still life, no hands: espresso, cappuccino, a latte with latte art, filter coffee',
    source: 'generated', folders: ['cups'],
    moments: ['eye level', 'top down'],
    needs_product: false, enabled: true,
  },
  beans_closeup: {
    id: 'beans_closeup', label: 'Beans close-up',
    use_for: 'freshly roasted Minuto beans up close: a roast, an origin, freshness',
    source: 'generated', folders: ['beans'],
    moments: ['beans in a cupping tray', 'beans in a small ceramic dish', 'a handful of beans on wood'],
    needs_product: false, enabled: true,
  },
  bag_with_drink: {
    id: 'bag_with_drink', label: 'Bag and drink',
    use_for: 'a Minuto bag next to a finished cup, pairing a product with how it tastes',
    source: 'real_photo', folders: ['bag_scenes'],
    moments: ['the bag beside a cup', 'the bag and a cup outdoors'],
    needs_product: true, enabled: true,    // owner's bag shoot 2026-10-28 (every photo has an espresso)
  },
}

export const ENABLED_SHOTS = (Object.values(SHOTS) as ShotDef[]).filter(s => s.enabled)

// Library photos the pipeline must never use, as <folder>/<file>: neither
// published as photographed nor as a generated shot's reference. Applied at
// render time, so a prepared copy still in storage can't ship either;
// docs/image-pipeline/library_exclude.txt lists the same photos for the prep
// script.
export const PHOTO_EXCLUDE: ReadonlySet<string> = new Set([
  'roaster/IMG_5172.jpg',   // restroom door and sign behind the roaster (owner, 2026-10-28)
  'roaster/IMG_5188.jpg',   // sack of GREEN coffee: never a featured subject (brand rule)
  'roaster/IMG_5189.jpg',   // the small tabletop sample roaster, not the drum roaster
  'hands/IMG_5190.jpg',     // awkward crop: paper takeaway cups, forearm across the frame
  'hands/IMG_5191.jpg',     // same scene as IMG_5190
  'machine/espresso_bar_2026-10-16_06.jpg',   // order tickets at the bottom of the frame
  // Bag "window" photos: the street behind the bag (parked cars, passers-by).
  // Owner, 2026-10-29: bags use the counter photos only.
  ...['aristo', 'dark_chocolate', 'guatemala_antigua', 'guji', 'jungle_java', 'velvet_star', 'yirgacheffe']
    .map(slug => `bag_scenes/${slug}_window.jpg`),
])

// What the reference photo must show, matched against the library captions.
// On the subject (and, for the roaster, the moment) alone: matching on the
// whole prompt picked the moka-pot photo for "a pour-over dripper".
export function referenceSubject(shot: ShotDef, slots: ShotSlots): string {
  const moment = resolveMoment(shot, slots.moment)
  switch (shot.id) {
    case 'brew_ritual':
      return `A photo showing ${moment} (that exact kind of brewer, nothing else).`
    case 'finished_drink':
      return 'A clean photo of a single coffee cup.'
    case 'bar_moment':
      return moment === 'steaming milk'
        // A pitcher photo, not wand-in-pitcher: with that reference the model
        // drew its wand AND the prompt's, two wands in both prod renders (2026-11-07).
        ? 'A photo of a milk pitcher on the drip tray of an espresso machine.'
        : moment === 'pulling an espresso shot'
          ? 'A photo of espresso pouring from a portafilter into a cup on the machine.'
          : moment === 'a cup in hand'
            ? 'A photo of a hand holding a coffee cup at the espresso bar.'
            : 'A photo of the whole espresso machine and bar.'
    case 'roastery':
      return moment === 'fresh beans dropping into the cooling bin'
        ? 'A photo of freshly roasted coffee beans caught falling down a steel chute onto a pile of beans.'
        : moment === 'a close-up of the roaster'
          ? "A close-up photo of the main drum roaster's front: the drum door, sight glass and gauge."
          : 'A photo of the whole main drum roaster with its round cooling bin.'
    default:
      return 'A clean photo of roasted coffee beans.'
  }
}

// True when this pick is a real photo published as photographed: a
// real_photo shot, or one of a generated shot's real_moments.
export function shotUsesRealPhoto(shot: ShotDef, slots: ShotSlots): boolean {
  return shot.source === 'real_photo' || (shot.real_moments ?? []).includes(resolveMoment(shot, slots.moment))
}

// Library folders that may anchor this shot's moment.
export function shotFolders(shot: ShotDef, slots: ShotSlots): string[] {
  return shot.moment_folders?.[resolveMoment(shot, slots.moment)] ?? shot.folders
}

export function isShotType(v: unknown): v is ShotType {
  return typeof v === 'string' && v in SHOTS
}

// The moment to use: the requested one when it is on the shot's list
// (case-insensitive), else the shot's first moment.
export function resolveMoment(shot: ShotDef, moment?: string): string {
  const m = (moment ?? '').trim().toLowerCase()
  return shot.moments.find(x => x.toLowerCase() === m) ?? shot.moments[0]
}

export const MAX_BAGS_PER_SHOT = 3

/** The bags a bag shot shows: product_names when it lists 2-3 distinct
 *  coffees, else product_name alone. Never more than MAX_BAGS_PER_SHOT. */
export function shotProducts(slots: ShotSlots): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const n of [slots.product_name, ...(Array.isArray(slots.product_names) ? slots.product_names : [])]) {
    const v = typeof n === 'string' ? n.trim() : ''
    if (v && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); out.push(v) }
  }
  return out.slice(0, MAX_BAGS_PER_SHOT)
}

/** Clean a planner's product_names: 2-3 distinct names, first = product_name. */
export function normalizeProductNames(productName: string | undefined, raw: unknown): string[] | undefined {
  const names = shotProducts({ product_name: productName, product_names: Array.isArray(raw) ? raw.map(String) : [] })
  return names.length >= 2 ? names : undefined
}

// ── Packshots ────────────────────────────────────────────────────────────────
// Studio packshots in upload_images/coffee_bags/, keyed by file. Aliases match
// woo_products names, which are often Hebrew-only for house blends.
// `slug` names the product's real bag photos in upload_images/bag_scenes/
// (<slug>_window.jpg, <slug>_counter.jpg, …), so a bag shot always shows
// the right bag without asking a model which bag is in the photo.
// `pack`: special editions ship in a glass JAR, never a bag (owner rule), so
// every prompt, QA question and label check names a jar for them. Default bag.
export type PackKind = 'bag' | 'jar'
export interface Packshot { file: string; slug: string; aliases: string[]; pack?: PackKind }
export const PACKSHOTS: Packshot[] = [
  { file: 'ARISTO.png',            slug: 'aristo',            aliases: ['aristo', 'אריסטו'] },
  { file: 'BRAZIL.png',            slug: 'brazil',            aliases: ['brazil', 'sertão', 'sertao', 'ברזיל'] },
  { file: 'Dark_CHOCO.png',        slug: 'dark_chocolate',    aliases: ['dark chocolate'] },
  { file: 'Daye_BENSA.png',        slug: 'daye_bensa',        aliases: ['daye bensa', 'דיי בנסה'] },
  { file: 'DECAFF.png',            slug: 'decaf',             aliases: ['decaf', 'נטול קפאין'] },
  { file: 'GUATEMALA_antigua.png', slug: 'guatemala_antigua', aliases: ['guatemala', 'antigua', 'אנטיגואה'] },
  { file: 'GUJI.png',              slug: 'guji',              aliases: ['guji', "גוג'י"] },
  { file: 'INTENSO.png',           slug: 'intenso',           aliases: ['intenso', 'אינטנסו'] },
  { file: 'JUNGLE_JAVA.png',       slug: 'jungle_java',       aliases: ['jungle java'] },
  { file: 'Kenya_AA+.png',         slug: 'kenya',             aliases: ['kenya', 'קניה'] },
  { file: 'PRESTIGE.png',          slug: 'prestige',          aliases: ['prestige', "פרסטיז'", 'פרסטיז'] },
  { file: 'STAR_VELVET.png',       slug: 'velvet_star',       aliases: ['velvet star', 'star velvet'] },
  { file: 'TRIESTe.png',           slug: 'triest',            aliases: ['triest', 'trieste', 'טריאסט'] },
  { file: 'yirgachffe.png',        slug: 'yirgacheffe',       aliases: ['yirgacheffe', 'yirgacheffee', 'יירגשף'] },
  // Special editions (jars). Added 2026-12-02 after a Sweet Leona story failed
  // three times on "no prepared photo or packshot".
  { file: 'SWEET_LEONA.png',       slug: 'sweet_leona',       aliases: ['sweet leona'], pack: 'jar' },
  { file: 'AJI_BOURBON.jpg',       slug: 'aji_bourbon',       aliases: ['aji bourbon'], pack: 'jar' },
]

function productEntry(productName: string | undefined): Packshot | null {
  const n = (productName ?? '').toLowerCase()
  return n ? PACKSHOTS.find(p => p.aliases.some(a => n.includes(a))) ?? null : null
}

export function packshotFor(productName: string | undefined): string | null {
  const hit = productEntry(productName)
  return hit ? `coffee_bags/${hit.file}` : null
}

/** 'bag' or 'jar'; a product with no packshot reads as a bag (the old wording). */
export function packKindFor(productName: string | undefined): PackKind {
  return productEntry(productName)?.pack ?? 'bag'
}

/** The products of a shot the pipeline has no picture of. visual-test can
 *  render neither a scene nor a fallback for these, so a bag shot naming one
 *  can never succeed. */
export function productsWithoutPackshot(slots: ShotSlots): string[] {
  return shotProducts(slots).filter(n => !packshotFor(n))
}

/** Plural noun for several products: "bags", "jars" or "bags and jars". */
function packNounPlural(kinds: PackKind[]): string {
  const set = new Set(kinds)
  return set.size > 1 ? 'bags and jars' : `${kinds[0] ?? 'bag'}s`
}

/** The coffees a bag shot can show, for planner prompts. */
export function packshotCoffeeList(): string {
  const title = (s: string) => s.replace(/\b\p{L}/gu, c => c.toUpperCase())
  return PACKSHOTS.map(p => `${title(p.aliases[0])}${p.pack === 'jar' ? ' (jar)' : ''}`).join(', ')
}

// True when a bag_scenes file name is a photo of this product's bag.
export function isBagSceneOf(fileName: string, productName: string | undefined): boolean {
  const hit = productEntry(productName)
  return !!hit && fileName.toLowerCase().startsWith(`${hit.slug}_`)
}

// ── Prompts ──────────────────────────────────────────────────────────────────

const RATIO_WORDS: Record<string, string> = {
  '9:16': 'vertical 9:16', '4:5': 'vertical 4:5', '1:1': 'square', '16:9': 'wide 16:9',
}

// What a real-photo edit should show. The edit prompt in visual-test supplies
// the preservation rules; this is the short "scene" part it is given.
export function shotEditBrief(shot: ShotDef, slots: ShotSlots): string {
  const moment = resolveMoment(shot, slots.moment)
  switch (shot.id) {
    case 'bag_hero':
    case 'bag_with_drink': {
      const k = packKindFor(slots.product_name)
      return `The Minuto coffee ${k}, ${moment.replace(/\bbag\b/g, k)}. The ${k} and its printed label stay exactly as photographed. Warm, calm, natural light.`
    }
    case 'bar_moment':
      return `Minuto's espresso bar: ${moment}. Keep the real barista hands, machine and cups exactly as photographed. Warm morning light.`
    case 'roastery':
      return `Minuto's roastery: ${moment}. Keep the real roaster exactly as photographed. Warm, moody light.`
    case 'brew_ritual':
      return `${moment[0].toUpperCase()}${moment.slice(1)} on Minuto's counter. Keep the equipment exactly as photographed. Soft daylight.`
    default:
      return moment
  }
}

// Bag shots: a NEW scene built around the real bag (owner, 2026-11-07), the
// pattern generate-campaign/scene_image.ts proved for emails: the bag's real
// photo goes to Nano Banana Pro as the reference, and a label check against
// that photo throws away any render that redraws the bag. The real photo is
// published only when no render passes.
export function bagScenePrompt(shot: ShotDef, slots: ShotSlots, ratio: string): string {
  const frame = RATIO_WORDS[ratio] ?? ratio
  const names = shotProducts(slots)
  const name = (names[0] ?? 'coffee').trim()
  const kinds = names.map(packKindFor)
  const bag = names.length > 1
    ? `the ${names.length} real Minuto coffee ${packNounPlural(kinds)} from the reference images (${names.map(n => `"${n}"`).join(', ')}), sealed and standing upright side by side, slightly staggered, every label facing the camera`
    : `the real Minuto "${name}" coffee ${kinds[0] ?? 'bag'} from the reference image, sealed and standing upright`
  const scene: Record<string, string> = {
    'the bag on the counter': `${bag} on a warm wooden café counter, a few freshly roasted coffee beans beside it, soft morning window light`,
    'the bag in daylight': `${bag} on a pale stone surface by a window, bright natural daylight and soft shadows`,
    'the bag in warm lamp light': `${bag} on a dark wooden shelf in the warm glow of a lamp, a calm evening mood`,
    'the bag beside a cup': `${bag} on a warm wooden café counter beside a freshly made espresso in a small ceramic cup on its saucer, soft morning light`,
    // Lifestyle (owner, 2026-11-18): real places a customer drinks Minuto coffee.
    'the bag on a breakfast table at home': `${bag} on a wooden kitchen table at home by a sunny window, beside a ceramic cup of coffee and a plate with a croissant, a linen napkin, morning sun casting soft window shadows across the table`,
    'the bag on a picnic in nature': `${bag} on a checked picnic blanket in a pine forest clearing, beside a ceramic cup of coffee, dappled late-afternoon sunlight through the trees, the forest softly out of focus behind`,
    'the bag on a balcony at sunrise': `${bag} on a small wooden balcony table beside a cup of coffee, potted herbs at the edge of the frame, the city rooftops softly out of focus behind in warm golden sunrise light`,
    'the bag on a camping trip': `${bag} on a flat rock beside an enamel camping mug of coffee, a small camping stove and a manual coffee grinder nearby, a misty valley softly out of focus behind in early-morning light`,
    'the bag and a cup outdoors': `${bag} on a weathered wooden outdoor café table beside a freshly made cappuccino in a ceramic cup on its saucer, open shade, a leafy street softly out of focus behind`,
  }
  const moment = resolveMoment(shot, slots.moment)
  return `Scene: a ${frame} editorial photograph of ${scene[moment] ?? scene['the bag on the counter']}.\n\n` + BAG_PHOTO_STYLE + '\n\n' + bagSceneRules(frame, names.length || 1, kinds)
}

// Owner, 2026-11-18: images should look like a real photographer took them.
export const BAG_PHOTO_STYLE = 'Shot by a professional lifestyle photographer on a full-frame camera with a 50mm prime lens at f/2.8: ' +
  'real natural light with a clear direction and soft real shadows, shallow depth of field with the background gently blurred, ' +
  'true-to-life colours, believable everyday textures and small natural imperfections, subtle film grain. A real photograph, never a glossy CGI render.'

// Owner 2026-11-24 and 11-26: no steam rising from a served drink, milk
// drink or espresso alike.
export const NO_DRINK_STEAM = 'Any cup or glass of coffee shows no steam or vapour rising from it.'
export const DRINK_STEAM_CHECK = 'Is the drink free of any steam, vapour or wisp rising from it?'

export function bagSceneRules(frame: string, count = 1, kinds: PackKind[] = []): string {
  if (kinds.includes('jar')) return jarSceneRules(frame, count, kinds)
  if (count > 1) {
    return `Hard rules: show all ${count} bags from the references, each exactly once, every bag SEALED and upright (never open, torn or spilling). ` +
      `Each bag keeps its exact proportions, stag logo, "MINUTO Café Roastery" wordmark and label artwork; do not redraw, simplify or invent label text. ` +
      `Every label faces the camera and is in sharp focus. Any loose coffee beans are medium-roasted, light-cinnamon brown, not black or oily. ` +
      `${NO_DRINK_STEAM} ` +
      `No other bags or packaging, no people, no hands, no added text, numbers, prices, signs or logos anywhere except what is printed on the real bags. ` +
      `Premium, warm, natural photography for a specialty coffee roastery's Instagram. ${frame[0].toUpperCase()}${frame.slice(1)} frame.`
  }
  return `Hard rules: show the bag from the reference exactly once, SEALED and upright (never open, torn or spilling). ` +
    `It keeps its exact proportions, stag logo, "MINUTO Café Roastery" wordmark and label artwork; do not redraw, simplify or invent label text. ` +
    `The label faces the camera and is in sharp focus. Any loose coffee beans are medium-roasted, light-cinnamon brown, not black or oily. ` +
    `${NO_DRINK_STEAM} ` +
    `No other bags or packaging, no people, no hands, no added text, numbers, prices, signs or logos anywhere except what is printed on the real bag. ` +
    `Premium, warm, natural photography for a specialty coffee roastery's Instagram. ${frame[0].toUpperCase()}${frame.slice(1)} frame.`
}

// Rules when any product is a jar. A jar has no stag logo or MINUTO wordmark,
// so the bag rules would tell the model to draw them onto it.
function jarSceneRules(frame: string, count: number, kinds: PackKind[]): string {
  const hasBag = kinds.includes('bag')
  const keeps = [
    hasBag ? `each bag keeps its exact proportions, stag logo, "MINUTO Café Roastery" wordmark and label artwork` : '',
    `${count > 1 ? 'each jar' : 'the jar'} keeps its exact shape, glass colour, lid and label artwork`,
  ].filter(Boolean).join('; ')
  const what = count > 1 ? `all ${count} ${packNounPlural(kinds)} from the references, each exactly once` : 'the jar from the reference exactly once'
  const sealed = count > 1 ? 'every one SEALED and upright, every jar lid closed' : 'SEALED and upright, its lid closed'
  return `Hard rules: show ${what}, ${sealed} (never open, tipped over, torn or spilling). ` +
    `${keeps[0].toUpperCase()}${keeps.slice(1)}; do not redraw, simplify or invent label text. A jar is never shown as a bag. ` +
    `${count > 1 ? 'Every label faces' : 'The label faces'} the camera and is in sharp focus. Any loose coffee beans are medium-roasted, light-cinnamon brown, not black or oily. ` +
    `${NO_DRINK_STEAM} ` +
    `No other bags, jars or packaging, no people, no hands, no added text, numbers, prices, signs or logos anywhere except what is printed on the real labels. ` +
    `Premium, warm, natural photography for a specialty coffee roastery's Instagram. ${frame[0].toUpperCase()}${frame.slice(1)} frame.`
}

/** Label check for a scene with a jar in it; null when every product is a
 *  bag (visual-test then keeps generate-campaign's bag check, unchanged). */
export function packLabelCheckPrompt(names: string[]): string | null {
  const kinds = names.map(packKindFor)
  if (!kinds.includes('jar')) return null
  const items = names.map((n, i) => `${n} (${kinds[i]})`).join(', ')
  const noun = names.length > 1 ? packNounPlural(kinds) : kinds[0]
  return `You are a strict brand-compliance checker for a coffee roastery's marketing image. Compare the generated image with the reference ${names.length > 1 ? 'images' : 'image'}.
Expected: exactly the ${names.length} reference ${noun} (${items}), each once.
FAIL the image if ANY of these is true:
- an expected item is missing, appears more than once, or an unexpected/invented bag, jar or other packaging appears
- a jar is shown as a bag, or a bag as a jar
${kinds.includes('bag') ? '- the large wordmark on any bag is not exactly "MINUTO" or the line under it is not exactly "Café Roastery" (check every letter)\n' : ''}- the product name printed on any label is misspelled, hidden or cut off, or differs from the name printed on its reference
- any label artwork, glass colour, lid or colours clearly differ from its reference (ignore the tiny fine-print lines; they are always unreadable and do not count)
- a bag is open, torn or spilling, or a jar is open, tipped over or spilling
- there are people or hands, or any added text, numbers, prices or logos outside the labels
Reply with JSON only: {"pass": true|false, "issues": ["short reason", ...]}`
}

// Generated still lifes: one positive scene, about 50 words, written for the
// image model with ONE reference photo attached (a real Minuto cup or beans).
export function shotGeneratePrompt(shot: ShotDef, slots: ShotSlots, ratio: string): string {
  const frame = RATIO_WORDS[ratio] ?? ratio
  const moment = resolveMoment(shot, slots.moment)
  if (shot.id === 'finished_drink') {
    const drink = (slots.drink ?? 'cappuccino').trim()
    const view = moment === 'top down' ? 'seen from directly above' : 'seen at eye level'
    return `A ${frame} editorial photograph of a freshly made ${drink} in the cup from the reference photo, ${view}. ` +
      `The cup stands alone on its saucer on a clean, warm wooden counter in soft morning window light, with gentle shadows and shallow depth of field. ` +
      `Natural film grain, calm and minimal.`
  }
  if (shot.id === 'brew_ritual') {
    const scene: Record<string, string> = {
      'a Chemex': 'freshly brewed coffee in the glass carafe and a damp paper filter of coffee grounds in its top',
      'a pour-over dripper': 'the dripper sitting on a glass server of freshly brewed coffee, a damp paper filter of grounds inside it',
      'an AeroPress': 'the AeroPress standing on a cup of freshly brewed coffee',
      'a moka pot': 'a thin wisp of steam rising from its spout, a small cup of coffee beside it',
      'a glass server': 'the server filled with freshly brewed amber coffee',
    }
    return `A ${frame} editorial photograph of ${moment}, exactly the one in the reference photo, standing on a clean, warm wooden counter, ` +
      `${scene[moment] ?? 'freshly brewed coffee inside'}. The counter is otherwise bare. Soft morning window light, gentle shadows, shallow depth of field, ` +
      `calm and minimal, natural film grain.`
  }
  if (shot.id === 'roastery') {
    // The wall line is what keeps the real photo's background out (a
    // restroom door), phrased as what IS there (owner: positive prompts).
    const wall = 'Behind it is only a plain, dark charcoal roastery wall with warm amber light falling across it.'
    const scene: Record<string, string> = {
      'the roaster at work': `the drum roaster from the reference photo, exactly as it is, from the same angle, its sight glass and round cooling bin full of freshly roasted medium-brown coffee beans. ${wall}`,
      'fresh beans dropping into the cooling bin': `the round cooling bin of the drum roaster from the reference photo, exactly as it is, piled with freshly roasted, evenly medium-brown coffee beans just dropped from the drum, its stirring arms resting in the beans. ${wall}`,
      'a close-up of the roaster': `a close-up of the front of the drum roaster from the reference photo, exactly as it is: the drum door, gauge and sight glass, the glass full of freshly roasted medium-brown beans. ${wall}`,
    }
    return `A ${frame} editorial photograph of ${scene[moment]} Warm, moody light, shallow depth of field, natural film grain.`
  }
  if (shot.id === 'bar_moment') {
    // Minuto's Strada X from the reference photo, in a still moment. Spotless
    // metal and a tidy bar are what the raw photos lacked (owner, 2026-11-04).
    const machine = 'the espresso machine from the reference photo, exactly as it is'
    const scene: Record<string, string> = {
      // Framed low so the steam wand sits ABOVE the frame: every
      // render that showed the wand doubled it (owner rejected both, 2026-11-07).
      'steaming milk': `a stainless milk pitcher of glossy steamed microfoam standing alone on the drip tray of ${machine}, framed close and low, the steam wand above the frame, a wisp of steam rising from the milk`,
      'pulling an espresso shot': `two small glass cups of freshly pulled espresso with rich golden crema standing on the drip tray of ${machine}, beside its group heads; the shot is finished, the spouts are dry and nothing is dripping`,
      'a cup in hand': `a freshly made cappuccino with latte art in a ceramic cup on its saucer, standing flat on the wooden bar counter, with ${machine} softly out of focus behind it`,
      'the espresso bar': `${machine} on Minuto's bar, its shelves tidy with stacked glasses and cups`,
    }
    return `A ${frame} editorial photograph of ${scene[moment] ?? scene['the espresso bar']}. Spotless polished metal, a clean drip tray, ` +
      `warm soft morning light, shallow depth of field, natural film grain.`
  }
  // beans_closeup
  return `A ${frame} close-up editorial photograph of freshly roasted, medium-brown coffee beans, ${moment}, like the beans in the reference photo. ` +
    `Matte, dry beans with visible centre creases, warm side light, soft shadows, shallow depth of field. ` +
    `Natural film grain, calm and minimal.`
}

// ── QA checklist ─────────────────────────────────────────────────────────────
// Atomic yes/no questions the critic answers. Each must be answered YES for
// the image to pass. Only questions the shot can actually fail on.
export function shotChecklist(shot: ShotDef, slots: ShotSlots): string[] {
  // Every question is phrased so that "yes" is good; "n/a" is allowed when a
  // conditional question does not apply (the critic counts it as a pass).
  const photo  = 'Does the image look like a real photograph (not a render or illustration)?'
  const ground = 'Is every object resting on a surface or held by a hand, with nothing floating?'
  const text   = 'Is all sharp, readable text in the image correctly spelled? (n/a if there is none)'
  switch (shot.id) {
    case 'bag_hero':
    case 'bag_with_drink': {
      const names = shotProducts(slots)
      if (names.length > 1) {
        const ks = packNounPlural(names.map(packKindFor))
        return [ground, text,
          `Are exactly ${names.length} Minuto coffee ${ks} the main subject, each shown once?`,
          `Do the ${ks}' printed labels read clearly as ${names.join(', ')}?`,
          `Are the ${ks} sealed and upright, with no people, hands or other packaging in the image?`,
          ...(shot.id === 'bag_with_drink' ? [`Is there a finished coffee drink next to the ${ks}?`, DRINK_STEAM_CHECK] : [])]
      }
      // Packshots are studio images by design, so no "real photograph" question.
      const k = packKindFor(slots.product_name)
      return [ground, text,
        `Is exactly one Minuto coffee ${k} the main subject?`,
        `Does the ${k}'s printed label read clearly and match the real ${slots.product_name ?? 'product'} ${k}?`,
        `Is the ${k} sealed and upright, with no people, hands or other packaging in the image?`,
        ...(shot.id === 'bag_with_drink' ? [`Is there a finished coffee drink next to the ${k}?`, DRINK_STEAM_CHECK] : [])]
    }
    case 'bar_moment':
      // A recreated STILL scene: no hands, nothing pouring, no invented marks
      // (a test retouch printed a fake "Minuto" logo on the machine).
      return [photo, ground, text,
        'Is the espresso machine shown with every part attached (no floating or duplicated portafilters or steam wands)? (n/a if no machine is visible)',
        'Is the scene still: no hands or people, and nothing pouring or flowing?',
        'Is there at most one steam wand, attached to the machine, with no wand standing in a pitcher? (n/a if no steam wand is visible)',
        'Is the machine free of any logo or lettering that would not be on a real espresso machine (for example a café name painted on it)?',
        'Is the image free of readable customer names or order tickets?']
    case 'roastery':
      return [photo, ground, text,
        'Is there exactly one roaster, a full-size floor-standing drum roaster (not a small or tabletop machine)? (n/a if only a close-up of a part is shown)',
        'Are any beans shown roasted (brown), not green or pale?',
        'Is the background free of doors, signs, people and readable text other than the roaster\'s own maker plate?',
        'Is the scene still, with no beans in mid-air?']
    case 'brew_ritual':
      return [photo, ground, text,
        `Is ${resolveMoment(shot, slots.moment)} the main subject, shown whole?`,
        'Is the scene still: no hands, and nothing being poured from a kettle?',
        'Is the counter clean (no cables, plugs or clutter)?',
        // Real makers' marks are fine (AEROPRESS, Bialetti); the failure is a
        // logo copied onto a different product (Bialetti on a dripper).
        'If a brand name appears, is it the real maker\'s mark on that same product (e.g. AEROPRESS on an AeroPress, Bialetti on a moka pot), not a logo copied onto a different item? (n/a if none)']
    case 'finished_drink':
      return [photo, ground, text,
        `Does the drink look like a ${slots.drink ?? 'coffee drink'} in a single cup (close variants, e.g. a latte for a cappuccino, are fine)?`,
        'Is the image free of hands and coffee bags?']
    case 'beans_closeup':
      return [photo, ground, text,
        'Are the beans roasted medium brown (not green, not black and oily)?',
        'Is the image free of hands and coffee bags?']
  }
}

// ── Planner menu and router ──────────────────────────────────────────────────

// The shot menu for planner prompts. Planners write the caption FIRST, then
// pick the shot that shows what the caption talks about.
export function plannerShotMenu(): string {
  return ENABLED_SHOTS.map(s =>
    `- ${s.id}: ${s.use_for}. moments: ${s.moments.map(m => `"${m}"`).join(', ')}` +
    (s.needs_product ? '. needs product_name' : '') +
    (s.id === 'finished_drink' ? '. needs drink' : '')
  ).join('\n')
}

// Prompt for mapping a legacy free-form brief (and, when known, the post's
// caption) onto the menu. The answer is always a shot from the menu.
export function shotRouterPrompt(sceneBrief: string, caption?: string, productName?: string): string {
  return `You choose the photo for a Minuto specialty-coffee Instagram post. Pick the ONE shot from this menu that best shows what the post is about. Never invent a scene outside the menu.

MENU:
${plannerShotMenu()}

${caption ? `POST CAPTION (Hebrew, the post's real subject):\n${caption}\n\n` : ''}OLD SCENE IDEA (may be unrealistic; use only its subject):
${sceneBrief}
${productName ? `\nPRODUCT: ${productName}` : ''}

Rules: a bag shot only when a product is named. Hands, pours or machines → bar_moment. Roasting → roastery. Brewing equipment → brew_ritual. A drink with no action → finished_drink. Beans, origin, freshness, plants or farms → beans_closeup.
Reply as JSON {"shot_type": "<id>", "moment": "<one of that shot's moments>", "drink": "<only for finished_drink>", "why": "<short>"}.`
}

// Validate a router or planner answer into a usable shot + slots. Unknown or
// disabled shots fall back to the safest generic shot.
export function normalizeShotChoice(
  raw: Record<string, unknown> | null | undefined,
  productName?: string,
  productNames?: unknown,
): { shot: ShotDef; slots: ShotSlots } {
  let id = raw?.shot_type
  if (!isShotType(id) || !SHOTS[id].enabled) id = productName ? 'bag_hero' : 'finished_drink'
  let shot = SHOTS[id as ShotType]
  if (shot.needs_product && !productName) shot = SHOTS.finished_drink
  return {
    shot,
    slots: {
      product_name: shot.needs_product ? productName : undefined,
      product_names: shot.needs_product ? normalizeProductNames(productName, productNames) : undefined,
      moment: resolveMoment(shot, typeof raw?.moment === 'string' ? raw.moment : undefined),
      drink: shot.id === 'finished_drink'
        ? (typeof raw?.drink === 'string' && raw.drink.trim() ? raw.drink.trim() : 'cappuccino')
        : undefined,
    },
  }
}

// ── Planner picks (Phase 1b) ─────────────────────────────────────────────────
// Every planner that writes an Instagram visual (mission-worker, the organic
// strategist, strategist-executor, chat) writes the Hebrew caption FIRST, then
// picks a shot from the menu for it (owner, 2026-10-28). One wording for all
// of them so the rules can't drift apart.
//
// legacyScene: while SHOT_LIBRARY_ENABLED is off the legacy renderer still
// draws scene_brief, so planners keep writing one, describing the picked shot.
export function plannerShotInstructions(opts: { legacyScene?: boolean } = {}): string {
  const sceneRule = opts.legacyScene
    ? `scene_brief: 3-4 English sentences describing THAT shot (what the camera sees), for the current renderer: the same subject and moment as shot_type + shot_slots, never a different scene, and hands only for bar_moment.`
    : `scene_brief is optional: at most one sentence of context, never a new scene.`
  return `INSTAGRAM IMAGES: CAPTION FIRST, THEN A SHOT FROM THE MENU.
1. Write the Hebrew caption (caption_he) first. The caption decides what the post is about.
Choose a topic the menu below can show: if nothing on the menu shows what a caption talks about (for example a hand grinder, which has no shot yet), pick a different topic and write the caption for that.
2. Then pick the ONE shot below that shows what that caption talks about, and fill its slots. Never describe a new scene: the image pipeline can only make these shots.

SHOT MENU (shot_type: what it shows. moments):
${plannerShotMenu()}

An Instagram visual's brief (destination "ig_post") carries, in this order: caption_he (the same caption the post will publish), shot_type, shot_slots { moment (copy one of that shot's moments verbatim), product_name (exact Minuto product name, bag shots only), product_names (optional, bag shots only: 2-3 exact Minuto product names shown together, the first equal to product_name), drink (finished_drink only, e.g. "cappuccino") }. ${sceneRule}
- Bag shots (bag_hero, bag_with_drink) when the post features a Minuto coffee. They use real photos of the bag. A bag shot may show 2-3 coffees together when the caption has one clear theme that ties them (our Ethiopian coffees, light vs dark roast, a gift trio for the holidays): list them in product_names and write the caption about that theme.
- A bag shot can only show a coffee we have a studio photo of: ${packshotCoffeeList()}. Any other coffee gets no bag shot. "(jar)" coffees are special editions sold in a glass jar: their caption never calls the packaging a bag (שקית).
- Lifestyle bag moments (at home, on a picnic, a balcony, camping, outdoors) are real-photographer lifestyle photos of the bag out in the world.
- Image mix (owner, 2026-11-18): about 80% of Instagram images are lifestyle (a lifestyle bag moment, or finished_drink / brew_ritual with a scene_brief that starts "LIFESTYLE:" and names the place) and the rest are Minuto's own bar or roastery (bar_moment, roastery) from its real photos.
- Hands, pours and the espresso machine come only from real photos: pick bar_moment (or roastery for roasting). brew_ritual, finished_drink and beans_closeup are still scenes with no hands and nothing pouring.
- Carousels (a slides[] array) keep their per-slide scene_brief for now.`
}

// One plain English line for a picked shot. Used as scene_brief when the
// planner left it empty: the legacy renderer (flag off) and the story-lock /
// no-repeat guards read scene_brief. Never mentions a bag for a non-bag shot,
// so a legacy no_bag render can't be told to draw one.
export function shotSceneSummary(shot: ShotDef, slots: ShotSlots): string {
  const moment = resolveMoment(shot, slots.moment)
  const what = shot.needs_product
    ? (shotProducts(slots).length > 1
      ? `the Minuto ${shotProducts(slots).join(' + ')} coffee ${packNounPlural(shotProducts(slots).map(packKindFor))} together, ${moment}`
      : `the Minuto ${slots.product_name ?? ''} coffee ${packKindFor(slots.product_name)}, ${moment.replace(/\bbag\b/g, packKindFor(slots.product_name))}`).replace(/\s+/g, ' ')
    : shot.id === 'finished_drink'
      ? `a ${slots.drink ?? 'cappuccino'} in a Minuto cup, ${moment}, still life`
      : moment
  // Label + moment only: use_for is the same text for every pick of a shot,
  // and the no-repeat guard would read it as the same scene every day.
  return `${shot.label}: ${what}.`
}

// A planner that names a shot, or asks for a story, is writing an IG visual
// even when it forgets destination. Without this the brief skips
// applyPlannedShot, so no render_mode is set, and seo-worker-visual defaults it
// to bag_hero and fails it for having no product (2026-10-31: 13 tasks in a day).
// An explicit destination always wins.
export function withIgDestination(raw: Record<string, unknown>): Record<string, unknown> {
  const dest = typeof raw.destination === 'string' ? raw.destination.trim() : ''
  if (dest) return raw
  const namesShot = typeof raw.shot_type === 'string' && raw.shot_type.trim() !== ''
  const isStory   = String(raw.aspect ?? '').trim().toLowerCase() === 'story'
  return namesShot || isStory ? { ...raw, destination: 'ig_post' } : raw
}

// Validate a planner's shot pick on an IG visual brief and make the brief
// consistent with it. Returns a copy; never throws.
//   • caption: the post's caption, copied onto the brief when it has none
//     (caption first: the visual carries the caption it was picked for).
//   • A brief with no shot_type is returned as is (legacy free-form brief).
//   • An unknown shot, or a bag shot with no product, falls back the same way
//     normalizeShotChoice does; `note` says what changed.
//   • render_mode / product_name follow the shot, and scene_brief is filled
//     from the shot when empty, so the legacy pipeline still renders it.
//   • enabled=false (SHOT_LIBRARY_ENABLED off): the pick is kept as
//     planned_shot and shot_type/shot_slots are removed, because
//     seo-worker-visual renders ANY brief that names a shot_type through the
//     library. Planners deploy on merge; the library only goes live when the
//     owner sets the flag.
export function applyPlannedShot(
  raw: Record<string, unknown>,
  opts: { enabled: boolean; caption?: string },
): { brief: Record<string, unknown>; picked: boolean; note?: string } {
  const b: Record<string, unknown> = { ...raw }
  const caption = (opts.caption ?? '').trim()
  if (caption && !(typeof b.caption_he === 'string' && b.caption_he.trim())) b.caption_he = caption
  const asked = typeof b.shot_type === 'string' ? b.shot_type.trim() : ''
  if (!asked) {
    delete b.shot_type
    delete b.shot_slots
    return { brief: b, picked: false }
  }
  const rawSlots = (b.shot_slots && typeof b.shot_slots === 'object' && !Array.isArray(b.shot_slots))
    ? b.shot_slots as Record<string, unknown> : {}
  const str = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined
  const productList = Array.isArray(rawSlots.product_names) ? rawSlots.product_names.map(String).filter(n => n.trim()) : []
  const product = str(rawSlots.product_name) ?? str(b.product_name) ?? (productList[0]?.trim() || undefined)
  const moment  = str(rawSlots.moment) ?? str(b.moment)
  const drink   = str(rawSlots.drink) ?? str(b.drink)
  const { shot, slots } = normalizeShotChoice({ shot_type: asked, moment, drink }, product, productList)

  let note: string | undefined
  if (shot.id !== asked) {
    note = isShotType(asked) && SHOTS[asked].needs_product && !product
      ? `shot "${asked}" needs shot_slots.product_name; used "${shot.id}" instead`
      : `shot_type "${asked}" is not on the menu; used "${shot.id}" instead`
  } else if (moment && slots.moment?.toLowerCase() !== moment.toLowerCase()) {
    note = `moment "${moment}" is not one of ${shot.id}'s moments; used "${slots.moment}"`
  }

  const cleanSlots: ShotSlots = {}
  if (slots.product_name) cleanSlots.product_name = slots.product_name
  if (slots.product_names) cleanSlots.product_names = slots.product_names
  if (slots.moment)       cleanSlots.moment = slots.moment
  if (slots.drink)        cleanSlots.drink = slots.drink

  b.render_mode = shot.needs_product ? 'bag_hero' : 'no_bag'
  if (shot.needs_product) b.product_name = slots.product_name
  if (!str(b.scene_brief)) b.scene_brief = shotSceneSummary(shot, cleanSlots)
  delete b.moment
  delete b.drink
  if (opts.enabled) {
    b.shot_type  = shot.id
    b.shot_slots = cleanSlots
  } else {
    delete b.shot_type
    delete b.shot_slots
    b.planned_shot = { shot_type: shot.id, shot_slots: cleanSlots }
  }
  return { brief: b, picked: true, note }
}


// ── Weekly image mix (owner, 2026-11-18) ─────────────────────────────────────
// "80% will be lifestyle and the rest with our real images". Lifestyle: the
// real-photographer photos of coffee out in the world (Minuto bags at home or
// in nature, or a cup or brewer there when every coffee was featured
// recently). Real images: scenes of Minuto's own bar and roastery, made from
// its photos. Every 5th image is a real one; the other four are lifestyle.
export const REAL_PLACE_SHARE = 0.2
export type ImageKind = 'lifestyle' | 'real_place' | 'other'

export const LIFESTYLE_BAG_MOMENTS: ReadonlySet<string> = new Set([
  'the bag on a breakfast table at home', 'the bag on a picnic in nature', 'the bag on a balcony at sunrise',
  'the bag on a camping trip', 'the bag and a cup outdoors',
])

/** A scene_brief that asks the art director for a lifestyle image without a bag. */
export const isLifestyleHint = (sceneBrief: unknown): boolean => /^\s*lifestyle\s*:/i.test(String(sceneBrief ?? ''))

/** Shots set in Minuto's own place, made from its real photos. */
export const REAL_PLACE_SHOTS: ReadonlySet<string> = new Set(['bar_moment', 'roastery'])

/** A brief that names a bar/roastery shot AND asks for a lifestyle image.
 *  The caption is written for the shot ("good morning from Minuto's bar"), so
 *  forcing lifestyle on it ships a street table under a bar caption
 *  (visual cbfb53e2, 2026-11-23). */
export function lifestyleShotConflict(brief: { shot_type?: unknown; scene_brief?: unknown } | null): boolean {
  return typeof brief?.shot_type === 'string' && REAL_PLACE_SHOTS.has(brief.shot_type) && isLifestyleHint(brief?.scene_brief)
}

/** What kind of image an IG visual is. The art director's chosen space wins
 *  when it rendered the image; otherwise the planned shot decides. */
export function classifyIgImage(
  brief: { shot_type?: unknown; shot_slots?: { moment?: unknown } | null; scene_brief?: unknown } | null,
  adSpace?: unknown,
): ImageKind {
  const space = typeof adSpace === 'string' ? adSpace : ''
  if (space === 'lifestyle') return 'lifestyle'
  if (space === 'bar' || space === 'roastery' || space === 'craft') return 'real_place'
  if (space) return 'other'
  const shot = typeof brief?.shot_type === 'string' ? brief.shot_type : ''
  const moment = typeof brief?.shot_slots?.moment === 'string' ? brief.shot_slots.moment.trim().toLowerCase() : ''
  if ((shot === 'bag_hero' || shot === 'bag_with_drink') && LIFESTYLE_BAG_MOMENTS.has(moment)) return 'lifestyle'
  if (shot === 'bar_moment' || shot === 'roastery') return 'real_place'
  if (shot && isLifestyleHint(brief?.scene_brief)) return 'lifestyle'
  return 'other'
}

export interface WeekMixCounts { lifestyle: number; real_place: number; other: number }

const mixTotal = (c: WeekMixCounts) => c.lifestyle + c.real_place + c.other

/** The kind the next IG image should be: every 5th image of the week is a
 *  real one (images 5, 10, ...), the rest lifestyle. */
export function nextImageKind(c: WeekMixCounts): ImageKind {
  return c.real_place < Math.floor((mixTotal(c) + 1) * REAL_PLACE_SHARE) ? 'real_place' : 'lifestyle'
}

/** Why an image of this kind may not be queued now, or null when it may. */
export function mixRefusal(c: WeekMixCounts, kind: ImageKind): string | null {
  if (kind === 'other') return 'the owner wants about 80% lifestyle images and the rest from Minuto\'s real bar and roastery photos; make this a lifestyle image (a bag shot with a lifestyle moment, or a "LIFESTYLE:" scene) or a bar_moment / roastery image'
  if (kind === 'real_place' && c.real_place + 1 > Math.ceil((mixTotal(c) + 1) * REAL_PLACE_SHARE)) {
    return `this week already has ${c.real_place} images of Minuto's bar or roastery out of ${mixTotal(c)}, more than the owner's 20%; make this a lifestyle image`
  }
  return null
}

/** The weekly-mix block for planner prompts. */
export function weeklyMixInstructions(c: WeekMixCounts): string {
  const next = nextImageKind(c)
  const what: Record<'lifestyle' | 'real_place', string> = {
    lifestyle: 'a LIFESTYLE image: a bag shot (bag_hero or bag_with_drink) with one of the lifestyle moments (breakfast table at home, picnic in nature, balcony at sunrise, camping trip, a cup outdoors), 1 bag or 2-3 around one theme. If every coffee was featured recently, pick finished_drink or brew_ritual and start scene_brief with "LIFESTYLE:" and the place (a home table, a picnic, a balcony, a hike), so it is set out in the world without a bag.',
    real_place: "an image of Minuto's own place, made from its real photos: bar_moment (the bar and the Strada X) or roastery.",
  }
  return `=== WEEKLY IMAGE MIX (owner, 2026-11-18) ===\n` +
    `About 80% of Instagram images are lifestyle (real-photographer photos of Minuto coffee at home or out in nature, mostly with the real bags) and the rest are Minuto's own bar or roastery from its real photos: every 5th image is a real one. Other kinds (a bag on the counter, a still life, beans) are not made.\n` +
    `This week so far: ${c.lifestyle} lifestyle, ${c.real_place} Minuto's bar/roastery${c.other ? `, ${c.other} other` : ''}.\n` +
    `NEXT IG IMAGE: ${what[next as 'lifestyle' | 'real_place']}\n\n`
}
