#!/usr/bin/env python3
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import struct
import subprocess
import sys
import tempfile
import uuid

TEAM = 'LHU7B7J5WL'
BUNDLE = 'com.miden.bread'
MESSAGES_EXTENSION_BUNDLE = 'com.miden.bread.messages'
LIMIT = 1024 * 1024
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'
REQUIRED_IMESSAGE_ICON_SIZES = ((54, 40), (81, 60), (120, 90), (180, 135), (96, 72), (64, 48))


def distribution_identities(text, certificate_records):
    identities = set(re.findall(r'^\s*\d+\)\s+([A-Fa-f0-9]{40})\s+"Apple Distribution: [^\n]+ \(' + TEAM + r'\)"', text, re.M))
    if not identities:
        raise ValueError('An installed distribution signing identity is required')
    # Apple's SHA-1 labels join keychain records; certificate binding itself uses SHA-256.
    fingerprints = {}
    for sha256, label in re.findall(r'SHA-256 hash:\s*([A-Fa-f0-9]{64})\s*\nSHA-1 hash:\s*([A-Fa-f0-9]{40})', certificate_records):
        fingerprints.setdefault(label.lower(), set()).add(sha256.lower())
    allowed = set()
    for label in identities:
        matches = fingerprints.get(label.lower(), set())
        if len(matches) != 1:
            raise ValueError('Distribution identity has no unambiguous SHA256 certificate')
        allowed.update(matches)
    return allowed


def utc(value):
    if not isinstance(value, dt.datetime):
        raise ValueError('Invalid profile date')
    return value.replace(tzinfo=dt.timezone.utc) if value.tzinfo is None else value.astimezone(dt.timezone.utc)


def validate_profile(profile, identities, now=None, bundle=BUNDLE):
    now = utc(now or dt.datetime.now(dt.timezone.utc))
    if not isinstance(profile, dict):
        raise ValueError('Invalid profile')
    identifier = str(uuid.UUID(profile.get('UUID', '')))
    entitlements = profile.get('Entitlements')
    if (profile.get('TeamIdentifier') != [TEAM] or not isinstance(profile.get('IsXcodeManaged'), bool)
            or not isinstance(profile.get('Platform'), list) or 'iOS' not in profile['Platform'] or not isinstance(entitlements, dict)
            or entitlements.get('application-identifier') != TEAM + '.' + bundle
            or entitlements.get('com.apple.developer.team-identifier') != TEAM
            or entitlements.get('get-task-allow') is not False or entitlements.get('beta-reports-active') is not True
            or 'ProvisionedDevices' in profile or profile.get('ProvisionsAllDevices', False) is not False
            or not utc(profile.get('CreationDate')) <= now < utc(profile.get('ExpirationDate'))):
        raise ValueError('An active matching App Store profile is required')
    certificates = profile.get('DeveloperCertificates')
    if not isinstance(certificates, list) or not certificates or any(not isinstance(c, bytes) for c in certificates):
        raise ValueError('Invalid profile certificates')
    if len({hashlib.sha256(cert).hexdigest() for cert in certificates} & identities) != 1:
        raise ValueError('Profile must match exactly one installed distribution identity')
    return identifier


def private_bytes(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 or info.st_size > LIMIT:
            raise ValueError('Private regular signing file required')
        return source.read(LIMIT + 1)


def write_private(path, data):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as target:
        target.write(data)


def install_profile(payload, decoded, identities, directory, profiles, now=None,
                    bundle=BUNDLE, record_name='profile-install.json'):
    identifier = validate_profile(decoded, identities, now, bundle=bundle)
    if not payload or len(payload) > LIMIT or profiles.is_symlink():
        raise ValueError('Invalid profile payload or destination')
    profiles.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = profiles / (identifier + '.mobileprovision')
    write_private(target, payload)
    try:
        record = {'uuid': identifier, 'sha256': hashlib.sha256(payload).hexdigest(),
                  'xcodeManaged': decoded['IsXcodeManaged']}
        write_private(directory / record_name, json.dumps(record).encode())
    except Exception:
        target.unlink()
        raise
    return target


def export_options(directory):
    records = {BUNDLE: json.loads(private_bytes(directory / 'profile-install.json'))}
    extension_record = directory / 'extension-profile-install.json'
    if extension_record.exists():
        records[MESSAGES_EXTENSION_BUNDLE] = json.loads(private_bytes(extension_record))
    options = {'method': 'app-store-connect', 'destination': 'export', 'teamID': TEAM,
               'signingStyle': 'automatic', 'manageAppVersionAndBuildNumber': False}
    management_modes = {record['xcodeManaged'] for record in records.values()}
    if len(management_modes) != 1:
        raise ValueError('The app and Messages Store profiles must have the same profile management mode')
    if management_modes == {False}:
        options.update(signingStyle='manual', signingCertificate='Apple Distribution',
                       provisioningProfiles={bundle: record['uuid'] for bundle, record in records.items()})
    return options


def remove_profile(directory, profiles, record_name='profile-install.json'):
    if profiles.is_symlink():
        raise ValueError('Invalid profile destination')
    record_path = directory / record_name
    if not record_path.exists():
        return
    record = json.loads(private_bytes(record_path))
    identifier = str(uuid.UUID(record['uuid']))
    target = profiles / (identifier + '.mobileprovision')
    if target.exists():
        if hashlib.sha256(private_bytes(target)).hexdigest() != record['sha256']:
            raise ValueError('Installed profile changed; refusing removal')
        target.unlink()
    record_path.unlink()


def validate_exported_signing(profile, profile_hash, record, leaf, identities, signed, expected, now=None,
                              bundle=BUNDLE):
    if (leaf not in identities or profile_hash != record['sha256']
            or validate_profile(profile, {leaf}, now, bundle=bundle) != record['uuid']):
        raise ValueError('Export must use the verified App Store profile and distribution identity')
    if (signed.get('application-identifier') != TEAM + '.' + bundle
            or signed.get('com.apple.developer.team-identifier') != TEAM
            or signed.get('get-task-allow') is not False):
        raise ValueError('Invalid signed app identity or production entitlements')
    if 'aps-environment' in expected and (
            signed.get('aps-environment') != 'production' or profile['Entitlements'].get('aps-environment') != 'production'):
        raise ValueError('Store profile and exported app must both contain production APNs entitlements')
    required_keys = ('com.apple.developer.associated-domains', 'keychain-access-groups') if bundle == BUNDLE else ()
    for key in required_keys:
        values = expected.get(key)
        if not isinstance(values, list) or not values or any(not isinstance(value, str) or not value for value in values):
            raise ValueError('Missing required source entitlements')
        expanded = [value.replace('$(AppIdentifierPrefix)', TEAM + '.')
                         .replace('$(PRODUCT_BUNDLE_IDENTIFIER)', bundle) for value in values]
        if signed.get(key) != expanded:
            raise ValueError('Exported app is missing required production capabilities')
    expected_groups = expected.get('com.apple.security.application-groups')
    if expected_groups is not None:
        if (not isinstance(expected_groups, list) or not expected_groups
                or any(not isinstance(value, str) or not value for value in expected_groups)):
            raise ValueError('Missing required App Group entitlements')
        if signed.get('com.apple.security.application-groups') != expected_groups:
            raise ValueError('Exported bundle is missing required App Group capabilities')


def validate_extension_bundle_versions(app_info, ext_info):
    for key in ('CFBundleShortVersionString', 'CFBundleVersion'):
        app_val = app_info.get(key)
        ext_val = ext_info.get(key)
        if not app_val or app_val != ext_val:
            raise ValueError(f'Messages extension {key} does not match main app')


def png_dimensions(path):
    """Return (width, height) from a PNG file header, allowing Apple's leading CgBI chunk."""
    with path.open('rb') as handle:
        if handle.read(8) != PNG_SIGNATURE:
            raise ValueError(f'Invalid PNG icon in messages extension: {path.name}')
        chunk_hdr = handle.read(8)
        if len(chunk_hdr) < 8:
            raise ValueError(f'Invalid PNG icon in messages extension: {path.name}')
        chunk_len, chunk_type = struct.unpack('>I4s', chunk_hdr)
        if chunk_type == b'CgBI':
            if chunk_len > 64 or len(handle.read(chunk_len + 4)) < chunk_len + 4:
                raise ValueError(f'Invalid PNG icon in messages extension: {path.name}')
            chunk_hdr = handle.read(8)
            if len(chunk_hdr) < 8:
                raise ValueError(f'Invalid PNG icon in messages extension: {path.name}')
            chunk_len, chunk_type = struct.unpack('>I4s', chunk_hdr)
        if chunk_type != b'IHDR' or chunk_len != 13:
            raise ValueError(f'Invalid PNG icon in messages extension: {path.name}')
        dims = handle.read(8)
        if len(dims) < 8:
            raise ValueError(f'Invalid PNG icon in messages extension: {path.name}')
        width, height = struct.unpack('>II', dims)
    if width == 0 or height == 0:
        raise ValueError(f'Invalid PNG icon in messages extension: {path.name}')
    return (width, height)


def validate_extension_icons(ext_dir, ext_info):
    """Ensure the Messages extension Info.plist and bundle contain all required iMessage PNG icons."""
    icon_prefixes = []
    for key in ('CFBundleIcons', 'CFBundleIcons~ipad'):
        icons = ext_info.get(key)
        if not isinstance(icons, dict):
            continue
        primary = icons.get('CFBundlePrimaryIcon')
        files = primary.get('CFBundleIconFiles') if isinstance(primary, dict) else None
        if isinstance(files, list):
            icon_prefixes.extend(name for name in files if isinstance(name, str) and name)
    if not icon_prefixes:
        raise ValueError('Messages extension Info.plist is missing CFBundleIcons icon entries')
    found_sizes = set()
    for entry in ext_dir.iterdir():
        if entry.is_symlink() or not entry.is_file() or entry.suffix != '.png':
            continue
        if any(entry.stem == prefix or entry.stem.startswith(prefix + '@') or entry.stem.startswith(prefix + '~')
               for prefix in icon_prefixes):
            found_sizes.add(png_dimensions(entry))
    missing = [f'{width}x{height}' for width, height in REQUIRED_IMESSAGE_ICON_SIZES if (width, height) not in found_sizes]
    if missing:
        raise ValueError(f'Messages extension is missing required iMessage icon sizes: {", ".join(missing)}')


def extract_leaf_certificate(codesign, bundle_dir, prefix):
    """Extract and return the leaf signing certificate bytes for an app or extension bundle."""
    subprocess.run([codesign, '--display', f'--extract-certificates={prefix}', str(bundle_dir)],
                   capture_output=True, check=True)
    return (prefix.parent / (prefix.name + '0')).read_bytes()


def verify_ipa(ipa_dir, directory, entitlements_path, identities, extension_entitlements_path=None):
    print('Checking exported IPA structure', flush=True)
    packages = list(ipa_dir.glob('*.ipa'))
    if len(packages) != 1 or not packages[0].is_file() or packages[0].is_symlink():
        raise ValueError('Expected one exported IPA')
    with tempfile.TemporaryDirectory(dir=directory) as scratch:
        root = Path(scratch)
        subprocess.run(['/usr/bin/ditto', '-x', '-k', str(packages[0]), str(root)], capture_output=True, check=True)
        apps = list((root / 'Payload').glob('*.app'))
        if len(apps) != 1 or not apps[0].is_dir() or apps[0].is_symlink():
            raise ValueError('Expected one exported app')
        app = apps[0]
        print('Checking exported app signature and signing certificate', flush=True)
        codesign = '/usr/bin/codesign'
        subprocess.run([codesign, '--verify', '--deep', '--strict', str(app)], capture_output=True, check=True)
        app_info = plistlib.loads((app / 'Info.plist').read_bytes())
        if app_info.get('CFBundleIdentifier') != BUNDLE:
            raise ValueError('Invalid exported bundle identifier')
        certificate = extract_leaf_certificate(codesign, app, root / 'cert')
        signed = plistlib.loads(subprocess.run([codesign, '--display', '--entitlements', '-', '--xml', str(app)],
                                              capture_output=True, check=True).stdout)
        print('Checking embedded App Store profile', flush=True)
        embedded = app / 'embedded.mobileprovision'
        if embedded.is_symlink() or not embedded.is_file() or embedded.stat().st_size > LIMIT:
            raise ValueError('Expected an embedded App Store profile')
        payload = embedded.read_bytes()
        profile = plistlib.loads(subprocess.run(['/usr/bin/security', 'cms', '-D'], input=payload,
                                               capture_output=True, check=True).stdout)
        record = json.loads(private_bytes(directory / 'profile-install.json'))
        expected = plistlib.loads(entitlements_path.read_bytes())
        print('Checking exported signing identity and production entitlements', flush=True)
        validate_exported_signing(profile, hashlib.sha256(payload).hexdigest(), record,
                                  hashlib.sha256(certificate).hexdigest(), identities, signed, expected)
        ext_dir = app / 'PlugIns' / 'BreadMessagesExtension.appex'
        ext_record_path = directory / 'extension-profile-install.json'
        if ext_dir.exists() or ext_dir.is_symlink():
            if not ext_dir.is_dir() or ext_dir.is_symlink():
                raise ValueError('Invalid exported messages extension bundle')
            if not ext_record_path.exists():
                raise ValueError('Messages extension exists in IPA without extension provisioning profile record')
            ext_info = plistlib.loads((ext_dir / 'Info.plist').read_bytes())
            if ext_info.get('CFBundleIdentifier') != MESSAGES_EXTENSION_BUNDLE:
                raise ValueError('Invalid exported messages extension bundle identifier')
            validate_extension_bundle_versions(app_info, ext_info)
            validate_extension_icons(ext_dir, ext_info)
            ext_embedded = ext_dir / 'embedded.mobileprovision'
            if ext_embedded.is_symlink() or not ext_embedded.is_file() or ext_embedded.stat().st_size > LIMIT:
                raise ValueError('Expected an embedded App Store profile for messages extension')
            ext_payload = ext_embedded.read_bytes()
            ext_profile = plistlib.loads(subprocess.run(['/usr/bin/security', 'cms', '-D'], input=ext_payload,
                                                       capture_output=True, check=True).stdout)
            ext_signed = plistlib.loads(subprocess.run([codesign, '--display', '--entitlements', '-', '--xml', str(ext_dir)],
                                                      capture_output=True, check=True).stdout)
            ext_certificate = extract_leaf_certificate(codesign, ext_dir, root / 'ext_cert')
            ext_record = json.loads(private_bytes(ext_record_path))
            resolved_ext_entitlements = extension_entitlements_path
            if resolved_ext_entitlements is None:
                candidate = entitlements_path.parent.parent / 'BreadMessagesExtension' / 'BreadMessagesExtension.entitlements'
                resolved_ext_entitlements = candidate if candidate.exists() else entitlements_path
            ext_expected = plistlib.loads(resolved_ext_entitlements.read_bytes())
            validate_exported_signing(ext_profile, hashlib.sha256(ext_payload).hexdigest(), ext_record,
                                      hashlib.sha256(ext_certificate).hexdigest(), identities, ext_signed, ext_expected,
                                      bundle=MESSAGES_EXTENSION_BUNDLE)
        elif extension_entitlements_path is not None or ext_record_path.exists():
            raise ValueError('Expected BreadMessagesExtension.appex in exported IPA')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['install', 'remove', 'export-options', 'verify-ipa'])
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--profiles-directory', type=Path)
    parser.add_argument('--ipa-dir', type=Path)
    parser.add_argument('--entitlements', type=Path)
    parser.add_argument('--extension-entitlements', type=Path)
    args = parser.parse_args()
    if args.mode == 'verify-ipa':
        if args.ipa_dir is None or args.entitlements is None:
            parser.error('verify-ipa requires --ipa-dir and --entitlements')
    elif args.mode == 'export-options':
        try:
            options = export_options(args.directory)
        except ValueError as error:
            parser.error(str(error))
        plistlib.dump(options, sys.stdout.buffer)
        return
    elif args.profiles_directory is None:
        parser.error('install and remove require --profiles-directory')
    if args.mode == 'remove':
        remove_profile(args.directory, args.profiles_directory)
        remove_profile(args.directory, args.profiles_directory, record_name='extension-profile-install.json')
        return
    identities = distribution_identities(private_bytes(args.directory / 'identities.txt').decode(),
                                           private_bytes(args.directory / 'certificate-fingerprints.txt').decode())
    if args.mode == 'verify-ipa':
        verify_ipa(args.ipa_dir, args.directory, args.entitlements, identities,
                   extension_entitlements_path=args.extension_entitlements)
        print('Verified exported App Store signature and production entitlements')
        return
    payload = private_bytes(args.directory / 'store.mobileprovision')
    decoded = subprocess.run(['/usr/bin/security', 'cms', '-D'], input=payload, capture_output=True, check=True).stdout
    profile = plistlib.loads(decoded)
    install_profile(payload, profile, identities, args.directory, args.profiles_directory)
    ext_profile_path = args.directory / 'store-messages.mobileprovision'
    if ext_profile_path.exists():
        ext_payload = private_bytes(ext_profile_path)
        ext_decoded = subprocess.run(['/usr/bin/security', 'cms', '-D'], input=ext_payload, capture_output=True, check=True).stdout
        ext_profile = plistlib.loads(ext_decoded)
        install_profile(ext_payload, ext_profile, identities, args.directory, args.profiles_directory,
                        bundle=MESSAGES_EXTENSION_BUNDLE, record_name='extension-profile-install.json')
    print('Verified existing App Store profile installed')


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('App Store signing verification or profile operation failed', file=sys.stderr)
        sys.exit(1)
