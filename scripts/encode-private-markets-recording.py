#!/usr/bin/env python3
"""Encode two completed sidebar capture manifests and publish only recipient-encrypted bytes."""

import hashlib
import json
import os
from pathlib import Path
import ssl
from stat import S_ISREG
import subprocess
import sys
from tempfile import TemporaryDirectory


OWNER_RECIPIENT_SHA256 = '896e4ca136a5a2c01890b341565defd9d9f4430645814fa2cd807798dc5d2fc4'
CLIPS = ('01-funded', '02-market', '03-order', '04-position', '05-closed', '06-withdrawal')
OUTPUT_NAME = 'bread-markets-sidebar-mainnet-funded.mp4.cms'
FPS = 24
PAUSE_SECONDS = 2


def run(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout


def check_recipient(certificate, expected_fingerprint):
    certificate_der = run('openssl', 'x509', '-in', certificate, '-outform', 'DER')
    if hashlib.sha256(certificate_der).hexdigest() != expected_fingerprint:
        raise ValueError('Unexpected recording recipient')
    return ssl.DER_cert_to_PEM_cert(certificate_der)


def read_clips(recording, venue):
    directory = recording / venue
    manifest_file = directory / 'complete.json'
    if directory.is_symlink():
        raise ValueError('Unexpected recording manifest location')
    descriptor = os.open(manifest_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as stream:
        if not S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError('Recording manifest must be a regular file')
        content = stream.read(4097)
    if len(content) > 4096:
        raise ValueError('Recording manifest exceeds 4 KiB')
    manifest = json.loads(content)
    expected = {'version': 1, 'venue': venue, 'fps': FPS, 'width': 400, 'height': 900}
    clips = manifest.pop('clips')
    if manifest != expected or tuple(clip['name'] for clip in clips) != CLIPS:
        raise ValueError('Incomplete recording manifest')
    for clip in clips:
        count = clip['frames']
        if type(count) is not int or not 1 <= count <= FPS * 30:
            raise ValueError('Unexpected recording length')
        clip_dir = directory / clip['name']
        if clip_dir.is_symlink():
            raise ValueError('Unexpected recording clip location')
        frames = sorted(clip_dir.iterdir())
        if len(frames) != count or any(
            frame.is_symlink() or not frame.is_file() or frame.name != f'{index:05d}.jpg'
            for index, frame in enumerate(frames)
        ):
            raise ValueError('Missing or unexpected recording frames')
        yield clip_dir, count


def encode(recording, certificate, expected_fingerprint=OWNER_RECIPIENT_SHA256):
    if recording.is_symlink() or recording.stat().st_mode & 0o077:
        raise ValueError('Recording directory must be private')
    recipient_pem = check_recipient(certificate, expected_fingerprint)
    clips = [clip for venue in ('perps', 'predictions') for clip in read_clips(recording, venue)]
    output = recording / OUTPUT_NAME
    ffmpeg = ('ffmpeg', '-hide_banner', '-loglevel', 'error')
    with TemporaryDirectory(prefix='encoded-', dir=recording) as temp:
        work = Path(temp)
        recipient = work / 'recipient.pem'
        recipient.write_text(recipient_pem)
        run('openssl', 'x509', '-in', recipient, '-noout', '-checkend', '0')
        entries = []
        total_frames = 0
        for index, (clip_dir, frames) in enumerate(clips):
            name = f'{index:02d}.mp4'
            run(*ffmpeg, '-framerate', str(FPS), '-i', clip_dir / '%05d.jpg',
                '-vf', f'tpad=stop_mode=clone:stop_duration={PAUSE_SECONDS}', '-an',
                '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', work / name)
            entries.append(f"file '{name}'\n")
            total_frames += frames + FPS * PAUSE_SECONDS
        playlist = work / 'clips.txt'
        playlist.write_text(''.join(entries))
        video = work / 'sidebar.mp4'
        run(*ffmpeg, '-f', 'concat', '-safe', '1', '-i', playlist, '-c', 'copy', '-movflags', '+faststart', video)
        probe = json.loads(run('ffprobe', '-v', 'error', '-show_entries',
                               'stream=codec_name,width,height,r_frame_rate,nb_frames', '-of', 'json', video))
        if probe['streams'] != [{'codec_name': 'h264', 'width': 400, 'height': 900,
                                 'r_frame_rate': f'{FPS}/1', 'nb_frames': str(total_frames)}]:
            raise ValueError('Encoded recording differs from completed clips')
        encrypted = work / OUTPUT_NAME
        run('openssl', 'cms', '-encrypt', '-binary', '-aes256', '-outform', 'DER',
            '-in', video, '-out', encrypted, recipient)
        os.link(encrypted, output)


def main():
    if len(sys.argv) != 3:
        raise SystemExit('Usage: encode-private-markets-recording.py PRIVATE_RECORDING_DIR OWNER_CERTIFICATE')
    os.umask(0o077)
    try:
        encode(Path(sys.argv[1]), Path(sys.argv[2]))
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError):
        raise SystemExit('Private Markets recording validation or encoding failed') from None


if __name__ == '__main__':
    main()
