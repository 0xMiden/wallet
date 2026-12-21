"""Analyze the X11 compositor recording made by the native toolbar test."""

import json
import subprocess
import sys
from collections import Counter

# The test uses a 1400x1000 Chromium window on a 1600x1100 Xvfb display.
# Preserve the right edge and the Chrome-owned Bread badge above the document.
WIDTH = 332
HEIGHT = 300
FRAME_BYTES = WIDTH * HEIGHT * 3
EDGE_START = 316


def pixel(frame, x, y):
    offset = (y * WIDTH + x) * 3
    return frame[offset:offset + 3]


def contrast(left, right):
    return max(abs(a - b) for a, b in zip(left, right))


def panel_badge(frame):
    for x in range(90, WIDTH):
        for y in range(1, 12):
            red, green, blue = pixel(frame, x, y)
            if red > 160 and red - green > 32 and green - blue > 22:
                return x
    return None


def right_edge(frame):
    return tuple(
        tuple(pixel(frame, x, y) for y in range(25, 275, 10))
        for x in range(EDGE_START, 326)
    )


def changed_columns(baseline, current):
    return [
        new for old, new in zip(baseline, current)
        if sum(contrast(a, b) > 25 for a, b in zip(old, new)) >= 8
    ]


def has_edge_content(columns):
    # The document can already be visible in a narrow strip before the badge appears.
    return any(sum(contrast(a, b) > 20 for a, b in zip(column, column[1:])) >= 3 for column in columns)


def has_body_content(frame, badge):
    # Exclude browser chrome, the right border and low-contrast encoding noise.
    edges = 0
    for y in range(15, 285, 2):
        for x in range(badge + 1, 318):
            if contrast(pixel(frame, x, y), pixel(frame, x + 2, y)) > 20:
                edges += 1
                if edges == 24:
                    return True
    return False



def document_background(frame):
    # The right-hand inset stays inside the wallet before its full width is on screen.
    samples = [(y, tuple(pixel(frame, EDGE_START, y))) for y in range(25, 275, 10)]
    buckets = [tuple(channel // 8 for channel in rgb) for _, rgb in samples]
    dominant = Counter(buckets).most_common(1)[0][0]
    y, rgb = samples[buckets.index(dominant)]
    return {'x': EDGE_START, 'y': y, 'rgb': rgb}


def analyze(video, capture_left=0):
    with subprocess.Popen(
        [
            'ffmpeg', '-nostdin', '-v', 'error', '-threads', '1',
            '-filter_threads', '1', '-i', video, '-vf',
            f'crop=664:900:{760 - capture_left}:96,scale=332:300',
            '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
        ],
        stdout=subprocess.PIPE,
    ) as decoder:
        frames = []
        while frame := decoder.stdout.read(FRAME_BYTES):
            if len(frame) != FRAME_BYTES:
                raise ValueError('Incomplete compositor frame')
            badge = panel_badge(frame)
            body = badge is not None and has_body_content(frame, badge)
            frames.append((badge, right_edge(frame), body, document_background(frame) if body else None))
        if decoder.wait() != 0:
            raise ValueError('Could not decode native recording')

    if not frames or not frames[0][2] or not frames[-1][2]:
        raise ValueError('Need visible sidebar content before close and after reopen')
    first_closed = next((i for i, (badge, _, _, _) in enumerate(frames) if badge is None), None)
    if first_closed is None:
        raise ValueError('Native sidebar never closed')
    first_badge = next(i for i in range(first_closed, len(frames)) if frames[i][0] is not None)
    if first_badge - first_closed < 12:
        raise ValueError('Need a stable closed frame before native reopen')
    baseline = frames[(first_closed + first_badge) // 2][1]
    # The pane begins entering at the right edge before its badge becomes visible.
    first_open = first_badge
    content_by_frame = [frame[2] for frame in frames]
    while first_open > first_closed:
        columns = changed_columns(baseline, frames[first_open - 1][1])
        if not columns:
            break
        first_open -= 1
        content_by_frame[first_open] = has_edge_content(columns)
    # The badge can enter while the body is still narrower than the sampling area.
    for index in range(first_badge, len(frames)):
        badge, edge, has_body, _ = frames[index]
        if badge is None or badge < EDGE_START:
            break
        content_by_frame[index] = has_body or has_edge_content(changed_columns(baseline, edge))
    document_frame = next(i for i in range(first_badge, len(frames)) if frames[i][3] is not None)
    return {
        'firstOpenFrame': first_open,
        'firstBadgeFrame': first_badge,
        'firstContentFrame': content_by_frame.index(True, first_open),
        'firstDocumentBackground': {'frame': document_frame, **frames[document_frame][3]},
        'blankFrames': [i for i in range(first_open, len(frames)) if not content_by_frame[i]],
    }


def _crop_mean_abs_diff(left, right, width, box):
    x, y, cw, ch = box
    height = len(left) // (width * 3)
    x0, x1 = max(0, x), min(x + cw, width)
    y0, y1 = max(0, y), min(y + ch, height)
    if x0 >= x1 or y0 >= y1:
        raise ValueError(f'Logo box {list(box)} does not overlap {width}x{height} frame')
    total = 0
    count = 0
    for row in range(y0, y1):
        row_offset = row * width * 3
        for col in range(x0, x1):
            offset = row_offset + col * 3
            total += abs(left[offset] - right[offset])
            total += abs(left[offset + 1] - right[offset + 1])
            total += abs(left[offset + 2] - right[offset + 2])
            count += 3
    return total / count


def analyze_logo_boxes(video, logo_boxes, start_frame=0, threshold=10.0):
    """Check each logo box frame-by-frame against the settled final frame."""
    probe = subprocess.check_output(
        [
            'ffprobe', '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height', '-of', 'json', str(video),
        ],
        text=True,
    )
    stream = json.loads(probe)['streams'][0]
    width, height = int(stream['width']), int(stream['height'])
    frame_bytes = width * height * 3
    with subprocess.Popen(
        [
            'ffmpeg', '-nostdin', '-v', 'error', '-threads', '1',
            '-filter_threads', '1', '-i', str(video),
            '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
        ],
        stdout=subprocess.PIPE,
    ) as decoder:
        frames = []
        while buf := decoder.stdout.read(frame_bytes):
            if len(buf) != frame_bytes:
                raise ValueError('Incomplete logo video frame')
            frames.append(buf)
        if decoder.wait() != 0:
            raise ValueError('Could not decode logo recording')
    if not frames:
        raise ValueError('Logo recording has no frames')
    if start_frame < 0 or start_frame >= len(frames):
        raise ValueError(f'start_frame {start_frame} out of range for {len(frames)} frames')
    settled = frames[-1]
    boxes = []
    for index, box in enumerate(logo_boxes):
        flash_frames = [
            frame_index
            for frame_index in range(start_frame, len(frames))
            if _crop_mean_abs_diff(frames[frame_index], settled, width, box) > threshold
        ]
        boxes.append({'index': index, 'box': list(box), 'flashFrames': flash_frames})
    return {'frameCount': len(frames), 'size': [width, height], 'boxes': boxes}


if __name__ == '__main__':
    if len(sys.argv) >= 4 and sys.argv[1] == '--logo-boxes':
        boxes_payload = json.loads(sys.argv[3])
        start = int(sys.argv[4]) if len(sys.argv) > 4 else 0
        print(json.dumps(analyze_logo_boxes(sys.argv[2], boxes_payload, start)))
    else:
        print(json.dumps(analyze(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 0)))
