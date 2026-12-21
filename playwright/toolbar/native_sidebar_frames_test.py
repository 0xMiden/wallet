import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).with_name('native-sidebar-frames.py').resolve()
SPEC = importlib.util.spec_from_file_location('native_sidebar_frames', MODULE_PATH)
assert SPEC and SPEC.loader
FRAMES = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FRAMES)


def _encode_rgb_frames(video_path: Path, width: int, height: int, frames: list[bytes]) -> None:
    subprocess.run(
        [
            'ffmpeg', '-y', '-loglevel', 'error',
            '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{width}x{height}',
            '-r', '60', '-i', '-',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0',
            '-pix_fmt', 'yuv420p', str(video_path),
        ],
        input=b''.join(frames),
        check=True,
    )


def _compositor_frame(
    with_badge: bool,
    with_body: bool,
    doc_rgb: tuple[int, int, int] = (255, 255, 255),
    stripe_offset: int = 0,
) -> bytes:
    width, height = 1400, 1000
    crop_x, crop_y = 760, 96
    buf = bytearray((20, 20, 20) * (width * height))
    if with_badge:
        for y in range(crop_y + 2, crop_y + 36):
            for x in range(crop_x + 220, crop_x + 260):
                off = (y * width + x) * 3
                buf[off:off + 3] = b'\xd2\x64\x28'
    if with_body:
        for y in range(crop_y + 36, height):
            for x in range(crop_x + 220, width):
                off = (y * width + x) * 3
                buf[off:off + 3] = bytes(doc_rgb)
        for y in range(crop_y + 60, crop_y + 820, 6):
            for x in range(crop_x + 280 + stripe_offset, crop_x + 580 + stripe_offset, 8):
                for dx in range(2):
                    off = (y * width + x + dx) * 3
                    buf[off:off + 3] = b'\x18\x48\x88'
    return bytes(buf)


class NativeSidebarFramesAnalyzeTest(unittest.TestCase):
    def test_analyze_reports_close_and_reopen_without_blank_frames(self):
        initial = _compositor_frame(with_badge=True, with_body=True, doc_rgb=(250, 250, 250), stripe_offset=0)
        closed = _compositor_frame(with_badge=False, with_body=False)
        settled = _compositor_frame(with_badge=True, with_body=True, doc_rgb=(255, 255, 255), stripe_offset=12)
        frames = [initial] * 2 + [closed] * 14 + [settled] * 3
        with tempfile.TemporaryDirectory() as directory:
            video = Path(directory) / 'reopen.mp4'
            _encode_rgb_frames(video, 1400, 1000, frames)
            report = FRAMES.analyze(video, capture_left=0)
        self.assertEqual(report['firstOpenFrame'], 16)
        self.assertEqual(report['firstBadgeFrame'], 16)
        self.assertEqual(report['firstContentFrame'], 16)
        self.assertEqual(report['blankFrames'], [])
        self.assertEqual(report['firstDocumentBackground']['frame'], 16)
        self.assertGreater(report['firstDocumentBackground']['rgb'][0], 240)

    def test_analyze_rejects_recording_without_close(self):
        visible = _compositor_frame(with_badge=True, with_body=True)
        with tempfile.TemporaryDirectory() as directory:
            video = Path(directory) / 'no-close.mp4'
            _encode_rgb_frames(video, 1400, 1000, [visible] * 4)
            with self.assertRaises(ValueError):
                FRAMES.analyze(video, capture_left=0)

    def test_analyze_rejects_missing_initial_or_final_content(self):
        closed = _compositor_frame(with_badge=False, with_body=False)
        visible = _compositor_frame(with_badge=True, with_body=True)
        with tempfile.TemporaryDirectory() as directory:
            no_initial = Path(directory) / 'no-initial.mp4'
            _encode_rgb_frames(no_initial, 1400, 1000, [closed] * 14 + [visible] * 2)
            with self.assertRaises(ValueError):
                FRAMES.analyze(no_initial, capture_left=0)
            no_final = Path(directory) / 'no-final.mp4'
            _encode_rgb_frames(no_final, 1400, 1000, [visible] * 2 + [closed] * 14)
            with self.assertRaises(ValueError):
                FRAMES.analyze(no_final, capture_left=0)


if __name__ == '__main__':
    unittest.main()
