import copy, json, os, sys, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lifestyle as L

HERE = os.path.dirname(os.path.abspath(__file__))
EXAMPLE = json.load(open(os.path.join(HERE, 'example-spec.json'), encoding='utf-8'))


def ok(name):
    return {name: {'ok': True, 'note': ''}}


class SpecTests(unittest.TestCase):
    def test_example_is_valid(self):
        spec = L.validate(copy.deepcopy(EXAMPLE))
        self.assertEqual(len(spec['shots']), 4)
        self.assertEqual(spec['bag'], 'GUJI.png')
        self.assertLessEqual(L.estimate_usd(spec), 2.0)

    def test_packshots_parsed_from_shot_library(self):
        files = L.packshot_files()
        self.assertIn('GUJI.png', files)
        self.assertIn('SWEET_LEONA.png', files)

    def test_bag_must_be_a_real_packshot(self):
        bad = copy.deepcopy(EXAMPLE); bad['bag'] = 'ai_generated_bag.png'
        with self.assertRaisesRegex(L.SpecError, 'PACKSHOTS'):
            L.validate(bad)

    def test_photo_path_is_confined_to_the_bucket(self):
        for p in ('../secrets.jpg', '/etc/passwd.jpg', 'https://x.com/a.jpg', 'a/b.gif', ''):
            bad = copy.deepcopy(EXAMPLE); bad['shots'][0]['photo'] = p
            with self.assertRaises(L.SpecError, msg=p):
                L.validate(bad)

    def test_animated_shot_needs_motion(self):
        bad = copy.deepcopy(EXAMPLE); bad['shots'][3]['motion'] = ''
        with self.assertRaisesRegex(L.SpecError, 'motion'):
            L.validate(bad)

    def test_seconds_bounds(self):
        for v in (2, 7, 4.5, True, '4'):
            bad = copy.deepcopy(EXAMPLE); bad['shots'][1]['seconds'] = v
            with self.assertRaises(L.SpecError, msg=repr(v)):
                L.validate(bad)

    def test_shot_and_animation_caps(self):
        bad = copy.deepcopy(EXAMPLE); bad['shots'] = [copy.deepcopy(EXAMPLE['shots'][3])] * (L.MAX_ANIMATED + 1)
        with self.assertRaisesRegex(L.SpecError, 'animated'):
            L.validate(bad)
        bad['shots'] = [copy.deepcopy(EXAMPLE['shots'][0])] * (L.MAX_SHOTS + 1)
        with self.assertRaisesRegex(L.SpecError, 'at most'):
            L.validate(bad)

    def test_replace_person_defaults_and_key(self):
        s = copy.deepcopy(EXAMPLE); s['shots'][1].pop('person')
        spec = L.validate(s)
        self.assertEqual(spec['shots'][1]['person'], L.DEFAULT_PERSON)
        a = L.validate(copy.deepcopy(EXAMPLE))['shots'][1]['key']
        self.assertNotEqual(a, spec['shots'][1]['key'], 'changing the person must change the still key')

    def test_caption_length_limit(self):
        bad = copy.deepcopy(EXAMPLE); bad['shots'][0]['caption'] = 'א' * 41
        with self.assertRaises(L.SpecError):
            L.validate(bad)


class LibraryTests(unittest.TestCase):
    LIB = json.load(open(os.path.join(HERE, 'example-spec-library.json'), encoding='utf-8'))

    def spec_with(self, photo, mode='animate', replace=False):
        shot = {'photo': photo, 'mode': mode, 'seconds': 4, 'replace_person': replace, 'motion': 'light moves'}
        return {'shots': [shot]}

    def test_library_example_is_valid(self):
        spec = L.validate(copy.deepcopy(self.LIB))
        self.assertEqual([s['mode'] for s in spec['shots']], ['animate', 'animate', 'still'])

    def test_exclude_list_parsed_including_window_spread(self):
        e = L.photo_exclude()
        self.assertIn('roaster/IMG_5188.jpg', e)
        self.assertIn('bag_scenes/guji_window.jpg', e)
        self.assertIn('bag_scenes/yirgacheffe_window.jpg', e)

    def test_excluded_photo_refused_in_raw_and_prepared_paths(self):
        for p in ('upload_images/roaster/IMG_5188.jpg', 'upload_images_ready/9x16/roaster/IMG_5172.jpg',
                  'upload_images_ready/4x5/bag_scenes/guji_window.jpg'):
            with self.assertRaisesRegex(L.SpecError, 'PHOTO_EXCLUDE', msg=p):
                L.validate(self.spec_with(p, mode='still' if 'bag_scenes' in p else 'animate'))

    def test_bar_and_roaster_photos_never_raw(self):
        # Every real library folder except bag_scenes, plus a folder added later (fails closed).
        for folder in ('machine', 'roaster', 'hands', 'pitchers', 'brewing', 'cups', 'beans', 'some_new_folder'):
            with self.assertRaisesRegex(L.SpecError, 'never published as photographed', msg=folder):
                L.validate(self.spec_with(f'upload_images_ready/9x16/{folder}/x.jpg', mode='still'))
            L.validate(self.spec_with(f'upload_images_ready/9x16/{folder}/x.jpg', mode='animate'))

    def test_real_bag_photo_never_animated(self):
        p = 'upload_images_ready/9x16/bag_scenes/guji_counter.jpg'
        with self.assertRaisesRegex(L.SpecError, 'only shown as photographed'):
            L.validate(self.spec_with(p, mode='animate'))
        with self.assertRaisesRegex(L.SpecError, 'only shown as photographed'):
            L.validate(self.spec_with(p, mode='still', replace=True))
        L.validate(self.spec_with(p, mode='still'))

    def test_packshot_folder_is_not_a_shot(self):
        with self.assertRaisesRegex(L.SpecError, 'packshots are not shots'):
            L.validate(self.spec_with('upload_images/coffee_bags/GUJI.png', mode='still'))

    def test_owner_photos_outside_library_folders_unaffected(self):
        L.validate(self.spec_with('upload_images/lifestyle/bar.jpg', mode='still'))


class PolicyTests(unittest.TestCase):
    def all_ok(self, names):
        out = {}
        for n in names:
            out.update(ok(n))
        return out

    def test_all_pass(self):
        v = L.judge(self.all_ok(L.HARD + L.SOFT))
        self.assertTrue(v['ok']); self.assertEqual(v['warnings'], [])

    def test_hard_rule_blocks(self):
        for rule in L.HARD:
            checks = self.all_ok(L.HARD + L.SOFT); checks[rule] = {'ok': False, 'note': 'x'}
            v = L.judge(checks)
            self.assertFalse(v['ok'], rule)

    def test_soft_rule_only_warns(self):
        checks = self.all_ok(L.HARD + L.SOFT); checks['anatomy'] = {'ok': False, 'note': 'fingers blend'}
        v = L.judge(checks)
        self.assertTrue(v['ok']); self.assertEqual(v['warnings'], ['anatomy: fingers blend'])

    def test_missing_or_malformed_hard_check_fails_closed(self):
        checks = self.all_ok(L.SOFT)
        self.assertFalse(L.judge(checks)['ok'])
        checks = self.all_ok(L.HARD + L.SOFT); checks['steam'] = {'ok': 'yes'}
        self.assertFalse(L.judge(checks)['ok'])
        self.assertFalse(L.judge({})['ok'])
        self.assertFalse(L.judge(None)['ok'])

    def test_still_identity_is_hard(self):
        checks = self.all_ok(L.STILL_HARD); checks['identity'] = {'ok': False, 'note': 'same beard'}
        self.assertFalse(L.judge(checks, L.STILL_HARD, ())['ok'])


class OwnBrandsTests(unittest.TestCase):
    def test_own_equipment_brands_exempted_in_both_qa_prompts(self):
        for prompt in (L.CLIP_QA_PROMPT, L.STILL_QA_PROMPT):
            for brand in ('Coffee-Tech Engineering', 'La Marzocco', 'Chemex', 'Hario', 'Bialetti', 'AeroPress'):
                self.assertIn(brand, prompt)
            self.assertIn('Any other company', prompt)
            self.assertIn('already in the first frame', prompt)
            self.assertNotIn('{own_brands}', prompt)

    def test_brands_and_text_stay_hard_rules(self):
        self.assertIn('brands', L.HARD)
        self.assertIn('text', L.HARD)
        self.assertIn('brands', L.STILL_HARD)


class BackgroundBagsTests(unittest.TestCase):
    def test_background_bags_allowed_but_bag_stays_a_hard_rule(self):
        self.assertIn('BACKGROUND of the first frame', L.CLIP_QA_PROMPT)
        self.assertIn('NEW (not in the first frame)', L.CLIP_QA_PROMPT)
        self.assertIn('bags', L.HARD)
        # a real bag photo is still never animated
        with self.assertRaises(L.SpecError):
            L.validate({'shots': [{'photo': 'upload_images_ready/9x16/bag_scenes/guji_counter.jpg',
                                   'mode': 'animate', 'motion': 'x'}]})


class ParsingTests(unittest.TestCase):
    def test_find_video_in_interaction_steps(self):
        resp = {'id': 'v1_x', 'status': 'completed', 'steps': [
            {'type': 'thought'},
            {'type': 'model_output', 'content': [{'type': 'video', 'mime_type': 'video/mp4', 'data': 'QUJD'}]}]}
        self.assertEqual(L.find_video(resp)['data'], 'QUJD')
        self.assertIsNone(L.find_video({'steps': [{'type': 'video'}]}))

    def test_qa_json_ignores_thoughts_and_bad_json(self):
        resp = {'candidates': [{'content': {'parts': [{'thought': True, 'text': 'hmm'},
                                                      {'text': '{"checks": {"steam": {"ok": true}}}'}]}}]}
        self.assertEqual(L._qa_json(resp), {'steam': {'ok': True}})
        self.assertEqual(L._qa_json({'candidates': [{'content': {'parts': [{'text': 'not json'}]}}]}), {})


class StageGuardTests(unittest.TestCase):
    def test_animate_refuses_people_shots_without_people_run(self):
        import tempfile
        spec = L.validate(copy.deepcopy(EXAMPLE))
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaisesRegex(L.SpecError, 'stage=people'):
                L.stage_animate(spec, os.path.join(d, 'out'), None, os.path.join(d, 'pub'))

    def test_animate_refuses_unapproved_still(self):
        import tempfile
        spec = L.validate(copy.deepcopy(EXAMPLE))
        with tempfile.TemporaryDirectory() as d:
            people = os.path.join(d, 'people'); os.makedirs(people)
            key = spec['shots'][1]['key']
            json.dump({key: {'file': f'{key}.png', 'ok': False}}, open(os.path.join(people, 'people.json'), 'w'))
            real = L.fetch_storage
            L.fetch_storage = lambda path: b'img'   # shot 1 is a still: no network needed
            try:
                with self.assertRaisesRegex(L.SpecError, 'no approved fictional still'):
                    L.stage_animate(spec, os.path.join(d, 'out'), people, os.path.join(d, 'pub'))
            finally:
                L.fetch_storage = real


if __name__ == '__main__':
    unittest.main()
