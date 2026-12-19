#!/usr/bin/env python3
"""AI lifestyle Reels, phase A: manual, artifact-only (owner approval 2026-12-04).

Two stages, each a run of .github/workflows/lifestyle-reel.yml:

  people   For every shot with "replace_person": true, swap the real person in the
           owner's photo for a FICTIONAL one (owner rule: never animate a customer's
           face), QA the still, and save it. The owner looks at the stills and only
           then starts stage 2 with this run's id.
  animate  Animate the "animate" shots with Gemini Omni (the real photo, or the
           approved fictional still, is the first frame), QA every clip, and write
           the Remotion props for video/src/LifestyleReel.jsx.

Nothing here writes to Supabase or publishes anything: it only READS photos and
packshots from the `marketing` bucket. Output is a folder the workflow attaches
as an artifact.

QA policy (owner, 2026-12-04): steam, text, foreign brands and bags are HARD rules:
a clip that breaks one is regenerated once, then dropped. Anatomy, morphing,
physics and realism are SOFT: reported as warnings for the owner to judge.

Brand rules: no steam on any drink (PR #604); no AI-drawn bags (a bag only ever
comes from a real PACKSHOTS file, overlaid in Remotion); no other brands' logos.

Usage:
  lifestyle.py people  --spec spec.json --out DIR
  lifestyle.py animate --spec spec.json --out DIR [--people DIR]
  lifestyle.py check   --spec spec.json            (validate only, no API calls)
Env: GEMINI_API_KEY (sent in a header, never printed); SUPABASE_URL and
SUPABASE_SERVICE_ROLE_KEY to read from Storage.
"""
from __future__ import annotations

import argparse, base64, hashlib, json, os, re, shutil, sys, time, urllib.error, urllib.parse, urllib.request

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
SHOT_LIBRARY = os.path.join(REPO, 'supabase', 'functions', '_shared', 'shot_library.ts')

GEMINI = 'https://generativelanguage.googleapis.com/v1beta'
IMAGE_MODEL = 'gemini-3-pro-image'       # same model visual-test uses for real-photo edits
VIDEO_MODEL = 'gemini-omni-1.2-flash'    # Veo is shut down on the Gemini API (2026-10-22)
QA_MODEL = 'gemini-3.1-pro-preview'
BUCKET = 'marketing'

MAX_SHOTS = 6
MAX_ANIMATED = 4
SECONDS = (3, 6)          # per animated shot; Omni allows 3-15s, short clips morph less
ATTEMPTS = 2              # per animated shot: one retry after a HARD failure
USD_PER_VIDEO_SECOND = 0.07  # 720p, 5,792 output tokens/s at $12/1M (pricing page, 2026-12-04)

HARD = ('steam', 'text', 'brands', 'bags')

# Brands of the equipment Minuto works with. They may appear in a clip (owner, 2026-12-18:
# "all equipment we work with that is branded may show its brand name; other brands'
# names may not"). This is an explicit list so it can be reviewed: the brands in the image
# library index (_shared/photo_index.ts). Add a brand here when new equipment joins.
# Only the REAL equipment or its real label from the photo is exempt: a garbled, moved or
# newly painted label still fails "text", and any other company's brand still fails
# "brands". This does not apply to generated images: seo-agent/prompts/visual.ts and
# _shared/art_director.ts keep their own lettering rules, because there the model
# draws the label itself.
OWN_BRANDS = (
    'Coffee-Tech Engineering / COFFEE-TECH (Minuto\'s drum roaster)',
    'La Marzocco / Strada (Minuto\'s espresso machine)',
    'Chemex (brewer)',
    'Hario / V60 (dripper, server, kettle)',
    'Bialetti (moka pot)',
    'AeroPress (brewer)',
)
OWN_BRANDS_NOTE = ('EXCEPTION: the following are brands of equipment Minuto works with. They are allowed '
                   '(ok=true for brands) when it is the real equipment, or its real label, already in the first '
                   'frame / original photo: ' + '; '.join(OWN_BRANDS) + '. Any other company\'s brand still fails.')
SOFT = ('anatomy', 'objects', 'physics', 'realism')

DEFAULT_PERSON = ('a FICTIONAL adult in their early 30s with a clearly different face, hair and build '
                  'from the original person, wearing a plain short-sleeve shirt with NO print, NO text and NO logo')

STILL_RULES = ('Keep everything else exactly as in the photo: the same cafe, counters, furniture, lamps, plants, '
               'street, light, colours, lens and composition. Do NOT add lamps, objects or people that are not in '
               'the original. The new person must look like a completely different individual from the original '
               'person (different face, hair, build and clothes) and must not resemble any real or famous person. '
               'Photorealistic, natural skin, correct hands with five fingers. No steam rising from any drink. '
               'Do not add any text, letters, signs or logos. Do not add any coffee bag or packaging. '
               'Output a vertical 9:16 photo.')

CLIP_RULES = ('Photorealistic, natural and subtle. Keep any person\'s face, hands and clothes consistent in every '
              'frame. Absolutely no steam or vapour rising from any drink. Do not add any text, letters, signs or '
              'logos. Do not add any new objects or people. Calm ambient cafe sound and soft street noise, no '
              'music, no speech.')

CLIP_QA_PROMPT = """You are a strict visual QA reviewer for Minuto, a specialty coffee roastery in Rehovot, Israel.
Watch this AI-generated vertical video frame by frame and check each rule. Be strict.
- steam: any steam, vapour or smoke rising from a drink (fail if any, even faint).
- text: NEW or GARBLED text, letters, numbers, signs or logos that appear or morph during the clip. Text that was already in the first frame and stays stable or blurred is fine.
- brands: any recognisable logo or brand name of a company. {own_brands}
- bags: a coffee bag, pouch or coffee packaging that is NEW (not in the first frame), that becomes the main subject or comes into sharp focus, or that changes shape. EXCEPTION (owner, 2026-12-19): real bags that are already standing in the BACKGROUND of the first frame (e.g. on a shelf) are allowed (ok=true for bags); a garbled label on them still fails "text".
- anatomy: faces, hands or fingers that deform, melt, flicker or change identity.
- objects: objects that appear, vanish, duplicate or morph (cups, latte art, furniture, lamps, cars, bicycles).
- physics: unnatural motion (sliding, warping background, liquids behaving wrongly).
- realism: would a viewer notice it is AI on a phone at normal speed?
Reply ONLY with JSON: {"checks":{"steam":{"ok":true,"note":""},"text":{...},"brands":{...},"bags":{...},"anatomy":{...},"objects":{...},"physics":{...},"realism":{...}},"summary":""}"""

STILL_QA_PROMPT = """You are a strict QA reviewer for Minuto, a specialty coffee roastery in Rehovot, Israel.
Image 1 is the ORIGINAL photo. Image 2 is an AI edit that must replace the person in it with a FICTIONAL person.
- identity: could the person in image 2 be mistaken for the person in image 1 (same face, hair, beard, build or clothes)? ok=true only if clearly a different individual.
- steam: any steam or vapour rising from a drink in image 2.
- text: any NEW or garbled text, letters, signs or logos in image 2 that were not in image 1.
- brands: any recognisable logo or brand name of a company in image 2. {own_brands}
- bags: any coffee bag, pouch or packaging added in image 2.
- anatomy: deformed hands, fingers or face in image 2.
- objects: objects added, removed or changed versus image 1 (other than the person).
Reply ONLY with JSON: {"checks":{"identity":{"ok":true,"note":""},"steam":{...},"text":{...},"brands":{...},"bags":{...},"anatomy":{...},"objects":{...}},"summary":""}"""
CLIP_QA_PROMPT = CLIP_QA_PROMPT.replace('{own_brands}', OWN_BRANDS_NOTE)
STILL_QA_PROMPT = STILL_QA_PROMPT.replace('{own_brands}', OWN_BRANDS_NOTE)
STILL_HARD = ('identity', 'steam', 'text', 'brands', 'bags')


class SpecError(ValueError):
    pass


# ── Spec ──────────────────────────────────────────────────────────────────────

def packshot_files(path: str = SHOT_LIBRARY) -> set[str]:
    """The real studio packshots (PACKSHOTS in _shared/shot_library.ts): the only bags allowed."""
    src = open(path, encoding='utf-8').read()
    block = src[src.index('export const PACKSHOTS'):]
    block = block[:block.index('\n]')]
    return set(re.findall(r"file:\s*'([^']+)'", block))


def photo_exclude(path: str = SHOT_LIBRARY) -> set[str]:
    """PHOTO_EXCLUDE in _shared/shot_library.ts: library photos (<folder>/<file>) never to be used.
    Reads the literal entries and expands the `...[slugs].map(slug => `...${slug}...`)` spread."""
    src = open(path, encoding='utf-8').read()
    block = src[src.index('export const PHOTO_EXCLUDE'):]
    block = block[:block.index('\n])')]
    out = set(re.findall(r"^\s*'([\w\-]+/[\w\-.]+)'", block, re.M))
    for slugs, tmpl in re.findall(r"\.\.\.\[(.*?)\]\s*\.map\(\s*slug\s*=>\s*`([^`]+)`\s*\)", block, re.S):
        for slug in re.findall(r"'([^']+)'", slugs):
            out.add(tmpl.replace('${slug}', slug))
    return out


# Image library (marketing/upload_images/<folder>/, prepared crops in
# upload_images_ready/<ratio>/<folder>/). Owner rules from _shared/shot_library.ts:
# the library's bar, roaster and equipment photos (machine/, roaster/, hands/,
# pitchers/, brewing/, cups/, beans/) are never published as photographed
# (2026-11-04), so they may only be animated. This fails CLOSED: a library photo may
# be shown as photographed only from a folder listed in LIBRARY_STILL_OK, so a folder
# added later is animate-only until someone decides otherwise. A real bag photo is
# only ever shown as photographed, since animating it would make the model redraw
# the bag and its label.
LIBRARY_RE = re.compile(r'^upload_images(?:_ready/(?:9x16|4x5|1x1))?/([^/]+)/([^/]+)$')
LIBRARY_STILL_OK = {'bag_scenes', 'lifestyle'}   # lifestyle/: the owner's own photos for this tool
LIBRARY_STILL_ONLY = {'bag_scenes'}
LIBRARY_REFUSED = {'coffee_bags'}   # packshots: use "bag", which overlays the real packshot


def library_rule(photo: str, mode: str, replace: bool, excluded: set[str]) -> str | None:
    """Why a library photo can't be used this way, or None if it can."""
    m = LIBRARY_RE.match(photo)
    if not m:
        return None
    folder, file = m.groups()
    if f'{folder}/{file}' in excluded:
        return f'{folder}/{file} is in PHOTO_EXCLUDE (owner: never use this photo)'
    if folder in LIBRARY_REFUSED:
        return 'packshots are not shots: set "bag" and the real packshot is overlaid on the end card'
    if mode == 'still' and folder not in LIBRARY_STILL_OK:
        return (f'{folder}/ photos are never published as photographed (owner rule): use mode "animate" '
                f'(stills only from {", ".join(sorted(LIBRARY_STILL_OK))}/)')
    if folder in LIBRARY_STILL_ONLY and (mode != 'still' or replace):
        return 'a real bag photo is only shown as photographed: use mode "still" without replace_person (animating it redraws the bag)'
    return None


def _text(v, field: str, limit: int) -> str:
    if v is None:
        return ''
    if not isinstance(v, str):
        raise SpecError(f'{field} must be a string')
    v = v.strip()
    if len(v) > limit:
        raise SpecError(f'{field} is longer than {limit} characters')
    return v


def validate(spec: dict, packshots: set[str] | None = None, excluded: set[str] | None = None) -> dict:
    """Normalise and check a spec; raises SpecError with a message the owner can act on."""
    excluded = photo_exclude() if excluded is None else excluded
    if not isinstance(spec, dict):
        raise SpecError('spec must be a JSON object')
    shots = spec.get('shots')
    if not isinstance(shots, list) or not shots:
        raise SpecError('spec.shots must be a non-empty list')
    if len(shots) > MAX_SHOTS:
        raise SpecError(f'at most {MAX_SHOTS} shots')
    out_shots = []
    for i, s in enumerate(shots, 1):
        if not isinstance(s, dict):
            raise SpecError(f'shot {i} must be an object')
        photo = _text(s.get('photo'), f'shot {i}.photo', 300)
        if not photo or photo.startswith('/') or '..' in photo.split('/') or not re.fullmatch(r'[\w\-./ ]+\.(jpe?g|png|webp)', photo, re.I):
            raise SpecError(f'shot {i}.photo must be a .jpg/.png/.webp path inside the "{BUCKET}" bucket, e.g. upload_images/lifestyle/bar.jpg')
        mode = s.get('mode', 'animate')
        if mode not in ('animate', 'still'):
            raise SpecError(f'shot {i}.mode must be "animate" or "still"')
        seconds = s.get('seconds', 4)
        if not isinstance(seconds, int) or isinstance(seconds, bool) or not SECONDS[0] <= seconds <= SECONDS[1]:
            raise SpecError(f'shot {i}.seconds must be a whole number from {SECONDS[0]} to {SECONDS[1]}')
        replace = s.get('replace_person', False)
        if not isinstance(replace, bool):
            raise SpecError(f'shot {i}.replace_person must be true or false')
        focus = s.get('focus', [0.5, 0.5])
        if not (isinstance(focus, list) and len(focus) == 2 and all(isinstance(f, (int, float)) and 0 <= f <= 1 for f in focus)):
            raise SpecError(f'shot {i}.focus must be [x, y] between 0 and 1')
        shot = {
            'photo': photo, 'mode': mode, 'seconds': seconds, 'replace_person': replace,
            'person': _text(s.get('person'), f'shot {i}.person', 400) or DEFAULT_PERSON,
            'motion': _text(s.get('motion'), f'shot {i}.motion', 800),
            'caption': _text(s.get('caption'), f'shot {i}.caption', 40),
            'sub': _text(s.get('sub'), f'shot {i}.sub', 60),
            'focus': [float(focus[0]), float(focus[1])],
        }
        why = library_rule(photo, mode, replace, excluded)
        if why:
            raise SpecError(f'shot {i} ({photo}): {why}')
        if mode == 'animate' and not shot['motion']:
            raise SpecError(f'shot {i}.motion is required for an animated shot (describe a small, calm movement)')
        shot['key'] = shot_key(shot)
        out_shots.append(shot)
    if sum(1 for s in out_shots if s['mode'] == 'animate') > MAX_ANIMATED:
        raise SpecError(f'at most {MAX_ANIMATED} animated shots')
    bag = _text(spec.get('bag'), 'bag', 80)
    if bag:
        allowed = packshots if packshots is not None else packshot_files()
        if bag not in allowed:
            raise SpecError(f'bag must be one of the real PACKSHOTS files: {", ".join(sorted(allowed))}')
    end = spec.get('end') or {}
    if not isinstance(end, dict):
        raise SpecError('spec.end must be an object')
    fmt = spec.get('format', 'reel')
    if fmt not in ('reel', 'story'):
        raise SpecError('format must be "reel" or "story"')
    return {
        'format': fmt, 'shots': out_shots, 'bag': bag,
        'end': {'title': _text(end.get('title'), 'end.title', 40), 'sub': _text(end.get('sub'), 'end.sub', 60)},
    }


def shot_key(shot: dict) -> str:
    """Stable id of a person replacement: the same photo + person always maps to the same still."""
    return hashlib.sha1(f"{shot['photo']}|{shot['person']}".encode()).hexdigest()[:10]


def estimate_usd(spec: dict) -> float:
    secs = sum(s['seconds'] for s in spec['shots'] if s['mode'] == 'animate')
    return round(secs * USD_PER_VIDEO_SECOND * ATTEMPTS, 2)


# ── QA policy ─────────────────────────────────────────────────────────────────

def judge(checks: dict, hard: tuple[str, ...] = HARD, soft: tuple[str, ...] = SOFT) -> dict:
    """Apply the owner's policy to a QA reply. A missing or malformed hard check counts as a failure."""
    def failed(name):
        c = checks.get(name) if isinstance(checks, dict) else None
        return not (isinstance(c, dict) and c.get('ok') is True)

    def note(name):
        c = checks.get(name) if isinstance(checks, dict) else None
        return (c.get('note') if isinstance(c, dict) else '') or 'missing from QA reply'

    hard_fails = [f'{n}: {note(n)}' for n in hard if failed(n)]
    warnings = [f'{n}: {note(n)}' for n in soft if failed(n)]
    return {'ok': not hard_fails, 'hard_fails': hard_fails, 'warnings': warnings}


# ── HTTP ──────────────────────────────────────────────────────────────────────

def _post(url: str, body: dict, timeout: int = 300) -> dict:
    key = os.environ.get('GEMINI_API_KEY')
    if not key:
        sys.exit('GEMINI_API_KEY is not set')
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method='POST',
                                 headers={'Content-Type': 'application/json', 'x-goog-api-key': key})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            detail = e.read()[:400].decode(errors='replace')
            if e.code in (429, 500, 503) and attempt < 2:
                time.sleep(10 * (attempt + 1)); continue
            raise RuntimeError(f'HTTP {e.code} from {url.split("?")[0]}: {detail}') from None
    raise RuntimeError('unreachable')


def fetch_storage(path: str) -> bytes:
    base, key = os.environ.get('SUPABASE_URL'), os.environ.get('SUPABASE_SERVICE_ROLE_KEY')
    if not base or not key:
        sys.exit('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed to read photos from Storage')
    url = f"{base}/storage/v1/object/{BUCKET}/{urllib.parse.quote(path)}"
    req = urllib.request.Request(url, headers={'Authorization': f'Bearer {key}', 'apikey': key})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f'could not read {BUCKET}/{path} from Storage (HTTP {e.code})') from None


def mime_of(name: str) -> str:
    n = name.lower()
    return 'image/png' if n.endswith('.png') else 'image/webp' if n.endswith('.webp') else 'image/jpeg'


def _qa_json(resp: dict) -> dict:
    parts = resp.get('candidates', [{}])[0].get('content', {}).get('parts', [])
    text = ''.join(p.get('text', '') for p in parts if not p.get('thought'))
    try:
        return json.loads(text).get('checks', {})
    except (json.JSONDecodeError, AttributeError):
        return {}


def find_video(o):
    if isinstance(o, dict):
        if (o.get('type') == 'video' or str(o.get('mime_type', '')).startswith('video/')) and o.get('data'):
            return o
        o = list(o.values())
    if isinstance(o, list):
        for v in o:
            r = find_video(v)
            if r:
                return r
    return None


# ── Model calls ───────────────────────────────────────────────────────────────

def edit_person(photo: bytes, mime: str, shot: dict) -> bytes:
    prompt = (f"Edit this photo: replace the person in it with {shot['person']}. Keep the same pose, position, "
              f"focus and depth of field as the original person. {STILL_RULES}")
    body = {'contents': [{'parts': [{'inline_data': {'mime_type': mime, 'data': base64.b64encode(photo).decode()}},
                                    {'text': prompt}]}],
            'generationConfig': {'responseModalities': ['IMAGE', 'TEXT'], 'imageConfig': {'aspectRatio': '9:16'}}}
    resp = _post(f'{GEMINI}/models/{IMAGE_MODEL}:generateContent', body, timeout=180)
    for c in resp.get('candidates', []):
        for p in c.get('content', {}).get('parts', []):
            d = p.get('inlineData') or p.get('inline_data')
            if d:
                return base64.b64decode(d['data'])
    raise RuntimeError(f'{IMAGE_MODEL} returned no image (finish: {[c.get("finishReason") for c in resp.get("candidates", [])]})')


def qa_still(original: bytes, omime: str, edited: bytes) -> dict:
    body = {'contents': [{'parts': [
        {'inline_data': {'mime_type': omime, 'data': base64.b64encode(original).decode()}},
        {'inline_data': {'mime_type': 'image/png', 'data': base64.b64encode(edited).decode()}},
        {'text': STILL_QA_PROMPT}]}],
        'generationConfig': {'responseMimeType': 'application/json', 'temperature': 0}}
    return _qa_json(_post(f'{GEMINI}/models/{QA_MODEL}:generateContent', body))


def animate_clip(frame: bytes, mime: str, shot: dict) -> bytes:
    body = {'model': VIDEO_MODEL,
            'input': [{'type': 'image', 'data': base64.b64encode(frame).decode(), 'mime_type': mime},
                      {'type': 'text', 'text': f"{shot['motion']} {CLIP_RULES}"}],
            'response_format': {'type': 'video', 'aspect_ratio': '9:16', 'duration': f"{shot['seconds']}s",
                                'resolution': '720p'}}
    resp = _post(f'{GEMINI}/interactions', body, timeout=600)
    v = find_video(resp)
    if not v:
        raise RuntimeError(f"{VIDEO_MODEL} returned no inline video (status {resp.get('status')})")
    return base64.b64decode(v['data'])


def qa_clip(mp4: bytes) -> dict:
    body = {'contents': [{'parts': [{'inline_data': {'mime_type': 'video/mp4', 'data': base64.b64encode(mp4).decode()}},
                                    {'text': CLIP_QA_PROMPT}]}],
            'generationConfig': {'responseMimeType': 'application/json', 'temperature': 0}}
    return _qa_json(_post(f'{GEMINI}/models/{QA_MODEL}:generateContent', body))


# ── Stages ────────────────────────────────────────────────────────────────────

def stage_people(spec: dict, out: str) -> int:
    os.makedirs(out, exist_ok=True)
    json.dump(spec, open(os.path.join(out, 'spec.json'), 'w'), ensure_ascii=False, indent=1)
    todo = [s for s in spec['shots'] if s['replace_person']]
    report, results = ['# Fictional people: owner review', ''], {}
    if not todo:
        report.append('No shot has "replace_person": true. Run the animate stage directly.')
    for s in todo:
        original = fetch_storage(s['photo'])
        verdict = None
        for attempt in range(1, ATTEMPTS + 1):
            still = edit_person(original, mime_of(s['photo']), s)
            verdict = judge(qa_still(original, mime_of(s['photo']), still), STILL_HARD, ('anatomy', 'objects'))
            print(f"{s['photo']} attempt {attempt}: {'OK' if verdict['ok'] else 'HARD FAIL'} {verdict}", flush=True)
            if verdict['ok']:
                break
        name = f"{s['key']}.png"
        open(os.path.join(out, name), 'wb').write(still)
        results[s['key']] = {'photo': s['photo'], 'file': name, 'attempts': attempt, **verdict}
        report += [f"## {s['photo']} → `{name}`", f"- QA: {'PASS' if verdict['ok'] else 'FAIL (do not approve)'}"]
        report += [f'- ❌ {h}' for h in verdict['hard_fails']] + [f'- ⚠️ {w}' for w in verdict['warnings']] + ['']
    json.dump(results, open(os.path.join(out, 'people.json'), 'w'), ensure_ascii=False, indent=1)
    report += ['Approve only if no person looks like the original. To continue, run the workflow again with',
               'stage=animate, the same spec, and people_run=<this run id>.']
    open(os.path.join(out, 'report.md'), 'w').write('\n'.join(report) + '\n')
    return 0 if all(r['ok'] for r in results.values()) else 1


def stage_animate(spec: dict, out: str, people: str | None, public: str) -> int:
    os.makedirs(out, exist_ok=True)
    os.makedirs(public, exist_ok=True)
    approved = {}
    if any(s['replace_person'] for s in spec['shots']):
        if not people or not os.path.exists(os.path.join(people, 'people.json')):
            raise SpecError('this spec replaces people: run stage=people first and pass its run id as people_run')
        approved = json.load(open(os.path.join(people, 'people.json')))
    report = ['# Lifestyle reel: QA report', '', f'Estimated cost ceiling: ${estimate_usd(spec)}', '']
    segments, qa_log = [], []
    for i, s in enumerate(spec['shots'], 1):
        if s['replace_person']:
            entry = approved.get(s['key'])
            if not entry or not entry.get('ok'):
                raise SpecError(f"shot {i} ({s['photo']}): no approved fictional still in people_run "
                                '(the spec changed since stage people, or its QA failed)')
            frame, mime = open(os.path.join(people, entry['file']), 'rb').read(), 'image/png'
        else:
            frame, mime = fetch_storage(s['photo']), mime_of(s['photo'])
        seg = {'caption': s['caption'], 'sub': s['sub'], 'seconds': s['seconds'], 'focus': s['focus']}
        if s['mode'] == 'still':
            name = f"shot{i}.{ {'image/png': 'png', 'image/webp': 'webp'}.get(mime, 'jpg') }"
            open(os.path.join(public, name), 'wb').write(frame)
            segments.append({**seg, 'kind': 'photo', 'src': f'lifestyle/{name}'})
            report += [f"## Shot {i}: {s['photo']} (real photo, no AI motion)", '']
            continue
        kept = None
        for attempt in range(1, ATTEMPTS + 1):
            clip = animate_clip(frame, mime, s)
            name = f'shot{i}_try{attempt}.mp4'
            open(os.path.join(out, name), 'wb').write(clip)
            verdict = judge(qa_clip(clip))
            qa_log.append({'shot': i, 'attempt': attempt, 'file': name, **verdict})
            print(f"shot {i} attempt {attempt}: {'OK' if verdict['ok'] else 'HARD FAIL'} {verdict}", flush=True)
            if verdict['ok']:
                kept = (name, verdict); break
        report.append(f"## Shot {i}: {s['photo']}")
        if not kept:
            report += [f'- ❌ dropped after {ATTEMPTS} attempts (hard rule broken)',
                       *[f'  - {h}' for q in qa_log if q['shot'] == i for h in q['hard_fails']], '']
            continue
        name, verdict = kept
        shutil.copy(os.path.join(out, name), os.path.join(public, f'shot{i}.mp4'))
        segments.append({**seg, 'kind': 'video', 'src': f'lifestyle/shot{i}.mp4'})
        report += [f'- ✅ hard rules pass ({name})', *[f'- ⚠️ {w}' for w in verdict['warnings']], '']
    json.dump(qa_log, open(os.path.join(out, 'qa.json'), 'w'), ensure_ascii=False, indent=1)
    if not any(seg['kind'] == 'video' for seg in segments):
        open(os.path.join(out, 'report.md'), 'w').write('\n'.join(report + ['No animated shot passed. Nothing rendered.']) + '\n')
        return 1
    props = {'format': spec['format'], 'segments': segments, 'end': spec['end'], 'bag': None}
    if spec['bag']:
        open(os.path.join(public, 'bag.png'), 'wb').write(fetch_storage(f"upload_images/coffee_bags/{spec['bag']}"))
        props['bag'] = 'lifestyle/bag.png'
    json.dump(props, open(os.path.join(out, 'props.json'), 'w'), ensure_ascii=False, indent=1)
    report += ['AI-generated video: label it as AI content when publishing (Meta policy).']
    open(os.path.join(out, 'report.md'), 'w').write('\n'.join(report) + '\n')
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('stage', choices=['check', 'people', 'animate'])
    ap.add_argument('--spec', required=True, help='path to the spec JSON')
    ap.add_argument('--out', default='lifestyle-out')
    ap.add_argument('--people', help='stage animate: folder with the approved people stage output')
    ap.add_argument('--public', default=os.path.join(REPO, 'video', 'public', 'lifestyle'))
    a = ap.parse_args(argv)
    try:
        spec = validate(json.load(open(a.spec, encoding='utf-8')))
    except (SpecError, json.JSONDecodeError) as e:
        print(f'spec error: {e}', file=sys.stderr); return 2
    print(f"{len(spec['shots'])} shots, cost ceiling ${estimate_usd(spec)}")
    if a.stage == 'check':
        return 0
    try:
        return stage_people(spec, a.out) if a.stage == 'people' else stage_animate(spec, a.out, a.people, a.public)
    except SpecError as e:
        print(f'spec error: {e}', file=sys.stderr); return 2


if __name__ == '__main__':
    sys.exit(main())
