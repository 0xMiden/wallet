import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('apple_profile', Path(__file__).with_name('apple-profile.py'))
PROFILE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROFILE)
NOW = dt.datetime(2026, 10, 26, tzinfo=dt.timezone.utc)
CERT = b'distribution-certificate-fixture'
IDENTITIES = {'813d3260d0db9139fcd861f64bfa83fc4bb6a4284ddc88bf1ecc3b6a2e11c4df'}


def valid():
    return {
        'UUID': '12345678-1234-1234-1234-123456789abc',
        'Name': 'iOS Team Store Provisioning Profile: com.miden.bread',
        'TeamIdentifier': ['LHU7B7J5WL'],
        'Platform': ['iOS'],
        'CreationDate': NOW - dt.timedelta(days=10),
        'ExpirationDate': NOW + dt.timedelta(days=10),
        'DeveloperCertificates': [CERT],
        'Entitlements': {'application-identifier': 'LHU7B7J5WL.com.miden.bread',
                         'com.apple.developer.team-identifier': 'LHU7B7J5WL', 'get-task-allow': False}
    }


class ProfileTests(unittest.TestCase):
    def test_valid_store_profile_binds_installed_distribution_certificate(self):
        self.assertEqual(PROFILE.validate_profile(valid(), IDENTITIES, NOW), valid()['UUID'])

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

    def test_invalid_profiles_are_rejected(self):
        cases = [
            {'TeamIdentifier': ['OTHERTEAM0']}, {'Name': 'development'}, {'Platform': ['OSX']}, {'Platform': 'iOS'},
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
                {'CFBundleShortVersionString': '1.19.1', 'CFBundleVersion': '27'},
                {'CFBundleShortVersionString': '1.19.1', 'CFBundleVersion': '28'}
            )


class IpaTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.entitlements = self.root / 'App.entitlements'
        self.extension_entitlements = self.root / 'Extension.entitlements'
        (self.root / 'fixture.ipa').touch()
        plist = {
            'com.apple.developer.associated-domains': ['applinks:fixture.example'],
            'keychain-access-groups': [PROFILE.TEAM + '.' + PROFILE.BUNDLE],
        }
        self.entitlements.write_bytes(plistlib.dumps(plist))

    def verify_export(self, *, requires_extension, includes_extension, extension_signer=CERT):
        app_name = PROFILE.BUNDLE
        extension_name = PROFILE.MESSAGES_EXTENSION_BUNDLE
        identities = {hashlib.sha256(CERT).hexdigest()}
        if requires_extension:
            self.extension_entitlements.write_bytes(plistlib.dumps({
                'com.apple.security.application-groups': ['group.fixture.example'],
            }))

        now = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)
        profiles = {}
        entitlements = {}

        def extract_bundle(path, bundle, label):
            path.mkdir(parents=True)
            (path / 'Info.plist').write_bytes(plistlib.dumps({
                'CFBundleIdentifier': bundle,
                'CFBundleShortVersionString': '1.0.0',
                'CFBundleVersion': '1',
            }))
            payload = label.encode()
            (path / 'embedded.mobileprovision').write_bytes(payload)
            profile = {
                **valid(),
                'Name': f'iOS Team Store Provisioning Profile: {bundle}',
                'CreationDate': now - dt.timedelta(days=1),
                'ExpirationDate': now + dt.timedelta(days=1),
            }
            profile['Entitlements']['application-identifier'] = f'{PROFILE.TEAM}.{bundle}'
            profiles[payload] = profile
            source_entitlements = self.entitlements if bundle == app_name else self.extension_entitlements
            entitlements[path.name] = {**profile['Entitlements'], **plistlib.loads(source_entitlements.read_bytes())}
            PROFILE.write_private(self.root / label, json.dumps({
                'uuid': profile['UUID'],
                'sha256': hashlib.sha256(payload).hexdigest(),
            }).encode())

        def run(command, *, input=None, **_options):
            if command[0] == '/usr/bin/ditto':
                app = Path(command[-1]) / 'Payload' / 'Fixture.app'
                extract_bundle(app, app_name, 'profile-install.json')
                if includes_extension:
                    extract_bundle(app / 'PlugIns' / 'BreadMessagesExtension.appex', extension_name,
                                   'extension-profile-install.json')
            elif command[:3] == ['/usr/bin/security', 'cms', '-D']:
                return subprocess.CompletedProcess(command, 0, stdout=plistlib.dumps(profiles[input]))
            elif command[0] == '/usr/bin/codesign' and command[1] == '--display':
                bundle = Path(command[-1]).name
                if command[2].startswith('--extract-certificates='):
                    prefix = command[2].split('=', 1)[1]
                    Path(prefix + '0').write_bytes(extension_signer if bundle.endswith('.appex') else CERT)
                elif command[2:] == ['--entitlements', '-', '--xml', command[-1]]:
                    return subprocess.CompletedProcess(command, 0, stdout=plistlib.dumps(entitlements[bundle]))
                else:
                    self.fail('Unexpected code signing display command')
            elif command[:4] != ['/usr/bin/codesign', '--verify', '--deep', '--strict']:
                self.fail('Unexpected IPA verification command')
            return subprocess.CompletedProcess(command, 0)

        with patch.object(PROFILE.subprocess, 'run', side_effect=run):
            PROFILE.verify_ipa(self.root, self.root, self.entitlements, identities, self.extension_entitlements)

    def test_export_requires_the_messages_extension_from_source(self):
        with self.assertRaisesRegex(ValueError, 'Expected an exported messages extension'):
            self.verify_export(requires_extension=True, includes_extension=False)

    def test_legacy_export_without_the_messages_extension_passes(self):
        self.verify_export(requires_extension=False, includes_extension=False)

    def test_export_rejects_an_extension_with_the_wrong_signing_certificate(self):
        with self.assertRaisesRegex(ValueError, 'verified App Store profile and distribution identity'):
            self.verify_export(requires_extension=True, includes_extension=True,
                               extension_signer=b'unrelated-certificate-fixture')

    def test_export_accepts_an_extension_with_the_expected_signing_certificate(self):
        self.verify_export(requires_extension=True, includes_extension=True)

    def test_install_requires_the_extension_profile_before_touching_signing_state(self):
        self.extension_entitlements.touch()
        argv = ['apple-profile.py', 'install', '--directory', str(self.root),
                '--profiles-directory', str(self.root / 'profiles'),
                '--extension-entitlements', str(self.extension_entitlements)]
        decoded = valid()
        for key in ('CreationDate', 'ExpirationDate'):
            decoded[key] = decoded[key].replace(tzinfo=None)
        with (patch.object(sys, 'argv', argv),
              patch.object(PROFILE, 'private_bytes', return_value=b'mock-input'),
              patch.object(PROFILE, 'distribution_identities', return_value=IDENTITIES),
              patch.object(PROFILE, 'install_profile') as install,
              patch.object(PROFILE.subprocess, 'run',
                           return_value=subprocess.CompletedProcess([], 0, stdout=plistlib.dumps(decoded))) as run):
            with self.assertRaisesRegex(ValueError, 'Required messages extension provisioning profile is missing'):
                PROFILE.main()
        run.assert_not_called()
        install.assert_not_called()


if __name__ == '__main__':
    unittest.main()
