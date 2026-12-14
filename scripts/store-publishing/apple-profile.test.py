import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import plistlib
import struct
import tempfile
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location('apple_profile', Path(__file__).with_name('apple-profile.py'))
PROFILE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROFILE)
NOW = dt.datetime(2026, 10, 26, tzinfo=dt.timezone.utc)
CERT = b'distribution-certificate-fixture'
IDENTITIES = {'813d3260d0db9139fcd861f64bfa83fc4bb6a4284ddc88bf1ecc3b6a2e11c4df'}


def _png_header(width, height):
    """Build a minimal 24-byte PNG signature and IHDR header for icon size tests."""
    return struct.pack('>8sI4sII', b'\x89PNG\r\n\x1a\n', 13, b'IHDR', width, height)


def _cgbi_png_header(width, height):
    """Build a PNG header prefixed with Apple's CgBI chunk before IHDR."""
    return (
        b'\x89PNG\r\n\x1a\n'
        + struct.pack('>I4s4sI', 4, b'CgBI', b'\x50\x00\x20\x06', 0)
        + struct.pack('>I4sII', 13, b'IHDR', width, height)
    )


def valid():
    return {
        'UUID': '12345678-1234-1234-1234-123456789abc',
        'Name': 'iOS Team Store Provisioning Profile: com.miden.bread',
        'TeamIdentifier': ['LHU7B7J5WL'],
        'IsXcodeManaged': True,
        'Platform': ['iOS'],
        'CreationDate': NOW - dt.timedelta(days=10),
        'ExpirationDate': NOW + dt.timedelta(days=10),
        'DeveloperCertificates': [CERT],
        'Entitlements': {'beta-reports-active': True, 'application-identifier': 'LHU7B7J5WL.com.miden.bread',
                         'com.apple.developer.team-identifier': 'LHU7B7J5WL', 'get-task-allow': False}
    }


class ProfileTests(unittest.TestCase):
    def test_valid_store_profile_binds_installed_distribution_certificate(self):
        self.assertEqual(PROFILE.validate_profile(valid(), IDENTITIES, NOW), valid()['UUID'])

    def test_manually_created_app_store_profile_is_accepted_for_pinned_export(self):
        profile = {**valid(), 'Name': 'Bread Wallet App Store Push', 'IsXcodeManaged': False}
        self.assertEqual(PROFILE.validate_profile(profile, IDENTITIES, NOW), profile['UUID'])

        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            PROFILE.install_profile(b'approved-cms', profile, IDENTITIES, directory, directory / 'profiles', NOW)
            options = PROFILE.export_options(directory)
            self.assertEqual(options['signingStyle'], 'manual')
            self.assertEqual(options['provisioningProfiles'], {PROFILE.BUNDLE: profile['UUID']})
            self.assertEqual(options['destination'], 'export')
            self.assertIs(options['manageAppVersionAndBuildNumber'], False)
            extension_uuid = '87654321-4321-4321-4321-abcdef123456'
            extension = {**profile, 'UUID': extension_uuid, 'Entitlements': {
                **profile['Entitlements'], 'application-identifier': f'{PROFILE.TEAM}.{PROFILE.MESSAGES_EXTENSION_BUNDLE}'
            }}
            PROFILE.install_profile(b'extension-cms', extension, IDENTITIES, directory, directory / 'profiles', NOW,
                                    bundle=PROFILE.MESSAGES_EXTENSION_BUNDLE, record_name='extension-profile-install.json')
            self.assertEqual(PROFILE.export_options(directory)['provisioningProfiles'],
                             {PROFILE.BUNDLE: profile['UUID'], PROFILE.MESSAGES_EXTENSION_BUNDLE: extension_uuid})

        for store_entitlement in (False, 1, None):
            profile['Entitlements']['beta-reports-active'] = store_entitlement
            with self.subTest(store_entitlement=store_entitlement), self.assertRaises(ValueError):
                PROFILE.validate_profile(profile, IDENTITIES, NOW)

    def test_app_and_extension_require_same_profile_management_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            PROFILE.write_private(directory / 'profile-install.json',
                                  json.dumps({'uuid': valid()['UUID'], 'xcodeManaged': False}).encode())
            PROFILE.write_private(directory / 'extension-profile-install.json',
                                  json.dumps({'uuid': '87654321-4321-4321-4321-abcdef123456',
                                              'xcodeManaged': True}).encode())
            with self.assertRaisesRegex(ValueError, 'same profile management mode'):
                PROFILE.export_options(directory)

    def test_exported_signing_requires_the_installed_profile_record_certificate_and_capabilities(self):
        profile = valid()
        expected = {'com.apple.developer.associated-domains': ['applinks:fixture.example'],
                    'keychain-access-groups': ['$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)']}
        signed = {**profile['Entitlements'],
                  'com.apple.developer.associated-domains': ['applinks:fixture.example'],
                  'keychain-access-groups': ['LHU7B7J5WL.com.miden.bread']}
        profile_hash = 'a' * 64
        record = {'uuid': profile['UUID'], 'sha256': profile_hash}
        leaf = next(iter(IDENTITIES))
        PROFILE.validate_exported_signing(profile, profile_hash, record, leaf, IDENTITIES, signed, expected, NOW)

        for changes in [
            {'profile_hash': 'b' * 64},
            {'record': {**record, 'uuid': '87654321-4321-4321-4321-abcdef123456'}},
            {'leaf': 'b' * 64},
            {'identities': {leaf, 'b' * 64}, 'leaf': 'b' * 64},
            {'signed': {**signed, 'get-task-allow': True}},
            {'signed': {**signed, 'application-identifier': 'LHU7B7J5WL.other.app'}},
            {'signed': {**signed, 'com.apple.developer.team-identifier': 'OTHERTEAM0'}},
            {'signed': {**signed, 'com.apple.developer.associated-domains': []}},
            {'signed': {**signed, 'keychain-access-groups': ['OTHERTEAM0.com.miden.bread']}},
            {'expected': {**expected, 'keychain-access-groups': []}},
        ]:
            args = dict(profile=profile, profile_hash=profile_hash, record=record, leaf=leaf, identities=IDENTITIES,
                        signed=signed, expected=expected, now=NOW)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                PROFILE.validate_exported_signing(**(args | changes))

    def test_push_source_requires_production_apns_in_the_store_profile_and_signed_app(self):
        profile = valid()
        profile['Entitlements']['aps-environment'] = 'production'
        expected = {'com.apple.developer.associated-domains': ['applinks:fixture.example'],
                    'keychain-access-groups': ['$(AppIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)']}
        signed = {**profile['Entitlements'],
                  'com.apple.developer.associated-domains': ['applinks:fixture.example'],
                  'keychain-access-groups': ['LHU7B7J5WL.com.miden.bread']}
        profile_hash = 'a' * 64
        record = {'uuid': profile['UUID'], 'sha256': profile_hash}
        args = dict(profile=profile, profile_hash=profile_hash, record=record, leaf=next(iter(IDENTITIES)),
                    identities=IDENTITIES, signed=signed, expected=expected, now=NOW)
        without_apns = {key: value for key, value in signed.items() if key != 'aps-environment'}
        PROFILE.validate_exported_signing(**(args | {'signed': without_apns}))

        args['expected'] = {**expected, 'aps-environment': 'development'}
        PROFILE.validate_exported_signing(**args)
        profile_without_apns = {**profile, 'Entitlements': valid()['Entitlements']}
        profile_sandbox = {**profile, 'Entitlements': {**profile['Entitlements'], 'aps-environment': 'development'}}
        for changes in [
            {'profile': profile_without_apns},
            {'profile': profile_sandbox},
            {'signed': without_apns},
            {'signed': {**signed, 'aps-environment': 'development'}},
        ]:
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, 'production APNs'):
                PROFILE.validate_exported_signing(**(args | changes))

    def test_invalid_profiles_are_rejected(self):
        cases = [
            {'TeamIdentifier': ['OTHERTEAM0']}, {'IsXcodeManaged': 'unknown'}, {'Platform': ['OSX']}, {'Platform': 'iOS'},
            {'UUID': '../escape'}, {'ExpirationDate': NOW}, {'CreationDate': NOW + dt.timedelta(days=1)},
            {'DeveloperCertificates': [b'unrelated-certificate']}, {'DeveloperCertificates': []},
            {'ProvisionedDevices': []}, {'ProvisionsAllDevices': True}, {'ExpirationDate': 'tomorrow'}
        ]
        for changes in cases:
            with self.subTest(changes=changes):
                profile = valid()
                profile.update(changes)
                with self.assertRaises(ValueError):
                    PROFILE.validate_profile(profile, IDENTITIES, NOW)

    def test_entitlements_cannot_enable_debugging_or_change_app_or_team(self):
        for changes in [{'get-task-allow': True}, {'get-task-allow': 0}, {'get-task-allow': None},
                        {'application-identifier': 'LHU7B7J5WL.other.app'},
                        {'com.apple.developer.team-identifier': 'OTHERTEAM0'}]:
            profile = valid()
            profile['Entitlements'].update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                PROFILE.validate_profile(profile, IDENTITIES, NOW)

    def test_install_is_private_exclusive_and_cleanup_only_removes_its_own_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            signing = root / 'signing'
            signing.mkdir(mode=0o700)
            profiles = root / 'profiles'
            target = PROFILE.install_profile(b'approved-cms', valid(), IDENTITIES, signing, profiles, NOW)
            self.assertEqual(target.read_bytes(), b'approved-cms')
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            options = PROFILE.export_options(signing)
            self.assertEqual(options['signingStyle'], 'automatic')
            self.assertEqual(options['destination'], 'export')
            self.assertIs(options['manageAppVersionAndBuildNumber'], False)
            self.assertNotIn('provisioningProfiles', options)
            with self.assertRaises(FileExistsError):
                PROFILE.install_profile(b'approved-cms', valid(), IDENTITIES, signing, profiles, NOW)
            target.write_bytes(b'replacement')
            with self.assertRaises(ValueError):
                PROFILE.remove_profile(signing, profiles)
            self.assertEqual(target.read_bytes(), b'replacement')
            target.write_bytes(b'approved-cms')
            PROFILE.remove_profile(signing, profiles)
            self.assertFalse(target.exists())
            PROFILE.remove_profile(signing, profiles)

    def test_rejected_profile_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad = valid()
            bad['ProvisionedDevices'] = ['fixture']
            with self.assertRaises(ValueError):
                PROFILE.install_profile(b'cms', bad, IDENTITIES, root, root / 'profiles', NOW)
            self.assertEqual(list(root.iterdir()), [])

    def test_private_material_refuses_symlinks_and_public_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'profile'
            path.write_bytes(b'profile')
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                PROFILE.private_bytes(path)
            path.chmod(0o600)
            self.assertEqual(PROFILE.private_bytes(path), b'profile')
            link = Path(tmp) / 'link'
            link.symlink_to(path)
            with self.assertRaises(OSError):
                PROFILE.private_bytes(link)

    def test_identity_parser_requires_distribution_and_exact_team(self):
        good = '  1) ' + 'A' * 40 + ' "Apple Distribution: Fixture (LHU7B7J5WL)"'
        other = good.replace('Apple Distribution:', 'Apple Development:')
        wrong_team = good.replace('LHU7B7J5WL', 'OTHERTEAM0')
        records = 'SHA-256 hash: ' + next(iter(IDENTITIES)).upper() + '\nSHA-1 hash: ' + 'A' * 40 + '\n'
        self.assertEqual(PROFILE.distribution_identities(good + '\n' + other + '\n' + wrong_team, records), IDENTITIES)
        with self.assertRaises(ValueError):
            PROFILE.distribution_identities(other + '\n' + wrong_team, records)
        for invalid in ['', records.replace('A' * 40, 'B' * 40),
                        records + 'SHA-256 hash: ' + 'F' * 64 + '\nSHA-1 hash: ' + 'A' * 40]:
            with self.subTest(records=invalid), self.assertRaises(ValueError):
                PROFILE.distribution_identities(good, invalid)

    def test_unrelated_certificate_without_valid_distribution_identity_is_not_allowed(self):
        good = '  1) ' + 'A' * 40 + ' "Apple Distribution: Fixture (LHU7B7J5WL)"'
        records = ('SHA-256 hash: ' + 'F' * 64 + '\nSHA-1 hash: ' + 'A' * 40 + '\n'
                   + 'SHA-256 hash: ' + next(iter(IDENTITIES)) + '\nSHA-1 hash: ' + 'B' * 40)
        allowed = PROFILE.distribution_identities(good, records)
        with self.assertRaises(ValueError):
            PROFILE.validate_profile(valid(), allowed, NOW)

    def test_extension_profile_and_app_group_entitlements_validation(self):
        ext_bundle = PROFILE.MESSAGES_EXTENSION_BUNDLE
        base_profile = valid()
        ext_profile = {
            **base_profile,
            'Name': f'iOS Team Store Provisioning Profile: {ext_bundle}',
            'Entitlements': {
                'beta-reports-active': True,
                'application-identifier': f'LHU7B7J5WL.{ext_bundle}',
                'com.apple.developer.team-identifier': 'LHU7B7J5WL',
                'get-task-allow': False,
            },
        }
        profile_uuid = base_profile['UUID']
        leaf = next(iter(IDENTITIES))
        self.assertEqual(PROFILE.validate_profile(ext_profile, IDENTITIES, NOW, bundle=ext_bundle), profile_uuid)

        ext_signed = {
            'application-identifier': f'LHU7B7J5WL.{ext_bundle}',
            'com.apple.developer.team-identifier': 'LHU7B7J5WL',
            'get-task-allow': False,
            'com.apple.security.application-groups': ['group.com.miden.bread'],
        }
        ext_expected = {'com.apple.security.application-groups': ['group.com.miden.bread']}
        ext_hash = 'b' * 64
        ext_record = {'uuid': profile_uuid, 'sha256': ext_hash}
        PROFILE.validate_exported_signing(
            ext_profile, ext_hash, ext_record, leaf,
            IDENTITIES, ext_signed, ext_expected, NOW, bundle=ext_bundle
        )
        with self.assertRaises(ValueError):
            PROFILE.validate_exported_signing(
                ext_profile, ext_hash, ext_record, leaf,
                IDENTITIES, {**ext_signed, 'com.apple.security.application-groups': ['group.wrong']},
                ext_expected, NOW, bundle=ext_bundle
            )

        PROFILE.validate_extension_bundle_versions(
            {'CFBundleShortVersionString': '1.19.1', 'CFBundleVersion': '27'},
            {'CFBundleShortVersionString': '1.19.1', 'CFBundleVersion': '27'}
        )
        with self.assertRaises(ValueError):
            PROFILE.validate_extension_bundle_versions(
                {'CFBundleShortVersionString': '1.19.1', 'CFBundleVersion': '27'},
                {'CFBundleShortVersionString': '1.19.0', 'CFBundleVersion': '27'}
            )
        with self.assertRaises(ValueError):
            PROFILE.validate_extension_bundle_versions(
                {'CFBundleShortVersionString': '1.19.1', 'CFBundleVersion': '28'},
                {'CFBundleShortVersionString': '1.19.1', 'CFBundleVersion': '27'}
            )

    def test_verify_ipa_checks_extension_leaf_certificate_and_requires_expected_extension(self):
        ext_bundle = PROFILE.MESSAGES_EXTENSION_BUNDLE
        future = dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=30)
        app_profile = {**valid(), 'ExpirationDate': future}
        ext_profile = {
            **app_profile,
            'Name': f'iOS Team Store Provisioning Profile: {ext_bundle}',
            'Entitlements': {
                'beta-reports-active': True,
                'application-identifier': f'LHU7B7J5WL.{ext_bundle}',
                'com.apple.developer.team-identifier': 'LHU7B7J5WL',
                'get-task-allow': False,
                'com.apple.security.application-groups': ['group.com.miden.bread'],
            },
        }
        app_payload = plistlib.dumps(app_profile)
        ext_payload = plistlib.dumps(ext_profile)
        app_signed = {
            'application-identifier': 'LHU7B7J5WL.com.miden.bread',
            'com.apple.developer.team-identifier': 'LHU7B7J5WL',
            'get-task-allow': False,
            'com.apple.developer.associated-domains': ['applinks:fixture.example'],
            'keychain-access-groups': ['LHU7B7J5WL.com.miden.bread'],
            'com.apple.security.application-groups': ['group.com.miden.bread'],
        }
        app_expected = {
            'com.apple.developer.associated-domains': ['applinks:fixture.example'],
            'keychain-access-groups': ['LHU7B7J5WL.com.miden.bread'],
            'com.apple.security.application-groups': ['group.com.miden.bread'],
        }
        ext_signed = {
            'application-identifier': f'LHU7B7J5WL.{ext_bundle}',
            'com.apple.developer.team-identifier': 'LHU7B7J5WL',
            'get-task-allow': False,
            'com.apple.security.application-groups': ['group.com.miden.bread'],
        }
        ext_expected = {'com.apple.security.application-groups': ['group.com.miden.bread']}

        def run_verify(ext_cert=CERT, include_ext=True, pass_ext_entitlements=True, write_ext_record=True,
                       include_ext_icons=True, missing_icon_size=None, cgbi_icons=False):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                signing_dir = root / 'signing'
                signing_dir.mkdir()
                ipa_dir = root / 'ipa'
                ipa_dir.mkdir()
                (ipa_dir / 'Bread.ipa').write_bytes(b'ipa')
                ent_path = root / 'App.entitlements'
                ent_path.write_bytes(plistlib.dumps(app_expected))
                ext_ent_path = root / 'Ext.entitlements'
                ext_ent_path.write_bytes(plistlib.dumps(ext_expected))

                PROFILE.write_private(
                    signing_dir / 'profile-install.json',
                    json.dumps({'uuid': app_profile['UUID'], 'sha256': hashlib.sha256(app_payload).hexdigest()}).encode(),
                )
                if write_ext_record:
                    PROFILE.write_private(
                        signing_dir / 'extension-profile-install.json',
                        json.dumps({'uuid': ext_profile['UUID'], 'sha256': hashlib.sha256(ext_payload).hexdigest()}).encode(),
                    )

                def fake_run(cmd, input=None, **_kwargs):
                    res = mock.Mock()
                    if cmd[0] == '/usr/bin/ditto':
                        scratch = Path(cmd[-1])
                        app_dir = scratch / 'Payload' / 'App.app'
                        app_dir.mkdir(parents=True)
                        (app_dir / 'Info.plist').write_bytes(
                            plistlib.dumps({'CFBundleIdentifier': PROFILE.BUNDLE, 'CFBundleShortVersionString': '1.0', 'CFBundleVersion': '1'})
                        )
                        (app_dir / 'embedded.mobileprovision').write_bytes(app_payload)
                        if include_ext:
                            ext_dir = app_dir / 'PlugIns' / 'BreadMessagesExtension.appex'
                            ext_dir.mkdir(parents=True)
                            ext_plist = {
                                'CFBundleIdentifier': ext_bundle,
                                'CFBundleShortVersionString': '1.0',
                                'CFBundleVersion': '1',
                            }
                            if include_ext_icons:
                                ext_plist['CFBundleIcons'] = {
                                    'CFBundlePrimaryIcon': {
                                        'CFBundleIconFiles': [
                                            'iMessage App Icon27x20',
                                            'iMessage App Icon32x24',
                                            'iMessage App Icon60x45',
                                        ],
                                    },
                                }
                                icons = [
                                    ('iMessage App Icon27x20@2x.png', (54, 40)),
                                    ('iMessage App Icon27x20@3x.png', (81, 60)),
                                    ('iMessage App Icon32x24@2x.png', (64, 48)),
                                    ('iMessage App Icon32x24@3x.png', (96, 72)),
                                    ('iMessage App Icon60x45@2x.png', (120, 90)),
                                    ('iMessage App Icon60x45@3x.png', (180, 135)),
                                ]
                                builder = _cgbi_png_header if cgbi_icons else _png_header
                                for filename, size in icons:
                                    if size != missing_icon_size:
                                        (ext_dir / filename).write_bytes(builder(*size))
                            (ext_dir / 'Info.plist').write_bytes(plistlib.dumps(ext_plist))
                            (ext_dir / 'embedded.mobileprovision').write_bytes(ext_payload)
                        return res
                    if cmd[0] == '/usr/bin/security':
                        res.stdout = input
                        return res
                    if cmd[0] == '/usr/bin/codesign':
                        if '--verify' in cmd:
                            return res
                        target_bundle = Path(cmd[-1])
                        is_ext = target_bundle.name.endswith('.appex')
                        extract_arg = next((arg for arg in cmd if arg.startswith('--extract-certificates=')), None)
                        if extract_arg is not None:
                            prefix = Path(extract_arg.split('=', 1)[1])
                            (prefix.parent / (prefix.name + '0')).write_bytes(ext_cert if is_ext else CERT)
                            return res
                        if '--entitlements' in cmd:
                            res.stdout = plistlib.dumps(ext_signed if is_ext else app_signed)
                            return res
                    raise AssertionError(f'Unexpected command: {cmd}')

                with mock.patch.object(PROFILE.subprocess, 'run', side_effect=fake_run):
                    PROFILE.verify_ipa(
                        ipa_dir,
                        signing_dir,
                        ent_path,
                        IDENTITIES,
                        extension_entitlements_path=ext_ent_path if pass_ext_entitlements else None,
                    )

        run_verify(ext_cert=CERT, include_ext=True)
        run_verify(ext_cert=CERT, include_ext=True, cgbi_icons=True)
        with tempfile.TemporaryDirectory() as tmp:
            bad_png = Path(tmp) / 'bad-cgbi.png'
            bad_png.write_bytes(b'\x89PNG\r\n\x1a\n' + struct.pack('>I4s', 4, b'CgBI') + b'\x50\x00')
            with self.assertRaises(ValueError):
                PROFILE.png_dimensions(bad_png)
        with self.assertRaises(ValueError):
            run_verify(include_ext=True, include_ext_icons=False)
        with self.assertRaises(ValueError):
            run_verify(include_ext=True, missing_icon_size=(54, 40))
        with self.assertRaises(ValueError):
            run_verify(ext_cert=b'wrong-extension-certificate', include_ext=True)
        with self.assertRaises(ValueError):
            run_verify(include_ext=False, pass_ext_entitlements=True, write_ext_record=False)
        with self.assertRaises(ValueError):
            run_verify(include_ext=False, pass_ext_entitlements=False, write_ext_record=True)


if __name__ == '__main__':
    unittest.main()
