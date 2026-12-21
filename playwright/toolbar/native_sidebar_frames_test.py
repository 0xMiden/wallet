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


def _solid_frame(width: int, height: int, bg: tuple[int, int, int], box=None, fill=None) -> bytes:
    buf = bytearray(bg * (width * height))
    if box is not None and fill is not None:
        bx, by, bw, bh = box
        for y in range(by, by + bh):
            for x in range(bx, bx + bw):
                off = (y * width + x) * 3
                buf[off:off + 3] = bytes(fill)
    return bytes(buf)


class NativeSidebarLogoFramesTest(unittest.TestCase):
    def test_steady_logo_reports_zero_flash_frames(self):
        box = (10, 10, 20, 20)
        steady = _solid_frame(64, 64, (255, 255, 255), box, (40, 120, 220))
        with tempfile.TemporaryDirectory() as directory:
            video = Path(directory) / 'steady.mp4'
            _encode_rgb_frames(video, 64, 64, [steady] * 6)
            report = FRAMES.analyze_logo_boxes(video, [box], start_frame=0)
        self.assertEqual(report['frameCount'], 6)
        self.assertEqual(report['boxes'][0]['flashFrames'], [])

    def test_blank_circle_flash_is_detected_frame_by_frame(self):
        box = (10, 10, 20, 20)
        blank = _solid_frame(64, 64, (255, 255, 255), box, (238, 236, 234))
        settled = _solid_frame(64, 64, (255, 255, 255), box, (40, 120, 220))
        with tempfile.TemporaryDirectory() as directory:
            video = Path(directory) / 'flash.mp4'
            _encode_rgb_frames(video, 64, 64, [settled, blank, blank, settled, settled])
            report = FRAMES.analyze_logo_boxes(video, [box], start_frame=0)
        self.assertEqual(report['boxes'][0]['flashFrames'], [1, 2])

    def test_out_of_bounds_box_and_start_frame_are_rejected(self):
        steady = _solid_frame(64, 64, (255, 255, 255), (10, 10, 20, 20), (40, 120, 220))
        with tempfile.TemporaryDirectory() as directory:
            video = Path(directory) / 'bounds.mp4'
            _encode_rgb_frames(video, 64, 64, [steady] * 3)
            with self.assertRaises(ValueError):
                FRAMES.analyze_logo_boxes(video, [(100, 100, 10, 10)], start_frame=0)
            with self.assertRaises(ValueError):
                FRAMES.analyze_logo_boxes(video, [(10, 10, 20, 20)], start_frame=3)
            with self.assertRaises(ValueError):
                FRAMES.analyze_logo_boxes(video, [(10, 10, 20, 20)], start_frame=-1)


if __name__ == '__main__':
    unittest.main()
